import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RepositoryStatus } from "@meetploy/db";

import {
	getGitHubInstallationForStatus,
	reconcileGitHubInstallation,
	upsertGitHubInstallation,
} from "./github-installation.js";

import type * as MeetployCache from "@meetploy/cache";
import type * as MeetployDb from "@meetploy/db";

const mocks = vi.hoisted(() => ({
	request: vi.fn(),
	update: vi.fn(),
	updateSet: vi.fn(),
	updateWhere: vi.fn(),
	insert: vi.fn(),
	insertValues: vi.fn(),
	insertOnConflictDoUpdate: vi.fn(),
	insertReturning: vi.fn(),
	findInstallation: vi.fn(),
	findAccount: vi.fn(),
	statusCache: new Map<string, unknown>(),
	getSWRCache: vi.fn(async (key: string, factory: () => Promise<unknown>) => {
		if (mocks.statusCache.has(key)) {
			return mocks.statusCache.get(key);
		}
		const value = await factory();
		mocks.statusCache.set(key, value);
		return value;
	}),
}));

vi.mock("@meetploy/cache", async (importOriginal) => ({
	...(await importOriginal<typeof MeetployCache>()),
	getSWRCache: mocks.getSWRCache,
}));

vi.mock("@octokit/auth-app", () => ({
	createAppAuth: vi.fn(),
}));

vi.mock("@octokit/rest", () => ({
	Octokit: class {
		public request = mocks.request;
	},
}));

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal<typeof MeetployDb>();
	return {
		...actual,
		db: {
			update: mocks.update,
			insert: mocks.insert,
			query: {
				githubInstallation: {
					findFirst: mocks.findInstallation,
				},
				account: { findFirst: mocks.findAccount },
			},
		},
	};
});

type Repository = Parameters<typeof reconcileGitHubInstallation>[0];
type Installation = Awaited<ReturnType<typeof upsertGitHubInstallation>>;

const repository = {
	id: "repo_1",
	fullName: "meetploy/ploy",
	userId: "user_1",
	githubInstallationId: null,
	status: RepositoryStatus.ACTIVE,
} as Repository;

const installation = {
	id: "installation_1",
	createdAt: new Date("2026-08-21T00:00:00.000Z"),
	updatedAt: new Date("2026-08-21T00:00:00.000Z"),
	githubInstallationId: 123,
	userId: "user_1",
	githubAccountId: "456",
	githubAccountLogin: "meetploy",
	appId: 789,
	appSlug: "ploy",
	targetType: "User",
	permissions: {},
	events: ["push"],
	suspendedAt: null,
	deleted: false,
} satisfies Installation;

const remoteInstallation = {
	id: 123,
	account: { id: 456, login: "meetploy" },
	app_id: 789,
	app_slug: "ploy",
	target_type: "User",
	permissions: { contents: "read" },
	events: ["push"],
	suspended_at: null,
};

describe("GitHub installation reconciliation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.statusCache.clear();
		process.env.GITHUB_APP_ID = "789";
		process.env.GITHUB_APP_PRIVATE_KEY = "private-key";
		mocks.update.mockReturnValue({ set: mocks.updateSet });
		mocks.updateSet.mockReturnValue({ where: mocks.updateWhere });
		mocks.updateWhere.mockResolvedValue([]);
		mocks.insert.mockReturnValue({ values: mocks.insertValues });
		mocks.insertValues.mockReturnValue({
			onConflictDoUpdate: mocks.insertOnConflictDoUpdate,
		});
		mocks.insertOnConflictDoUpdate.mockReturnValue({
			returning: mocks.insertReturning,
		});
		mocks.insertReturning.mockResolvedValue([installation]);
		mocks.findInstallation.mockResolvedValue(installation);
		mocks.findAccount.mockResolvedValue({ userId: "account_holder" });
	});

	afterEach(() => {
		delete process.env.GITHUB_APP_ID;
		delete process.env.GITHUB_APP_PRIVATE_KEY;
	});

	it("links the exact installation returned for the repository", async () => {
		mocks.request.mockResolvedValue({ data: remoteInstallation });

		await expect(
			reconcileGitHubInstallation(repository),
		).resolves.toMatchObject({
			id: installation.id,
			githubInstallationId: remoteInstallation.id,
		});
		expect(mocks.request).toHaveBeenCalledWith(
			"GET /repos/{owner}/{repo}/installation",
			{ owner: "meetploy", repo: "ploy" },
		);
		expect(mocks.updateSet).toHaveBeenCalledWith(
			expect.objectContaining({
				githubInstallationId: installation.id,
				status: RepositoryStatus.ACTIVE,
			}),
		);
	});

	it("creates the local installation when its webhook was missed", async () => {
		mocks.request.mockResolvedValue({ data: remoteInstallation });

		await expect(reconcileGitHubInstallation(repository)).resolves.toEqual(
			installation,
		);
		expect(mocks.insertValues).toHaveBeenCalledWith(
			expect.objectContaining({
				githubInstallationId: remoteInstallation.id,
				userId: "account_holder",
				deleted: false,
			}),
		);
	});

	it("clears a stale link when the app has no repository installation", async () => {
		mocks.request.mockRejectedValue({ status: 404 });
		const linkedRepository = {
			...repository,
			githubInstallationId: installation.id,
		};

		await expect(
			reconcileGitHubInstallation(linkedRepository),
		).resolves.toBeNull();
		expect(mocks.updateSet).toHaveBeenCalledWith({
			githubInstallationId: null,
			status: RepositoryStatus.REMOVED,
		});
	});

	it("restores a soft-deleted installation record", async () => {
		await expect(
			upsertGitHubInstallation(remoteInstallation, repository.userId),
		).resolves.toMatchObject({ deleted: false });
		expect(mocks.insertOnConflictDoUpdate).toHaveBeenCalledWith(
			expect.objectContaining({
				target: expect.anything(),
				set: expect.objectContaining({ deleted: false }),
			}),
		);
	});

	it("preserves the winning installation owner during a concurrent upsert", async () => {
		const winningInstallation = {
			...installation,
			userId: "existing_user",
		};
		mocks.insertReturning.mockResolvedValue([winningInstallation]);

		await expect(
			upsertGitHubInstallation(remoteInstallation, repository.userId),
		).resolves.toEqual(winningInstallation);
		expect(mocks.insertValues).toHaveBeenCalledWith(
			expect.objectContaining({ userId: repository.userId }),
		);
		expect(mocks.insertOnConflictDoUpdate).toHaveBeenCalledWith(
			expect.objectContaining({
				set: expect.not.objectContaining({ userId: expect.anything() }),
			}),
		);
	});

	it("uses a healthy local installation without calling GitHub", async () => {
		const linkedRepository = {
			...repository,
			githubInstallationId: installation.id,
		};

		await expect(
			getGitHubInstallationForStatus(linkedRepository),
		).resolves.toEqual(installation);
		expect(mocks.findInstallation).toHaveBeenCalledOnce();
		expect(mocks.getSWRCache).not.toHaveBeenCalled();
		expect(mocks.request).not.toHaveBeenCalled();
	});

	it("throttles remote reconciliation for missing installations", async () => {
		mocks.request.mockResolvedValue({ data: remoteInstallation });

		await expect(getGitHubInstallationForStatus(repository)).resolves.toEqual(
			installation,
		);
		await expect(getGitHubInstallationForStatus(repository)).resolves.toEqual(
			installation,
		);

		expect(mocks.getSWRCache).toHaveBeenCalledTimes(2);
		expect(mocks.getSWRCache).toHaveBeenCalledWith(
			`github-installation-status:${repository.id}`,
			expect.any(Function),
			{
				freshSeconds: 300,
				staleSeconds: 0,
			},
		);
		expect(mocks.request).toHaveBeenCalledOnce();
	});

	it("serves local status when remote reconciliation fails", async () => {
		mocks.request.mockRejectedValue({ status: 500 });

		await expect(
			getGitHubInstallationForStatus(repository),
		).resolves.toBeNull();
		await expect(
			getGitHubInstallationForStatus(repository),
		).resolves.toBeNull();
		expect(mocks.request).toHaveBeenCalledOnce();
	});
});
