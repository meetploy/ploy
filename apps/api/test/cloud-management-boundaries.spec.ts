import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	db,
	OrganizationRole,
	ProjectVisibility,
	sql,
	tables,
} from "@meetploy/db";

import { app } from "../src/index.js";
import { pkceChallenge } from "../src/services/native-oauth-policy.js";
import {
	exchangeNativeCode,
	issueNativeCode,
} from "../src/services/native-oauth.js";
import {
	isNativeOAuthTestDatabaseUrl,
	prepareNativeOAuthTestDatabase,
} from "../src/services/native-oauth.test-support.js";

const nonce = randomUUID();
const organizationId = `mount-org-${nonce}`;
const projectId = `mount-project-${nonce}`;
const clientId = `mount-client-${nonce}`;
const users = ["owner", "viewer", "outsider"].map((role) => ({
	id: `mount-${role}-${nonce}`,
	email: `${role}-${nonce}@example.test`,
	name: `Mount fixture ${role}`,
}));
const [owner, viewer, outsider] = users;
const tokens = Object.fromEntries(
	users.map((user) => [user.id, `mount-session-${randomUUID()}`]),
);
const priorClients = process.env.NATIVE_OAUTH_CLIENTS;
let validated = false;
let nativeAccess = "";
const policy = `/projects/${projectId}/sandbox-policy`;
const operator = `/projects/${projectId}/operator-sandboxes?${new URLSearchParams({ organizationId })}`;
const registry = `/orgs/${organizationId}/oauth/native/clients`;
const ai = `/orgs/${organizationId}/projects/${projectId}/ai/configuration`;

function request(path: string, token?: string, method = "GET", body?: unknown) {
	return app.request(path, {
		method,
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}
async function assertDenied(token: string | undefined, status: number) {
	for (const path of [policy, operator, registry]) {
		expect((await request(path, token)).status, path).toBe(status);
	}
	expect(
		(await request(ai, token, "PATCH", { enabled: false })).status,
		ai,
	).toBe(status);
}

async function prepare(): Promise<void> {
	const value = process.env.DATABASE_URL;
	if (
		!isNativeOAuthTestDatabaseUrl(value) ||
		new URL(value!).pathname !== "/ploytest_cloud_foundations"
	) {
		throw new Error(
			"Mount smoke requires dedicated local ploytest_cloud_foundations database",
		);
	}
	validated = true;
	await prepareNativeOAuthTestDatabase();
	process.env.NATIVE_OAUTH_CLIENTS = JSON.stringify([
		{
			clientId,
			redirectUris: ["http://127.0.0.1/callback"],
			scopes: ["openid", "phantom"],
		},
	]);
	await db.insert(tables.user).values(users);
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Cloud management mount fixture" });
	await db.insert(tables.userOrganization).values([
		{ userId: owner.id, organizationId, role: OrganizationRole.OWNER },
		{ userId: viewer.id, organizationId, role: OrganizationRole.VIEWER },
	]);
	await db.insert(tables.project).values({
		id: projectId,
		organizationId,
		name: "Mount fixture",
		deploymentUrl: `https://mount-${nonce}.example.test`,
		visibility: ProjectVisibility.PRIVATE,
	});
	await db.insert(tables.session).values(
		users.map((user) => ({
			userId: user.id,
			token: tokens[user.id],
			expiresAt: new Date(Date.now() + 60000),
		})),
	);
	const verifier = "m".repeat(43);
	const redirectUri = "http://127.0.0.1:49152/callback";
	const code = await issueNativeCode({
		userId: owner.id,
		clientId,
		redirectUri,
		codeChallenge: pkceChallenge(verifier)!,
		scope: "openid phantom",
	});
	const native = await exchangeNativeCode({
		clientId,
		code,
		redirectUri,
		codeVerifier: verifier,
	});
	if (!native) {
		throw new Error("Fixture native credential issuance failed");
	}
	nativeAccess = native.access_token;
}
async function cleanup(): Promise<void> {
	try {
		if (validated) {
			await db
				.delete(tables.project)
				.where(sql`${tables.project.id} = ${projectId}`);
			await db
				.delete(tables.organization)
				.where(sql`${tables.organization.id} = ${organizationId}`);
			for (const user of users) {
				await db.delete(tables.user).where(sql`${tables.user.id} = ${user.id}`);
			}
		}
	} finally {
		if (priorClients === undefined) {
			delete process.env.NATIVE_OAUTH_CLIENTS;
		} else {
			process.env.NATIVE_OAUTH_CLIENTS = priorClients;
		}
	}
}

beforeAll(prepare);
afterAll(cleanup);

describe("actual app cloud management mount authorization", () => {
	it("legacy platform owner can read policy, operator list and native registry through real root mounts", async () => {
		const results = await Promise.all([
			request(policy, tokens[owner.id]),
			request(operator, tokens[owner.id]),
			request(registry, tokens[owner.id]),
		]);
		for (const response of results) {
			expect(response.status).toBe(200);
		}
		expect(await results[0].json()).toEqual({ policy: null });
		expect(await results[1].json()).toEqual({ sandboxes: [] });
		expect(await results[2].json()).toEqual({ clients: [] });
	});
	it("legacy owner can reach own-project AI configuration without an SDK or inference request", async () => {
		const response = await request(ai, tokens[owner.id], "PATCH", {
			enabled: false,
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ projectId, enabled: false });
	});
	it("valid native identity bearer remains unauthorized for every platform management mount", async () => {
		const identity = await request("/oauth/native/userinfo", nativeAccess);
		expect(identity.status).toBe(200);
		expect(await identity.json()).toMatchObject({
			sub: owner.id,
			aud: clientId,
			client_id: clientId,
		});
		await assertDenied(nativeAccess, 401);
	});
	it("real viewer session cannot cross owner/admin boundaries", async () => {
		await assertDenied(tokens[viewer.id], 403);
	});
	it("real nonmember session cannot discover or manage another organization's resources", async () => {
		await assertDenied(tokens[outsider.id], 404);
	});
	it("unauthenticated requests cannot bypass root middleware through new parameter names", async () => {
		await assertDenied(undefined, 401);
	});
});
