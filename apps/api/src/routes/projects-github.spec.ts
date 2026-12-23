import { createHmac, randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { db, eq, OrganizationRole, tables } from "@meetploy/db";

import { githubWebhook } from "./github-webhook.js";
import { projects } from "./projects.js";
import { repositories } from "./repositories.js";

import type { ServerTypes } from "@/vars.js";

const github = vi.hoisted(() => ({
	readableBy: [] as string[],
	failure: null as { status?: number; response?: object } | null,
	installation: { id: 0, account: { id: 0, login: "acme" } },
}));

vi.mock("@octokit/auth-app", () => ({ createAppAuth: vi.fn() }));
vi.mock("@octokit/rest", () => ({
	Octokit: class {
		public constructor(private readonly options: { auth: unknown }) {}

		public request(route: string) {
			if (route === "GET /repos/{owner}/{repo}/installation") {
				return Promise.resolve({ data: github.installation });
			}
			if (github.failure) {
				return Promise.reject(
					Object.assign(new Error("GitHub"), github.failure),
				);
			}
			return github.readableBy.includes(String(this.options.auth))
				? Promise.resolve({ data: {} })
				: Promise.reject(
						Object.assign(new Error("Not Found"), { status: 404 }),
					);
		}
	},
}));

const key = randomUUID().slice(0, 8);
const userId = `pg-user-${key}`;
const holderId = `pg-holder-${key}`;
const organizationId = `pg-org-${key}`;
const randomId = () => Math.floor(Math.random() * 1_000_000_000);
const holderAccountId = randomId();
const userAccountId = randomId();

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: userId } as ServerTypes["Variables"]["user"]);
	await next();
});
app.route("/github", githubWebhook);
app.route("/projects", projects);
app.route("/repositories", repositories);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

async function createRepository() {
	const [repository] = await db
		.insert(tables.repository)
		.values({
			githubId: randomId(),
			name: "app",
			fullName: "acme/app",
			url: "https://github.com/acme/app",
			cloneUrl: "https://github.com/acme/app.git",
			userId,
		})
		.returning();
	return repository;
}

async function createProject(repositoryId: string) {
	return await app.request("/projects", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			name: `app-${randomUUID().slice(0, 8)}`,
			organizationId,
			repositoryId,
		}),
	});
}

async function projectCount(repositoryId: string) {
	return (
		await db.query.project.findMany({
			where: { repositoryId: { eq: repositoryId } },
			columns: { id: true },
		})
	).length;
}

async function sendInstallationEvent(
	event: "installation" | "installation_repositories",
	senderId: number,
	action = event === "installation" ? "created" : "added",
) {
	const repository = {
		id: randomId(),
		name: "app",
		full_name: "acme/app",
		private: true,
	};
	const body = JSON.stringify({
		action,
		installation: github.installation,
		sender: { id: senderId, login: "sender" },
		repositories: [repository],
		repositories_added: [repository],
		repositories_removed: [],
	});
	const response = await app.request("/github/webhook", {
		method: "POST",
		headers: {
			"x-github-event": event,
			"x-github-delivery": randomUUID(),
			"x-hub-signature-256": `sha256=${createHmac("sha256", "webhook-secret")
				.update(body)
				.digest("hex")}`,
		},
		body,
	});
	expect(response.status).toBe(200);
	return repository.id;
}

async function installationOwner() {
	return (
		await db.query.githubInstallation.findFirst({
			where: { githubInstallationId: { eq: github.installation.id } },
		})
	)?.userId;
}

beforeAll(async () => {
	vi.stubEnv("GITHUB_APP_ID", "1");
	vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "key");
	vi.stubEnv("GITHUB_WEBHOOK_SECRET", "webhook-secret");
	await db.insert(tables.user).values(
		[userId, holderId].map((id) => ({
			id,
			name: id,
			email: `${id}@example.com`,
			emailVerified: true,
		})),
	);
	await db.insert(tables.account).values([
		{
			userId,
			providerId: "github",
			accountId: String(userAccountId),
			accessToken: "user-token",
		},
		{
			userId: holderId,
			providerId: "github",
			accountId: String(holderAccountId),
			accessToken: "holder-token",
		},
	]);
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "GitHub Org" });
	await db
		.insert(tables.userOrganization)
		.values({ userId, organizationId, role: OrganizationRole.OWNER });
});

beforeEach(async () => {
	github.readableBy = ["user-token"];
	github.failure = null;
	github.installation = {
		id: randomId(),
		account: { id: randomId(), login: "acme" },
	};
	await db
		.delete(tables.project)
		.where(eq(tables.project.organizationId, organizationId));
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
	await db.delete(tables.user).where(eq(tables.user.id, holderId));
	await db
		.delete(tables.githubInstallation)
		.where(eq(tables.githubInstallation.githubAccountLogin, "acme"));
});

describe("projects from a stored GitHub repository", () => {
	test("creates a project by stored id and by GitHub id", async () => {
		for (const id of ["id", "githubId"] as const) {
			const repository = await createRepository();

			const response = await createProject(String(repository[id]));

			expect(response.status).toBe(201);
			expect(await projectCount(repository.id)).toBe(1);
		}
	});

	test("asks GitHub whether the user can read the repository", async () => {
		github.readableBy = ["holder-token"];
		for (const id of ["id", "githubId"] as const) {
			const repository = await createRepository();

			const response = await createProject(String(repository[id]));

			expect(response.status).toBe(404);
			expect(await response.json()).toEqual({
				message: "Repository not found in your GitHub account",
			});
			expect(await projectCount(repository.id)).toBe(0);
		}
	});

	test("asks GitHub before scanning for ploy.yaml files", async () => {
		github.readableBy = [];
		const repository = await createRepository();

		const response = await app.request(
			`/repositories/${repository.id}/detected-projects`,
		);

		expect(response.status).toBe(404);
	});

	test("asks to connect GitHub when the connection does not work", async () => {
		const repository = await createRepository();
		const connection = async (accessTokenExpiresAt: Date | null) => {
			await db
				.update(tables.account)
				.set({ accessToken: "user-token", accessTokenExpiresAt })
				.where(eq(tables.account.accountId, String(userAccountId)));
		};
		const expectReconnect = async () => {
			for (const response of [
				await createProject(repository.id),
				await app.request(`/repositories/${repository.id}/detected-projects`),
			]) {
				expect(response.status).toBe(401);
				expect(await response.json()).toEqual({
					message: "GitHub account not connected",
				});
			}
		};

		await connection(new Date(Date.now() - 1000));
		await expectReconnect();
		await connection(null);
		github.failure = { status: 401 };
		await expectReconnect();
		expect(await projectCount(repository.id)).toBe(0);
	});

	test.each([
		[403, {}, 403, /did not allow access/],
		[403, { "x-github-sso": "required" }, 403, /single sign-on/],
		[403, { "x-ratelimit-remaining": "0" }, 503, /limiting requests/],
		[403, { "retry-after": "60" }, 503, /limiting requests/],
		[429, {}, 503, /limiting requests/],
		[502, {}, 503, /did not answer/],
		[undefined, {}, 503, /did not answer/],
	])(
		"explains a GitHub answer of %s with %j",
		async (status, headers, expected, message) => {
			github.failure = { status, response: { headers } };
			const repository = await createRepository();

			const response = await createProject(repository.id);

			expect(response.status).toBe(expected);
			expect(await response.json()).toEqual({
				message: expect.stringMatching(message) as string,
			});
		},
	);

	test("asks GitHub for each repository of an installation", async () => {
		await sendInstallationEvent("installation", userAccountId);
		const other = await sendInstallationEvent(
			"installation_repositories",
			userAccountId,
		);
		github.failure = { status: 404 };

		expect((await createProject(String(other))).status).toBe(404);
	});

	test("records an organization's installation without an owner", async () => {
		const repository = await createRepository();

		expect((await createProject(repository.id)).status).toBe(201);

		expect(await installationOwner()).toBeNull();
	});

	test("records a personal installation for the account holder", async () => {
		github.installation.account.id = holderAccountId;
		const repository = await createRepository();

		expect((await createProject(repository.id)).status).toBe(201);

		expect(await installationOwner()).toBe(holderId);
	});

	test("records who installed the app once GitHub reports it", async () => {
		await sendInstallationEvent("installation_repositories", userAccountId);
		expect(await installationOwner()).toBeNull();

		await sendInstallationEvent("installation", userAccountId, "suspend");
		expect(await installationOwner()).toBeNull();

		await sendInstallationEvent("installation", holderAccountId);
		expect(await installationOwner()).toBe(holderId);

		await sendInstallationEvent("installation", userAccountId);
		expect(await installationOwner()).toBe(holderId);
	});
});
