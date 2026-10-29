import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { getGitHubAppInstallationToken } from "./github.js";

const { findRepository, findInstallation, auth, createAppAuth } = vi.hoisted(
	() => {
		const auth = vi.fn();
		return {
			findRepository: vi.fn(),
			findInstallation: vi.fn(),
			auth,
			createAppAuth: vi.fn(() => auth),
		};
	},
);

vi.mock("./db.js", () => ({
	db: {
		query: {
			repository: { findFirst: findRepository },
			githubInstallation: { findFirst: findInstallation },
		},
	},
}));
vi.mock("@octokit/auth-app", () => ({ createAppAuth }));

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("GITHUB_APP_ID", "123");
	vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "test-key");
	findRepository.mockResolvedValue({
		githubId: 42,
		githubInstallationId: "installation",
	});
	findInstallation.mockResolvedValue({ githubInstallationId: 99 });
	createAppAuth.mockReturnValue(auth);
	auth.mockResolvedValue({ token: "installation-token" });
});

afterEach(() => vi.unstubAllEnvs());

test("narrows reporting permissions to the repository's numeric GitHub ID", async () => {
	const permissions = { deployments: "write", statuses: "write" } as const;
	await expect(
		getGitHubAppInstallationToken("repo", { permissions }),
	).resolves.toBe("installation-token");
	expect(findRepository).toHaveBeenCalledWith({
		where: { id: { eq: "repo" } },
	});
	expect(findInstallation).toHaveBeenCalledWith({
		where: { id: { eq: "installation" }, deleted: false },
	});
	expect(auth).toHaveBeenCalledWith({
		type: "installation",
		installationId: 99,
		repositoryIds: [42],
		permissions: { metadata: "read", deployments: "write", statuses: "write" },
	});
});

test("readOnly takes precedence over write permissions for sandbox cloning", async () => {
	await getGitHubAppInstallationToken("repo", {
		readOnly: true,
		permissions: { contents: "write", statuses: "write" },
	});
	expect(auth).toHaveBeenCalledWith({
		type: "installation",
		installationId: 99,
		repositoryIds: [42],
		permissions: { contents: "read", metadata: "read" },
	});
});

test.each([
	undefined,
	{ githubId: null, githubInstallationId: "installation" },
	{ githubId: 42, githubInstallationId: null },
])(
	"cannot mint without a repository and installation ID: %j",
	async (repository) => {
		findRepository.mockResolvedValue(repository);
		await expect(
			getGitHubAppInstallationToken("repo", { readOnly: true }),
		).resolves.toBeNull();
		expect(auth).not.toHaveBeenCalled();
	},
);

test("cannot mint for a missing or deleted installation", async () => {
	findInstallation.mockResolvedValue(undefined);
	await expect(
		getGitHubAppInstallationToken("repo", { readOnly: true }),
	).resolves.toBeNull();
	expect(auth).not.toHaveBeenCalled();
});

test.each(["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"])(
	"cannot mint without %s",
	async (missing) => {
		vi.stubEnv(missing, "");
		await expect(
			getGitHubAppInstallationToken("repo", { readOnly: true }),
		).resolves.toBeNull();
		expect(auth).not.toHaveBeenCalled();
	},
);
