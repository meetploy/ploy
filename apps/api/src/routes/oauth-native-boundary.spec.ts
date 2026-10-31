import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it } from "vitest";

import { apiAuth } from "@/auth/config.js";
import { pkceChallenge } from "@/services/native-oauth-policy.js";
import {
	exchangeNativeCode,
	issueNativeCode,
	nativeUserinfo,
} from "@/services/native-oauth.js";
import { prepareNativeOAuthTestDatabase } from "@/services/native-oauth.test-support.js";

import { db, sql, tables } from "@meetploy/db";

import { routes } from "./index.js";

const userId = `native-boundary-${randomUUID()}`;
const previousClients = process.env.NATIVE_OAUTH_CLIENTS;

async function prepare() {
	await prepareNativeOAuthTestDatabase();
	process.env.NATIVE_OAUTH_CLIENTS = JSON.stringify([
		{
			clientId: "suneiro-desktop",
			redirectUris: ["http://127.0.0.1/callback"],
			scopes: ["openid", "phantom"],
		},
	]);
	await db.insert(tables.user).values({
		id: userId,
		email: `${userId}@example.test`,
		name: "Boundary test",
	});
}
async function cleanup() {
	await db.delete(tables.user).where(sql`${tables.user.id} = ${userId}`);
	if (previousClients === undefined) {
		delete process.env.NATIVE_OAUTH_CLIENTS;
	} else {
		process.env.NATIVE_OAUTH_CLIENTS = previousClients;
	}
}
async function tokensCannotCrossPlatformBoundary() {
	const verifier = "a".repeat(43);
	const clientId = "suneiro-desktop";
	const redirectUri = "http://127.0.0.1:49152/callback";
	const code = await issueNativeCode({
		userId,
		clientId,
		redirectUri,
		codeChallenge: pkceChallenge(verifier)!,
		scope: "openid phantom",
	});
	const native = (await exchangeNativeCode({
		clientId,
		redirectUri,
		code,
		codeVerifier: verifier,
	}))!;
	for (const token of [native.access_token, native.refresh_token, code]) {
		const headers = new Headers({ Authorization: `Bearer ${token}` });
		expect(await apiAuth.api.getSession({ headers })).toBeNull();
		expect((await routes.request("/user/me", { headers })).status).toBe(401);
	}
	const broad = `platform-${randomUUID()}`;
	await db
		.insert(tables.session)
		.values({ token: broad, userId, expiresAt: new Date(Date.now() + 60000) });
	expect(
		(
			await routes.request("/user/me", {
				headers: { Authorization: `Bearer ${broad}` },
			})
		).status,
	).toBe(200);
	expect(await nativeUserinfo(broad)).toBeNull();
}

beforeAll(prepare);
afterAll(cleanup);
it(
	"native credentials cannot authenticate actual Better Auth or the platform API; legacy CLI still can",
	tokensCannotCrossPlatformBoundary,
);
