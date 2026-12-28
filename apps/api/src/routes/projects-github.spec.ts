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

import { eligibleRepositories } from "@/services/repository-broker.js";

import { db, eq, OrganizationRole, tables } from "@meetploy/db";

import { githubWebhook } from "./github-webhook.js";
import { projects } from "./projects.js";
import { repositories } from "./repositories.js";

import type { ServerTypes } from "@/vars.js";

const github = vi.hoisted(() => ({
	readableBy: [] as string[],
	pushableBy: [] as string[],
	repository: {} as object,
	statuses: [] as unknown[],
	failure: null as { status?: number; response?: object } | null,
	installation: { id: 0, account: { id: 0, login: "acme" } },
}));

vi.mock("@octokit/auth-app", () => ({
	createAppAuth: () => () => Promise.resolve({ token: "app-token" }),
}));
vi.mock("@octokit/rest", () => ({
	Octokit: class {
		public constructor(private readonly options: { auth: unknown }) {}

		public rest = {
			repos: {
				listForAuthenticatedUser: () =>
					Promise.resolve({ data: [github.repository] }),
				listCommits: () => Promise.resolve({ data: [] }),
				listPullRequestsAssociatedWithCommit: () =>
					Promise.resolve({ data: [] }),
				createCommitStatus: () => {
					if (!github.pushableBy.includes(String(this.options.auth))) {
						return Promise.reject(new Error("Not Found"));
					}
					github.statuses.push(this.options.auth);
					return Promise.resolve();
				},
			},
		};

		public request(route: string) {
			if (route === "GET /repos/{owner}/{repo}/installation") {
				return Promise.resolve({ data: github.installation });
			}
			if (github.failure) {
				return Promise.reject(
					Object.assign(new Error("GitHub"), github.failure),
				);
			}
			if (route === "GET /user/repos") {
				return Promise.resolve({ data: [github.repository] });
			}
			const token = String(this.options.auth);
			const push = github.pushableBy.includes(token);
			return push || github.readableBy.includes(token)
				? Promise.resolve({ data: { permissions: { push } } })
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

async function createRepository(ownerId = userId) {
	const [repository] = await db
		.insert(tables.repository)
		.values({
			githubId: randomId(),
			name: "app",
			fullName: "acme/app",
			url: "https://github.com/acme/app",
			cloneUrl: "https://github.com/acme/app.git",
			userId: ownerId,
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

async function sendWebhook(event: string, body: string) {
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
	await sendWebhook(event, body);
	return repository.id;
}

function gitHubRepository(repository: { githubId: number | null }) {
	return {
		id: repository.githubId,
		name: "app",
		full_name: "acme/app",
		private: true,
		html_url: "https://github.com/acme/app",
		owner: { id: github.installation.account.id },
	};
}

async function sendPush(repository: { id: string; githubId: number | null }) {
	await sendWebhook(
		"push",
		JSON.stringify({
			installation: github.installation,
			repository: gitHubRepository(repository),
			ref: "refs/heads/main",
			after: randomUUID(),
			commits: [],
		}),
	);
}

async function repositoryUser(id: string) {
	return (await db.query.repository.findFirst({ where: { id: { eq: id } } }))
		?.userId;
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
	github.pushableBy = [];
	github.statuses = [];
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

describe("the user of a stored GitHub repository", () => {
	const userConnection = async (accessTokenExpiresAt: Date | null) => {
		await db
			.update(tables.account)
			.set({ accessTokenExpiresAt })
			.where(eq(tables.account.accountId, String(userAccountId)));
	};

	test.each([
		["can only read it", null],
		["has to reconnect GitHub", new Date(0)],
	])(
		"keeps deploying when a second person connects it who %s",
		async (_, expiresAt) => {
			github.pushableBy = ["holder-token"];
			const repository = await createRepository(holderId);
			github.repository = gitHubRepository(repository);
			expect((await createProject(String(repository.githubId))).status).toBe(
				201,
			);
			await userConnection(expiresAt);

			await sendPush(repository);
			await userConnection(null);

			expect(await repositoryUser(repository.id)).toBe(holderId);
			expect(github.statuses).toEqual(["holder-token"]);
			const deployments = await db.query.deployment.findMany({
				where: { project: { repositoryId: { eq: repository.id } } },
			});
			expect(deployments.map(({ status }) => status)).toEqual(["pending"]);
		},
	);

	test("stays the same in the broker when someone else installed the app", async () => {
		await sendInstallationEvent("installation", holderAccountId);
		expect(await installationOwner()).toBe(holderId);
		github.pushableBy = ["user-token", "holder-token"];
		const repository = await createRepository();
		github.repository = gitHubRepository(repository);

		await sendPush(repository);

		expect(await eligibleRepositories(userId, ["read"])).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: repository.id })]),
		);
	});

	test.each([
		{ user: "push", holder: "push", next: userId },
		{ user: "read", holder: "read", next: userId },
		{ user: "read", holder: "push", next: holderId },
		{ user: "none", holder: "read", next: holderId },
	])(
		"follows what GitHub allows ($user, then $holder)",
		async ({ user, holder, next }) => {
			await sendInstallationEvent("installation", holderAccountId);
			const allowed = (access: string) => [
				...(user === access ? ["user-token"] : []),
				...(holder === access ? ["holder-token"] : []),
			];
			github.readableBy = allowed("read");
			github.pushableBy = allowed("push");
			const repository = await createRepository();

			await sendPush(repository);

			expect(await repositoryUser(repository.id)).toBe(next);
		},
	);

	test("stays the same while GitHub does not answer", async () => {
		await sendInstallationEvent("installation", holderAccountId);
		github.failure = { status: 502 };
		const repository = await createRepository();

		await sendPush(repository);

		expect(await repositoryUser(repository.id)).toBe(userId);
	});
});
