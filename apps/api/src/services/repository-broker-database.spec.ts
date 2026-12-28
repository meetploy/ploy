import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { db, OrganizationRole, sql, tables } from "@meetploy/db";

import { pkceChallenge } from "./native-oauth-policy.js";
import {
	exchangeNativeCode,
	issueNativeCode,
	nativeUserinfo,
} from "./native-oauth.js";
import {
	prepareNativeOAuthTestDatabase,
	isNativeOAuthTestDatabaseUrl,
} from "./native-oauth.test-support.js";
import {
	approveRepositoryConsent,
	configureBroker,
	findBroker,
	eligibleRepositories,
	issueRepositoryLease,
	revokeRepositoryCommand,
	revokeRepositoryLease,
	startRepositoryConsent,
	createBrokerPullRequest,
	revokeRepositoryGrant,
} from "./repository-broker.js";

import type { LeaseInput } from "./repository-broker-policy.js";

if (!isNativeOAuthTestDatabaseUrl(process.env.DATABASE_URL)) {
	throw new Error(
		"Repository broker database tests require an isolated local ploytest_* DATABASE_URL",
	);
}
const provider = vi.hoisted(() => ({ mint: vi.fn(), revoke: vi.fn() }));
const github = vi.hoisted(() => ({
	/** What the owner's own GitHub connection may do, by repository id. */
	repositories: new Map<number, { push: boolean }>(),
	failure: null as { status?: number } | null,
}));
vi.mock("@octokit/rest", () => ({
	Octokit: class {
		public constructor(private readonly options: { auth: unknown }) {}

		public async request(
			route: string,
			{ repository_id: id = 0, page = 1 }: Record<string, number>,
		) {
			if (github.failure) {
				throw Object.assign(new Error("GitHub"), github.failure);
			}
			expect(this.options.auth).toBe("owner-token");
			if (route === "GET /user/repos") {
				const all = [...github.repositories].map(([id, permissions]) => ({
					id,
					permissions,
				}));
				return { data: all.slice((page - 1) * 100, page * 100) };
			}
			const permissions = github.repositories.get(id);
			if (!permissions) {
				throw Object.assign(new Error("Not Found"), { status: 404 });
			}
			return { data: { id, permissions } };
		}
	},
}));
vi.mock("@meetploy/source", () => ({
	issueSelectedRepositoryCredential: provider.mint,
	revokeSelectedRepositoryCredential: provider.revoke,
}));
const suffix = randomUUID();
const adminId = `broker-admin-${suffix}`,
	ownerId = `broker-owner-${suffix}`,
	foreignId = `broker-foreign-${suffix}`;
const orgId = `broker-org-${suffix}`,
	projectId = `broker-project-${suffix}`,
	installationId = `broker-install-${suffix}`,
	foreignInstallationId = `broker-foreign-install-${suffix}`,
	repositoryId = `broker-repo-${suffix}`,
	foreignRepositoryId = `broker-foreign-repo-${suffix}`;
const clientId = `org_${orgId}_brokerfixture`,
	tenantId = `tenant-${suffix}`,
	githubId = randomInt(1000000000, 1500000000),
	installationNumericId = randomInt(1500000000, 2000000000);
const serviceSecret = randomBytes(32).toString("base64url");
let brokerId: string;
let canonicalOwner: string;
async function prepareBrokerSchema() {
	await prepareNativeOAuthTestDatabase();

	await db.transaction(async (tx) => {
		await tx.execute(sql`SELECT pg_advisory_xact_lock(614189228)`);
		const existing = await tx.execute<{
			grant: string | null;
			lease: string | null;
			broker: string | null;
		}>(
			sql`SELECT to_regclass('public.repository_broker_grant') AS grant, to_regclass('public.repository_broker_lease') AS lease, to_regclass('public.service_repository_broker') AS broker`,
		);
		const state = existing.rows[0];
		if (state.grant && state.lease && state.broker) {
			return;
		}
		if (state.grant || state.lease || state.broker) {
			throw new Error(
				"Partial local broker schema; refusing to reset existing tables",
			);
		}
		const directory = new URL(
			"../../../../packages/db/migrations/",
			import.meta.url,
		);
		const migrations = readdirSync(directory, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) =>
				readFileSync(new URL(`${entry.name}/migration.sql`, directory), "utf8"),
			)
			.filter((migration) =>
				migration.includes('CREATE TABLE "service_repository_broker"'),
			);
		if (migrations.length !== 1) {
			throw new Error(
				"Generate the reviewed additive broker migration before database tests",
			);
		}
		await tx.execute(sql.raw(migrations[0]));
	});
}
async function consent(permissions: string[] = ["read", "publish"]) {
	const b = await findBroker(brokerId);
	const pending = await startRepositoryConsent(b, canonicalOwner, {
		tenantId,
		permissions,
		ttlSeconds: 3600,
	});
	const ticket = new URL(pending.consentUrl).searchParams.get("ticket");
	if (!ticket) {
		throw new Error("Fixture consent ticket missing");
	}
	return { b, pending, ticket };
}
async function selected() {
	const c = await consent();
	return {
		b: c.b,
		selection: await approveRepositoryConsent(
			c.pending.consentId,
			c.ticket,
			canonicalOwner,
			repositoryId,
		),
	};
}
function scope(
	binding: Awaited<ReturnType<typeof selected>>["selection"]["binding"],
): LeaseInput {
	const { url: _url, ...input } = binding;
	return {
		...input,
		taskId: randomUUID(),
		revision: "a".repeat(40),
		operation: "read",
		ttlSeconds: 120,
	};
}
beforeAll(async () => {
	await prepareBrokerSchema();
	await db.insert(tables.user).values(
		[adminId, ownerId, foreignId].map((id) => ({
			id,
			email: `${id}@example.test`,
			emailVerified: true,
		})),
	);
	await db.insert(tables.account).values({
		userId: ownerId,
		providerId: "github",
		accountId: ownerId,
		accessToken: "owner-token",
	});
	await db
		.insert(tables.organization)
		.values({ id: orgId, name: "Broker operator fixture" });
	await db.insert(tables.userOrganization).values({
		userId: adminId,
		organizationId: orgId,
		role: OrganizationRole.OWNER,
	});
	await db.insert(tables.project).values({
		id: projectId,
		organizationId: orgId,
		name: "Broker service fixture",
		deploymentUrl: `https://${suffix}.example.test`,
	});
	await db.insert(tables.nativeOauthClient).values({
		clientId,
		organizationId: orgId,
		name: "Broker native fixture",
		redirectUris: ["http://127.0.0.1/callback"],
		scopes: ["openid"],
		allowPublicLogin: true,
	});
	await db.insert(tables.githubInstallation).values([
		{
			id: installationId,
			userId: ownerId,
			githubInstallationId: installationNumericId,
			githubAccountId: `owner-${suffix}`,
			githubAccountLogin: "customer-org",
		},
		{
			id: foreignInstallationId,
			userId: foreignId,
			githubInstallationId: installationNumericId + 1,
			githubAccountId: `foreign-${suffix}`,
			githubAccountLogin: "foreign-org",
		},
	]);
	await db.insert(tables.repository).values([
		{
			id: repositoryId,
			userId: ownerId,
			githubId,
			githubInstallationId: installationId,
			name: "private",
			fullName: "customer-org/private",
			private: true,
			url: "https://github.com/customer-org/private",
			cloneUrl: "https://github.com/customer-org/private.git",
		},
		{
			id: foreignRepositoryId,
			userId: foreignId,
			githubId: githubId + 1,
			githubInstallationId: foreignInstallationId,
			name: "private",
			fullName: "foreign-org/private",
			private: true,
			url: "https://github.com/foreign-org/private",
			cloneUrl: "https://github.com/foreign-org/private.git",
		},
	]);
	const verifier = "v".repeat(43),
		redirectUri = "http://127.0.0.1:49152/callback";
	const code = await issueNativeCode({
		userId: ownerId,
		clientId,
		redirectUri,
		scope: "openid",
		codeChallenge: pkceChallenge(verifier)!,
	});
	const credentials = await exchangeNativeCode({
		code,
		clientId,
		redirectUri,
		codeVerifier: verifier,
	});
	if (!credentials) {
		throw new Error("Fixture native exchange failed");
	}
	const principal = await nativeUserinfo(
		credentials.access_token,
		clientId,
		[],
	);
	if (!principal) {
		throw new Error("Fixture scoped native principal missing");
	}
	canonicalOwner = principal.sub;
	const configured = await configureBroker(adminId, orgId, projectId, {
		nativeClientId: clientId,
		nativeClientRevision: 1,
		serviceSecret,
		enabled: true,
		publishEnabled: true,
	});
	brokerId = configured.id;
});
beforeEach(() => {
	github.repositories = new Map([[githubId, { push: true }]]);
	github.failure = null;
	provider.mint.mockReset().mockImplementation(async () => ({
		token: `fixture-${randomUUID()}`,
		credentialExpiresAt: Date.now() + 3600000,
	}));
	provider.revoke.mockReset().mockResolvedValue(true);
});
afterAll(async () => {
	if (brokerId) {
		await db
			.delete(tables.repositoryBrokerLease)
			.where(sql`${tables.repositoryBrokerLease.brokerId} = ${brokerId}`);
	}
	await db
		.delete(tables.organization)
		.where(sql`${tables.organization.id} = ${orgId}`);
	await db
		.delete(tables.user)
		.where(sql`${tables.user.id} IN (${adminId}, ${ownerId}, ${foreignId})`);
});
describe("repository broker with isolated PostgreSQL and scoped native identity", () => {
	it("lets an actual native public nonmember consent to their own private organization repository", async () => {
		expect(canonicalOwner).toBe(ownerId);
		expect(
			await db.query.userOrganization.findFirst({
				where: { userId: ownerId, organizationId: orgId },
			}),
		).toBeUndefined();
		const { selection } = await selected();
		expect(selection.repository).toMatchObject({
			id: `github_${githubId}`,
			url: "https://github.com/customer-org/private.git",
			permissions: ["read", "publish"],
		});
		expect(selection.binding.identity.subject).toBe(ownerId);
		expect(provider.mint).not.toHaveBeenCalled();
	});
	it("offers the repositories GitHub shows to the user", async () => {
		const names = async (permissions: string[]) =>
			(await eligibleRepositories(ownerId, permissions)).map(({ id }) => id);
		const others = Array.from({ length: 120 }, (_, index) => index + 1);
		github.repositories = new Map(
			[...others, githubId].map((id) => [id, { push: false }]),
		);
		expect(await names(["read"])).toEqual([repositoryId]);
		expect(await names(["read", "publish"])).toEqual([]);

		github.repositories.set(githubId, { push: true });
		expect(await names(["read", "publish"])).toEqual([repositoryId]);

		github.repositories.delete(githubId);
		expect(await names(["read"])).toEqual([]);

		github.failure = { status: 502 };
		await expect(names(["read"])).rejects.toMatchObject({ status: 503 });
	});
	it("works for an installation without a recorded owner", async () => {
		const setOwner = async (userId: string | null) =>
			await db
				.update(tables.githubInstallation)
				.set({ userId })
				.where(sql`${tables.githubInstallation.id} = ${installationId}`);
		await setOwner(null);
		try {
			expect(await eligibleRepositories(ownerId, ["read"])).toHaveLength(1);
			const { b, selection } = await selected();
			const lease = await issueRepositoryLease(b, scope(selection.binding));
			expect(lease.token).toBeTruthy();
		} finally {
			await setOwner(ownerId);
		}
	});
	it("asks GitHub before a repository is approved", async () => {
		const approve = async (permissions: string[]) => {
			const c = await consent(permissions);
			return await approveRepositoryConsent(
				c.pending.consentId,
				c.ticket,
				ownerId,
				repositoryId,
			);
		};
		github.repositories = new Map([[githubId, { push: false }]]);
		await expect(approve(["read", "publish"])).rejects.toMatchObject({
			status: 403,
		});
		expect((await approve(["read"])).repository.permissions).toEqual(["read"]);

		github.repositories.clear();
		await expect(approve(["read"])).rejects.toMatchObject({ status: 403 });
		github.failure = {};
		await expect(approve(["read"])).rejects.toMatchObject({ status: 503 });
	});
	it("asks GitHub before each credential is issued", async () => {
		const { b, selection } = await selected();
		const issue = async (operation: "read" | "push") =>
			await issueRepositoryLease(b, {
				...scope(selection.binding),
				operation,
				...(operation === "push"
					? {
							command: {
								operation,
								commandId: randomUUID(),
								expectedRevision: "b".repeat(40),
								expectedContentHash: "c".repeat(64),
								confirm: true as const,
								branch: "task/fixture",
							},
						}
					: {}),
			});
		github.repositories.set(githubId, { push: false });
		await expect(issue("push")).rejects.toMatchObject({ status: 403 });
		expect(provider.mint).not.toHaveBeenCalled();
		expect((await issue("read")).token).toBeTruthy();
		provider.mint.mockClear();

		github.repositories.clear();
		await expect(issue("read")).rejects.toMatchObject({ status: 403 });
		for (const failure of [{}, { status: 500 }, { status: 429 }]) {
			github.failure = failure;
			await expect(issue("read")).rejects.toMatchObject({ status: 503 });
		}
		github.failure = { status: 401 };
		await expect(issue("read")).rejects.toMatchObject({ status: 403 });
		expect(provider.mint).not.toHaveBeenCalled();

		github.failure = null;
		github.repositories.set(githubId, { push: true });
		expect((await issue("push")).token).toBeTruthy();
	});
	it("rejects foreign repository ownership and nonmember service credential provisioning", async () => {
		const c = await consent();
		await expect(
			approveRepositoryConsent(
				c.pending.consentId,
				c.ticket,
				ownerId,
				foreignRepositoryId,
			),
		).rejects.toMatchObject({ status: 403 });
		await expect(
			configureBroker(ownerId, orgId, projectId, {
				nativeClientId: clientId,
				nativeClientRevision: 1,
				serviceSecret,
				enabled: true,
				publishEnabled: true,
			}),
		).rejects.toMatchObject({ status: 404 });
		expect(provider.mint).not.toHaveBeenCalled();
	});
	it("atomically consumes a consent once under concurrent approval and keeps one active repository grant", async () => {
		const c = await consent();
		const results = await Promise.allSettled(
			Array.from({ length: 6 }, () =>
				approveRepositoryConsent(
					c.pending.consentId,
					c.ticket,
					ownerId,
					repositoryId,
				),
			),
		);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		const grants = await db.query.repositoryBrokerGrant.findMany({
			where: {
				brokerId,
				ownerUserId: ownerId,
				tenantId,
				providerRepositoryId: `github_${githubId}`,
				status: "active",
			},
		});
		expect(grants).toHaveLength(1);
		expect(grants[0].id).toBe(c.pending.consentId);
	});
	it("persists encrypted provider credentials before delivery and reuses the same live issuance", async () => {
		const { b, selection } = await selected();
		const input = scope(selection.binding);
		const lease = await issueRepositoryLease(b, input);
		expect((await issueRepositoryLease(b, input)).grantId).toBe(lease.grantId);
		expect(provider.mint).toHaveBeenCalledTimes(1);
		expect(provider.mint).toHaveBeenCalledWith(
			installationNumericId,
			githubId,
			"read",
			expect.any(Number),
		);
		const raw = await db.execute<{ token: string }>(
			sql`SELECT token FROM repository_broker_lease WHERE id = ${lease.grantId}`,
		);
		expect(raw.rows[0].token).not.toBe(lease.token);
		expect(raw.rows[0].token).toMatch(/^ploy:v1:/);
		expect(
			(
				await db.query.repositoryBrokerLease.findFirst({
					where: { id: lease.grantId },
				})
			)?.token,
		).toBe(lease.token);
		expect(await revokeRepositoryLease(b.id, lease.grantId)).toMatchObject({
			revoked: true,
			pending: false,
		});
	});
	it("keeps cancellation pending while mint is in flight and revokes its late returned token", async () => {
		const { b, selection } = await selected();
		const command = {
			operation: "push" as const,
			commandId: randomUUID(),
			expectedRevision: "b".repeat(40),
			expectedContentHash: "c".repeat(64),
			confirm: true as const,
			branch: "task/fixture",
		};
		const input: LeaseInput = {
			...scope(selection.binding),
			operation: "push",
			command,
		};
		let entered!: () => void, finish!: () => void;
		const admitted = new Promise<void>((resolve) => {
				entered = resolve;
			}),
			gate = new Promise<void>((resolve) => {
				finish = resolve;
			});
		const token = `fixture-late-${randomUUID()}`;
		provider.mint.mockImplementationOnce(async () => {
			entered();
			await gate;
			return { token, credentialExpiresAt: Date.now() + 3600000 };
		});
		const result = issueRepositoryLease(b, input).then(
			() => "unexpected delivery",
			() => "cancelled",
		);
		await admitted;
		expect(await revokeRepositoryCommand(b, input)).toMatchObject({
			revoked: false,
			pending: true,
		});
		finish();
		expect(await result).toBe("cancelled");
		expect(provider.revoke).toHaveBeenCalledWith(token);
		expect(await revokeRepositoryCommand(b, input)).toMatchObject({
			revoked: true,
			pending: false,
		});
	});
	it("never treats elapsed advisory time as proof of unknown provider-token expiry", async () => {
		const { b, selection } = await selected();
		const input = scope(selection.binding);
		provider.mint.mockRejectedValueOnce(new Error("lost provider ACK"));
		await expect(issueRepositoryLease(b, input)).rejects.toThrow(
			"outcome uncertain",
		);
		const record = await db.query.repositoryBrokerLease.findFirst({
			where: { brokerId, taskId: input.taskId, operation: "read" },
		});
		if (!record) {
			throw new Error("Fixture pending issuance missing");
		}
		await db
			.update(tables.repositoryBrokerLease)
			.set({ credentialExpiresAt: new Date(0), expiresAt: new Date(0) })
			.where(sql`${tables.repositoryBrokerLease.id} = ${record.id}`);
		expect(await revokeRepositoryCommand(b, input)).toMatchObject({
			revoked: false,
			pending: true,
			uncertain: true,
		});
		await expect(issueRepositoryLease(b, input)).rejects.toMatchObject({
			status: 403,
		});
		expect(provider.mint).toHaveBeenCalledTimes(1);
	});
	it("fences changed original source and replacement grants from existing tasks", async () => {
		const { b, selection } = await selected();
		const input = scope(selection.binding);
		const lease = await issueRepositoryLease(b, input);
		await revokeRepositoryLease(b.id, lease.grantId);
		await expect(
			issueRepositoryLease(b, { ...input, revision: "d".repeat(40) }),
		).rejects.toThrow("Task source");
		const replacement = await selected();
		const { url: _url, ...binding } = replacement.selection.binding;
		await expect(
			issueRepositoryLease(replacement.b, { ...input, ...binding }),
		).rejects.toThrow("Task source");
		expect(provider.mint).toHaveBeenCalledTimes(1);
	});
});
async function assertNoPublicationAfterRevocation(
	kind: "task" | "command" | "lease" | "client" | "broker" | "grant",
) {
	const { b, selection } = await selected();
	const command = {
		operation: "pr" as const,
		commandId: randomUUID(),
		expectedRevision: "b".repeat(40),
		expectedContentHash: "c".repeat(64),
		confirm: true as const,
		branch: "task/fenced-publication",
		base: "main",
		title: "Fixture publication",
	};
	const input: LeaseInput = {
		...scope(selection.binding),
		operation: "pr",
		command,
	};
	let entered!: () => void, resume!: () => void;
	const comparing = new Promise<void>((resolve) => {
			entered = resolve;
		}),
		barrier = new Promise<void>((resolve) => {
			resume = resolve;
		});
	let posts = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			if (url.endsWith("/pulls") && init?.method === "POST") {
				posts++;
				return new Response(
					JSON.stringify({
						number: 1,
						html_url: "https://github.com/customer-org/private/pull/1",
						head: {
							sha: command.expectedRevision,
							ref: command.branch,
							repo: { id: githubId },
						},
						base: { ref: "main" },
					}),
				);
			}
			if (url.includes("/compare/")) {
				entered();
				await barrier;
				return new Response(JSON.stringify({ status: "ahead" }));
			}
			if (url.includes("/git/ref/heads/")) {
				return new Response(
					JSON.stringify({
						object: {
							sha: url.endsWith("main")
								? "d".repeat(40)
								: command.expectedRevision,
							type: "commit",
						},
					}),
				);
			}
			return new Response(
				JSON.stringify({ id: githubId, full_name: "customer-org/private" }),
			);
		}),
	);
	provider.revoke.mockResolvedValue(false);
	const outcome = createBrokerPullRequest(b, input).then(
		() => "published",
		() => "fenced",
	);
	try {
		await comparing;
		if (kind === "task" || kind === "command") {
			const result = await revokeRepositoryCommand(b, {
				tenantId: input.tenantId,
				identity: input.identity,
				taskId: input.taskId,
				...(kind === "command" ? { commandId: command.commandId } : {}),
			});
			expect(result.pending).toBe(true);
		} else if (kind === "lease") {
			const row = await db.query.repositoryBrokerLease.findFirst({
				where: { brokerId, taskId: input.taskId, operation: "pr" },
			});
			expect((await revokeRepositoryLease(b.id, row!.id)).pending).toBe(true);
		} else if (kind === "client") {
			await db
				.update(tables.nativeOauthClient)
				.set({ revision: b.nativeClientRevision + 1 })
				.where(sql`${tables.nativeOauthClient.clientId} = ${clientId}`);
		} else if (kind === "broker") {
			await db
				.update(tables.serviceRepositoryBroker)
				.set({ version: b.version + 1 })
				.where(sql`${tables.serviceRepositoryBroker.id} = ${brokerId}`);
		} else {
			await revokeRepositoryGrant(
				b,
				selection.binding.authorizationId,
				ownerId,
			);
		}
		resume();
		await outcome;
		expect(posts).toBe(0);
	} finally {
		resume();
		vi.unstubAllGlobals();
		if (kind === "client") {
			await db
				.update(tables.nativeOauthClient)
				.set({ revision: b.nativeClientRevision })
				.where(sql`${tables.nativeOauthClient.clientId} = ${clientId}`);
		}
		if (kind === "broker") {
			await db
				.update(tables.serviceRepositoryBroker)
				.set({ version: b.version })
				.where(sql`${tables.serviceRepositoryBroker.id} = ${brokerId}`);
		}
	}
}

describe("publication handoff cannot cross committed revocation", () => {
	it.each(["task", "command"] as const)(
		"never dispatches a new PR after %s revocation even when upstream token deletion fails",
		assertNoPublicationAfterRevocation,
	);
});

describe("publication authority is reloaded at final dispatch", () => {
	it.each(["lease", "client", "broker", "grant"] as const)(
		"does not dispatch after the %s fence changes during preflight",
		assertNoPublicationAfterRevocation,
	);
});
async function assertPublicationOutcome(mode: "success" | "lost-ack") {
	const { b, selection } = await selected();
	const command = {
		operation: "pr" as const,
		commandId: randomUUID(),
		expectedRevision: "b".repeat(40),
		expectedContentHash: "c".repeat(64),
		confirm: true as const,
		branch: "task/single-connection",
		base: "main",
		title: "Fixture publication",
	};
	const input: LeaseInput = {
		...scope(selection.binding),
		operation: "pr",
		command,
	};
	let posts = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			if (url.endsWith("/pulls") && init?.method === "POST") {
				posts++;
				if (mode === "lost-ack") {
					throw new Error("Fixture response lost after dispatch");
				}
				return new Response(
					JSON.stringify({
						number: 1,
						html_url: "https://github.com/customer-org/private/pull/1",
						head: {
							sha: command.expectedRevision,
							ref: command.branch,
							repo: { id: githubId },
						},
						base: { ref: "main" },
					}),
				);
			}
			if (url.includes("/compare/")) {
				return new Response(JSON.stringify({ status: "ahead" }));
			}
			if (url.includes("/git/ref/heads/")) {
				return new Response(
					JSON.stringify({
						object: {
							sha: url.endsWith("main")
								? "d".repeat(40)
								: command.expectedRevision,
							type: "commit",
						},
					}),
				);
			}
			return new Response(
				JSON.stringify({ id: githubId, full_name: "customer-org/private" }),
			);
		}),
	);
	try {
		if (mode === "success") {
			const result = await createBrokerPullRequest(b, input);
			expect(result.pullRequest.number).toBe(1);
			expect(result.revocation).toMatchObject({
				revoked: true,
				pending: false,
			});
		} else {
			await expect(createBrokerPullRequest(b, input)).rejects.toThrow(
				"inspect",
			);
			expect(
				await revokeRepositoryCommand(b, {
					...input,
					commandId: command.commandId,
				}),
			).toMatchObject({ revoked: true, pending: true, uncertain: true });
			await expect(createBrokerPullRequest(b, input)).rejects.toThrow(
				"already attempted",
			);
		}
		const row = await db.query.repositoryBrokerLease.findFirst({
			where: { brokerId, taskId: input.taskId, operation: "pr" },
		});
		expect(row?.publicationStatus).toBe(
			mode === "success" ? "created" : "uncertain",
		);
		expect(row?.token).toBeNull();
		expect(posts).toBe(1);
	} finally {
		vi.unstubAllGlobals();
	}
}
async function assertRevocationCannotAcknowledgeAcrossDispatch(
	kind: "command" | "client" | "command-lost-ack",
) {
	const { b, selection } = await selected();
	const command = {
		operation: "pr" as const,
		commandId: randomUUID(),
		expectedRevision: "b".repeat(40),
		expectedContentHash: "c".repeat(64),
		confirm: true as const,
		branch: "task/locked-dispatch",
		base: "main",
		title: "Fixture publication",
	};
	const input: LeaseInput = {
		...scope(selection.binding),
		operation: "pr",
		command,
	};
	let entered!: () => void, resume!: () => void;
	const posting = new Promise<void>((resolve) => {
			entered = resolve;
		}),
		barrier = new Promise<void>((resolve) => {
			resume = resolve;
		});
	let posts = 0,
		acknowledged = false;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			if (url.endsWith("/pulls") && init?.method === "POST") {
				posts++;
				entered();
				await barrier;
				if (kind === "command-lost-ack") {
					throw new Error("Fixture response lost after dispatch");
				}
				return new Response(
					JSON.stringify({
						number: 1,
						html_url: "https://github.com/customer-org/private/pull/1",
						head: {
							sha: command.expectedRevision,
							ref: command.branch,
							repo: { id: githubId },
						},
						base: { ref: "main" },
					}),
				);
			}
			if (url.includes("/compare/")) {
				return new Response(JSON.stringify({ status: "ahead" }));
			}
			if (url.includes("/git/ref/heads/")) {
				return new Response(
					JSON.stringify({
						object: {
							sha: url.endsWith("main")
								? "d".repeat(40)
								: command.expectedRevision,
							type: "commit",
						},
					}),
				);
			}
			return new Response(
				JSON.stringify({ id: githubId, full_name: "customer-org/private" }),
			);
		}),
	);
	const publication = createBrokerPullRequest(b, input);
	try {
		await posting;
		const revocation = (
			kind !== "client"
				? revokeRepositoryCommand(b, { ...input, commandId: command.commandId })
				: db
						.update(tables.nativeOauthClient)
						.set({ revision: b.nativeClientRevision + 1 })
						.where(sql`${tables.nativeOauthClient.clientId} = ${clientId}`)
		).then((value) => {
			acknowledged = true;
			return value;
		});
		let blocked = false;
		for (let i = 0; i < 100 && !blocked; i++) {
			const rows = await db.execute<{ blocked: boolean }>(
				sql`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND (query LIKE '%repository_broker_lease%' OR query LIKE '%native_oauth_client%')) AS blocked`,
			);
			blocked = rows.rows[0].blocked;
		}
		expect(blocked).toBe(true);
		expect(acknowledged).toBe(false);
		expect(posts).toBe(1);
		resume();
		if (kind === "command-lost-ack") {
			await expect(publication).rejects.toThrow("inspect");
			expect(await revocation).toMatchObject({
				revoked: true,
				pending: true,
				uncertain: true,
			});
		} else {
			await publication;
			await revocation;
		}
		expect(acknowledged).toBe(true);
		expect(posts).toBe(1);
	} finally {
		resume();
		await publication.catch(() => undefined);
		vi.unstubAllGlobals();
		if (kind === "client") {
			await db
				.update(tables.nativeOauthClient)
				.set({ revision: b.nativeClientRevision })
				.where(sql`${tables.nativeOauthClient.clientId} = ${clientId}`);
		}
	}
}

describe("publication dispatch durability", () => {
	it("commits successful publication using one checked-out database connection", () =>
		assertPublicationOutcome("success"));
	it("retains unknown publication after token revocation and never replays a lost dispatch acknowledgement", () =>
		assertPublicationOutcome("lost-ack"));
	it
		.skipIf(process.env.DB_POOL_MAX === "1")
		.each(["command", "client"] as const)(
		"does not acknowledge %s revocation while a dispatch already owns its row fence",
		assertRevocationCannotAcknowledgeAcrossDispatch,
	);
});

it("never acknowledges an unknown already-dispatched PR as completed cancellation after token deletion", () =>
	assertRevocationCannotAcknowledgeAcrossDispatch("command-lost-ack"));
