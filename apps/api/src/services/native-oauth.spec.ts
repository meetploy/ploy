import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { db, sql, tables } from "@meetploy/db";

import * as nativePolicy from "./native-oauth-policy.js";
import {
	nativeTokenHash,
	parseNativeClients,
	pkceChallenge,
} from "./native-oauth-policy.js";
import {
	exchangeNativeCode,
	issueNativeCode,
	nativeUserinfo,
	refreshNativeToken,
	revokeNativeToken,
} from "./native-oauth.js";
import { prepareNativeOAuthTestDatabase } from "./native-oauth.test-support.js";

const clientId = "suneiro-desktop";
const redirectUri = "http://127.0.0.1:49152/callback";
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wWFOEjXk123456";
const userId = `native-test-${randomUUID()}`;
const previousClients = process.env.NATIVE_OAUTH_CLIENTS;
const clients = [clientId, "other-desktop"].map((id) => ({
	clientId: id,
	redirectUris: ["http://127.0.0.1/callback"],
	scopes: ["openid", "profile", "email", "phantom"],
}));

async function makeCode(scope = "openid profile email phantom") {
	return await issueNativeCode({
		userId,
		clientId,
		redirectUri,
		codeChallenge: pkceChallenge(verifier)!,
		scope,
	});
}
async function exchange(
	code: string,
	overrides: Partial<Parameters<typeof exchangeNativeCode>[0]> = {},
) {
	return await exchangeNativeCode({
		clientId,
		code,
		redirectUri,
		codeVerifier: verifier,
		...overrides,
	});
}
async function tokens(scope?: string) {
	const result = await exchange(await makeCode(scope));
	expect(result).not.toBeNull();
	return result!;
}

beforeAll(async () => {
	await prepareNativeOAuthTestDatabase();
	process.env.NATIVE_OAUTH_CLIENTS = JSON.stringify(clients);
	await db.insert(tables.user).values({
		id: userId,
		email: `${userId}@example.test`,
		name: "Native test",
		emailVerified: true,
	});
});

afterAll(async () => {
	await db.delete(tables.user).where(sql`${tables.user.id} = ${userId}`);
	if (previousClients === undefined) {
		delete process.env.NATIVE_OAUTH_CLIENTS;
	} else {
		process.env.NATIVE_OAUTH_CLIENTS = previousClients;
	}
});

describe("native OAuth persistence and security", () => {
	it("issues hashed, bounded app-only tokens without platform sessions", async () => {
		const code = await makeCode();
		const storedCode = await db.query.nativeOauthCode.findFirst({
			where: { codeHash: nativeTokenHash(code) },
		});
		expect(storedCode?.codeHash).not.toBe(code);
		expect(storedCode!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(
			120000,
		);
		const result = (await exchange(code))!;
		expect(result.expires_in).toBe(600);
		expect(result.token_type).toBe("Bearer");
		expect(result.access_token).not.toBe(result.refresh_token);
		const stored = await db.query.nativeOauthCredential.findFirst({
			where: { accessHash: nativeTokenHash(result.access_token) },
		});
		expect(stored?.refreshHash).toBe(nativeTokenHash(result.refresh_token));
		expect(JSON.stringify(stored)).not.toContain(result.access_token);
		expect(JSON.stringify(stored)).not.toContain(result.refresh_token);
		expect(
			await db.query.session.findFirst({
				where: { token: result.access_token },
			}),
		).toBeUndefined();
		expect(
			await nativeUserinfo(result.access_token, clientId, ["phantom"]),
		).toMatchObject({
			sub: userId,
			aud: clientId,
			client_id: clientId,
			scope: result.scope,
			email: `${userId}@example.test`,
		});
		expect(await nativeUserinfo(result.refresh_token)).toBeNull();
		expect(await nativeUserinfo(code)).toBeNull();
	});

	it("atomically consumes an authorization code exactly once under concurrent exchange", async () => {
		const code = await makeCode();
		const results = await Promise.all(
			Array.from({ length: 8 }, () => exchange(code)),
		);
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await exchange(code)).toBeNull();
	});

	it("does not consume a code for wrong PKCE, client, or redirect bindings", async () => {
		const code = await makeCode();
		for (const overrides of [
			{ codeVerifier: "a".repeat(43) },
			{ codeVerifier: "short" },
			{ clientId: "other-desktop" },
			{ redirectUri: "http://127.0.0.1:49153/callback" },
		]) {
			expect(await exchange(code, overrides)).toBeNull();
		}
		expect(await exchange(code)).not.toBeNull();
	});

	it("rejects expired codes including the expiry boundary", async () => {
		const code = await makeCode();
		await db
			.update(tables.nativeOauthCode)
			.set({ expiresAt: new Date() })
			.where(
				sql`${tables.nativeOauthCode.codeHash} = ${nativeTokenHash(code)}`,
			);
		expect(await exchange(code)).toBeNull();
	});

	it("rotates refresh tokens and invalidates prior access tokens", async () => {
		const first = await tokens();
		const second = (await refreshNativeToken(clientId, first.refresh_token))!;
		expect(second.refresh_token).not.toBe(first.refresh_token);
		expect(second.scope).toBe(first.scope);
		expect(await nativeUserinfo(first.access_token)).toBeNull();
		expect(await nativeUserinfo(second.access_token)).not.toBeNull();
		const old = await db.query.nativeOauthCredential.findFirst({
			where: { refreshHash: nativeTokenHash(first.refresh_token) },
		});
		const grant = await db.query.nativeOauthGrant.findFirst({
			where: { id: old!.grantId },
		});
		expect(
			grant!.expiresAt.getTime() - grant!.createdAt.getTime(),
		).toBeLessThanOrEqual(30 * 86400000 + 1000);
	});

	it("commits family revocation when a rotated refresh token is replayed", async () => {
		const first = await tokens();
		const second = (await refreshNativeToken(clientId, first.refresh_token))!;
		expect(await refreshNativeToken(clientId, first.refresh_token)).toBeNull();
		expect(await nativeUserinfo(second.access_token)).toBeNull();
		expect(await refreshNativeToken(clientId, second.refresh_token)).toBeNull();
	});

	it("fails closed on concurrent refresh reuse across connections", async () => {
		const first = await tokens();
		const results = await Promise.all(
			Array.from({ length: 6 }, () =>
				refreshNativeToken(clientId, first.refresh_token),
			),
		);
		expect(results.filter(Boolean)).toHaveLength(1);
		const winner = results.find((result) => result !== null)!;
		expect(await nativeUserinfo(winner.access_token)).toBeNull();
		expect(await refreshNativeToken(clientId, winner.refresh_token)).toBeNull();
	});

	it("does not rotate or revoke another client's grant", async () => {
		const first = await tokens();
		expect(
			await refreshNativeToken("other-desktop", first.refresh_token),
		).toBeNull();
		await revokeNativeToken("other-desktop", first.refresh_token);
		expect(
			await nativeUserinfo(first.access_token, "other-desktop"),
		).toBeNull();
		expect(await nativeUserinfo(first.access_token, clientId)).not.toBeNull();
		expect(
			await refreshNativeToken(clientId, first.refresh_token),
		).not.toBeNull();
	});

	it("revoke is idempotent for either access or refresh and invalidates the entire grant", async () => {
		for (const kind of ["access_token", "refresh_token"] as const) {
			const first = await tokens();
			const second = (await refreshNativeToken(clientId, first.refresh_token))!;
			await revokeNativeToken(clientId, first[kind]);
			await revokeNativeToken(clientId, first[kind]);
			expect(await nativeUserinfo(second.access_token)).toBeNull();
			expect(
				await refreshNativeToken(clientId, second.refresh_token),
			).toBeNull();
		}
		await expect(
			revokeNativeToken(clientId, "unknown"),
		).resolves.toBeUndefined();
	});

	it("serializes revocation with refresh so no active descendant survives", async () => {
		const first = await tokens();
		const [next] = await Promise.all([
			refreshNativeToken(clientId, first.refresh_token),
			revokeNativeToken(clientId, first.access_token),
		]);
		if (next) {
			expect(await nativeUserinfo(next.access_token)).toBeNull();
		}
		expect(await refreshNativeToken(clientId, first.refresh_token)).toBeNull();
	});

	it("expires access independently and never extends the absolute grant lifetime", async () => {
		const first = await tokens();
		await db
			.update(tables.nativeOauthCredential)
			.set({ accessExpiresAt: new Date() })
			.where(
				sql`${tables.nativeOauthCredential.accessHash} = ${nativeTokenHash(first.access_token)}`,
			);
		expect(await nativeUserinfo(first.access_token)).toBeNull();
		const stored = await db.query.nativeOauthCredential.findFirst({
			where: { refreshHash: nativeTokenHash(first.refresh_token) },
		});
		await db
			.update(tables.nativeOauthGrant)
			.set({ expiresAt: new Date(Date.now() + 30000) })
			.where(sql`${tables.nativeOauthGrant.id} = ${stored!.grantId}`);
		const next = (await refreshNativeToken(clientId, first.refresh_token))!;
		expect(next.expires_in).toBeLessThanOrEqual(30);
		await db
			.update(tables.nativeOauthGrant)
			.set({ expiresAt: new Date() })
			.where(sql`${tables.nativeOauthGrant.id} = ${stored!.grantId}`);
		expect(await nativeUserinfo(next.access_token)).toBeNull();
		expect(await refreshNativeToken(clientId, next.refresh_token)).toBeNull();
	});

	it("omits optional claims and rejects missing required scope", async () => {
		const first = await tokens("openid");
		expect(await nativeUserinfo(first.access_token)).toEqual({
			sub: userId,
			aud: clientId,
			client_id: clientId,
			scope: "openid",
		});
		expect(
			await nativeUserinfo(first.access_token, clientId, ["phantom"]),
		).toBeNull();
	});

	it("disabling a client or removing granted scopes immediately denies its tokens", async () => {
		const first = await tokens();
		process.env.NATIVE_OAUTH_CLIENTS = "[]";
		expect(await nativeUserinfo(first.access_token)).toBeNull();
		expect(await refreshNativeToken(clientId, first.refresh_token)).toBeNull();
		process.env.NATIVE_OAUTH_CLIENTS = JSON.stringify(
			clients.map((client) => ({ ...client, scopes: ["openid"] })),
		);
		expect(parseNativeClients()).toHaveLength(2);
		expect(await nativeUserinfo(first.access_token)).toBeNull();
		process.env.NATIVE_OAUTH_CLIENTS = JSON.stringify(clients);
	});
});

it("never emits zero-lifetime credentials near absolute grant expiry", async () => {
	const first = await tokens();
	const stored = await db.query.nativeOauthCredential.findFirst({
		where: { refreshHash: nativeTokenHash(first.refresh_token) },
	});
	await db
		.update(tables.nativeOauthGrant)
		.set({ expiresAt: new Date(Date.now() + 500) })
		.where(sql`${tables.nativeOauthGrant.id} = ${stored!.grantId}`);
	expect(await refreshNativeToken(clientId, first.refresh_token)).toBeNull();
});

it("rechecks code expiry after waiting for a database row lock", async () => {
	const code = await makeCode();
	await db
		.update(tables.nativeOauthCode)
		.set({ expiresAt: new Date(Date.now() + 250) })
		.where(sql`${tables.nativeOauthCode.codeHash} = ${nativeTokenHash(code)}`);
	let release!: () => void;
	let locked!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const acquired = new Promise<void>((resolve) => {
		locked = resolve;
	});
	const locker = db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT id FROM ${tables.nativeOauthCode} WHERE code_hash = ${nativeTokenHash(code)} FOR UPDATE`,
		);
		locked();
		await released;
	});
	await acquired;
	const pending = exchange(code);
	await new Promise((resolve) => setTimeout(resolve, 350));
	release();
	await locker;
	expect(await pending).toBeNull();
});

it("rolls back code consumption when credential persistence fails", async () => {
	const first = await tokens();
	const code = await makeCode();
	const generate = nativePolicy.newNativeToken;
	const failure = vi
		.spyOn(nativePolicy, "newNativeToken")
		.mockImplementation((kind) =>
			kind === "access" ? first.access_token : generate(kind),
		);
	try {
		await expect(exchange(code)).rejects.toThrow();
	} finally {
		failure.mockRestore();
	}
	expect(
		await db.query.nativeOauthCode.findFirst({
			where: { codeHash: nativeTokenHash(code) },
		}),
	).toBeDefined();
	expect(await exchange(code)).not.toBeNull();
});

it("rolls back refresh consumption when replacement persistence fails", async () => {
	const first = await tokens();
	const generate = nativePolicy.newNativeToken;
	const failure = vi
		.spyOn(nativePolicy, "newNativeToken")
		.mockImplementation((kind) =>
			kind === "access" ? first.access_token : generate(kind),
		);
	try {
		await expect(
			refreshNativeToken(clientId, first.refresh_token),
		).rejects.toThrow();
	} finally {
		failure.mockRestore();
	}
	expect(await nativeUserinfo(first.access_token)).not.toBeNull();
	expect(
		await refreshNativeToken(clientId, first.refresh_token),
	).not.toBeNull();
});
