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
	issueRepositoryLease,
	revokeRepositoryCommand,
	revokeRepositoryLease,
	startRepositoryConsent,
} from "./repository-broker.js";

import type { LeaseInput } from "./repository-broker-policy.js";

if (!isNativeOAuthTestDatabaseUrl(process.env.DATABASE_URL)) {
	throw new Error(
		"Repository broker database tests require an isolated local ploytest_* DATABASE_URL",
	);
}
const provider = vi.hoisted(() => ({ mint: vi.fn(), revoke: vi.fn() }));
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
