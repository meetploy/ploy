import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { pkceChallenge } from "@/services/native-oauth-policy.js";
import { prepareNativeOAuthTestDatabase } from "@/services/native-oauth.test-support.js";

import { db, sql, tables } from "@meetploy/db";

import { oauth } from "./oauth.js";

const browser = vi.hoisted(() => {
	process.env.OAUTH_CLIENT_ID = "ploy-cli";
	process.env.OAUTH_REDIRECT_URI = "http://localhost:9999/callback";
	return { getSession: vi.fn() };
});
vi.mock("../auth/config.js", () => ({ apiAuth: { api: browser } }));

const app = new OpenAPIHono().route("/oauth", oauth);
const clientId = "suneiro-desktop";
const redirectUri = "http://127.0.0.1:49152/callback";
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const state = "random-state-1234567890";
const userId = `native-http-${randomUUID()}`;
const registration = JSON.stringify([
	{
		clientId,
		redirectUris: ["http://127.0.0.1/callback"],
		scopes: ["openid", "profile", "email", "phantom"],
	},
]);
const previousClients = process.env.NATIVE_OAUTH_CLIENTS;

function authorize(overrides: Record<string, string | undefined> = {}) {
	return `/oauth/native/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, state, code_challenge: pkceChallenge(verifier)!, code_challenge_method: "S256", scope: "openid profile email phantom", ...definedForm(overrides) })}`;
}
async function post(path: string, form: Record<string, string | undefined>) {
	return await app.request(`/oauth/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(definedForm(form)),
	});
}
async function nativeTokens() {
	browser.getSession.mockResolvedValue({
		user: { id: userId },
		session: { id: userId },
	});
	const response = await app.request(authorize());
	const callback = new URL(response.headers.get("location")!);
	expect(callback.origin).toBe("http://127.0.0.1:49152");
	expect(callback.searchParams.get("state")).toBe(state);
	const code = callback.searchParams.get("code")!;
	const token = await post("native/token", {
		grant_type: "authorization_code",
		client_id: clientId,
		redirect_uri: redirectUri,
		code,
		code_verifier: verifier,
	});
	expect(token.status).toBe(200);
	expect(token.headers.get("cache-control")).toBe("no-store");
	expect(token.headers.get("set-cookie")).toBeNull();
	return (await token.json()) as {
		access_token: string;
		refresh_token: string;
		scope: string;
		expires_in: number;
	};
}
async function userinfo(token: string, native = true) {
	return await app.request(`/oauth/${native ? "native/" : ""}userinfo`, {
		headers: { Authorization: `Bearer ${token}` },
	});
}

beforeAll(async () => {
	await prepareNativeOAuthTestDatabase();
	await db.insert(tables.user).values({
		id: userId,
		email: `${userId}@example.test`,
		name: "Native HTTP test",
	});
	await db.insert(tables.session).values({
		id: userId,
		userId,
		token: userId,
		expiresAt: new Date(Date.now() + 3_600_000),
	});
});
beforeEach(() => {
	process.env.NATIVE_OAUTH_CLIENTS = registration;
	browser.getSession.mockReset().mockResolvedValue(null);
});
afterAll(async () => {
	await db.delete(tables.user).where(sql`${tables.user.id} = ${userId}`);
	if (previousClients === undefined) {
		delete process.env.NATIVE_OAUTH_CLIENTS;
	} else {
		process.env.NATIVE_OAUTH_CLIENTS = previousClients;
	}
});

describe("native OAuth HTTP contract", () => {
	it("is opt-in and never redirects invalid or unknown client requests", async () => {
		process.env.NATIVE_OAUTH_CLIENTS = "[]";
		const response = await app.request(authorize());
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid_client" });
		expect(response.headers.get("location")).toBeNull();
		expect(browser.getSession).not.toHaveBeenCalled();
	});

	it("preserves all validated PKCE/state parameters across browser sign-in", async () => {
		const response = await app.request(authorize());
		expect(response.status).toBe(302);
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");
		const login = new URL(response.headers.get("location")!);
		expect(login.pathname).toBe("/login");
		const callback = new URL(login.searchParams.get("callbackUrl")!);
		expect(callback.pathname).toBe("/oauth/native/authorize");
		expect(callback.searchParams.toString()).toBe(
			new URL(authorize(), "http://localhost").searchParams.toString(),
		);
	});

	it.each([
		{ redirect_uri: "http://evil.example/callback" },
		{ redirect_uri: "http://localhost:49152/callback" },
		{ code_challenge_method: "plain" },
		{ code_challenge: "short" },
		{ state: "" },
		{ scope: "openid admin" },
		{ response_type: "token" },
	])("rejects invalid authorization input locally: %j", async (overrides) => {
		const response = await app.request(authorize(overrides));
		expect(response.status).toBe(400);
		expect(response.headers.get("location")).toBeNull();
		expect(browser.getSession).not.toHaveBeenCalled();
	});

	it("rejects missing PKCE and duplicate query parameters", async () => {
		const url = new URL(authorize(), "http://localhost");
		url.searchParams.delete("code_challenge");
		expect((await app.request(url.pathname + url.search)).status).toBe(400);
		expect((await app.request(authorize() + "&client_id=other")).status).toBe(
			400,
		);
	});

	it("completes native login, userinfo, refresh and idempotent revoke", async () => {
		const first = await nativeTokens();
		expect(first.expires_in).toBe(600);
		const info = await userinfo(first.access_token);
		expect(info.status).toBe(200);
		expect(await info.json()).toMatchObject({
			sub: userId,
			aud: clientId,
			client_id: clientId,
			scope: first.scope,
		});
		const response = await post("native/token", {
			grant_type: "refresh_token",
			client_id: clientId,
			refresh_token: first.refresh_token,
		});
		expect(response.status).toBe(200);
		const next = (await response.json()) as {
			access_token: string;
			refresh_token: string;
		};
		expect((await userinfo(first.access_token)).status).toBe(401);
		for (let i = 0; i < 2; i++) {
			expect(
				(
					await post("native/revoke", {
						client_id: clientId,
						token: next.refresh_token,
					})
				).status,
			).toBe(200);
		}
		expect((await userinfo(next.access_token)).status).toBe(401);
		expect(
			(await post("native/revoke", { client_id: clientId, token: "unknown" }))
				.status,
		).toBe(200);
	});

	it("rejects broad Ploy session tokens in native userinfo and native tokens in legacy userinfo", async () => {
		const first = await nativeTokens();
		expect((await userinfo(first.access_token, false)).status).toBe(401);
		const broad = `legacy-${randomUUID()}`;
		await db.insert(tables.session).values({
			token: broad,
			userId,
			expiresAt: new Date(Date.now() + 60000),
		});
		expect((await userinfo(broad, false)).status).toBe(200);
		const denied = await userinfo(broad);
		expect(denied.status).toBe(401);
		expect(denied.headers.get("www-authenticate")).toContain("invalid_token");
		expect((await userinfo(first.refresh_token)).status).toBe(401);
		expect(
			(
				await post("native/token", {
					grant_type: "refresh_token",
					client_id: clientId,
					refresh_token: broad,
				})
			).status,
		).toBe(400);
		expect(
			await db.query.session.findFirst({
				where: { token: first.access_token },
			}),
		).toBeUndefined();
	});

	it("rejects malformed form grants, duplicate fields and scope escalation", async () => {
		for (const form of [
			{ grant_type: "client_credentials", client_id: clientId },
			{
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: "unknown",
				scope: "admin",
			},
			{
				grant_type: "authorization_code",
				client_id: clientId,
				code: "unknown",
				redirect_uri: redirectUri,
				code_verifier: "short",
			},
		]) {
			expect((await post("native/token", form)).status).toBe(400);
		}
		const duplicate = await app.request("/oauth/native/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: `grant_type=refresh_token&client_id=${clientId}&refresh_token=a&refresh_token=b`,
		});
		expect(duplicate.status).toBe(400);
		const json = await app.request("/oauth/native/token", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: "unknown",
			}),
		});
		expect(json.status).toBe(400);
	});

	it("rejects oversized bodies without issuing credentials", async () => {
		const response = await post("native/token", {
			grant_type: "refresh_token",
			client_id: clientId,
			refresh_token: "a".repeat(9000),
		});
		expect([400, 413]).toContain(response.status);
	});

	it("publishes additive native routes without removing legacy OpenAPI paths", () => {
		const doc = app.getOpenAPIDocument({
			openapi: "3.0.0",
			info: { title: "OAuth test", version: "1" },
		});
		for (const path of [
			"/oauth/authorize",
			"/oauth/token",
			"/oauth/userinfo",
			"/oauth/native/authorize",
			"/oauth/native/token",
			"/oauth/native/userinfo",
			"/oauth/native/revoke",
		]) {
			expect(doc.paths).toHaveProperty(path);
		}
	});

	it("legacy CLI exchanges remain compatible but code consumption must be atomic", async () => {
		const code = `legacy-code-${randomUUID()}`;
		await db.insert(tables.oauthAuthorizationCode).values({
			code,
			userId,
			clientId: "ploy-cli",
			redirectUri: "http://localhost:9999/callback",
			expiresAt: new Date(Date.now() + 60000),
		});
		const results = await Promise.all(
			Array.from({ length: 8 }, () =>
				post("token", {
					grant_type: "authorization_code",
					client_id: "ploy-cli",
					redirect_uri: "http://localhost:9999/callback",
					code,
				}),
			),
		);
		expect(results.filter((response) => response.status === 200)).toHaveLength(
			1,
		);
		const result = (await results
			.find((response) => response.status === 200)!
			.json()) as {
			access_token: string;
			token_type: string;
			expires_in: number;
		};
		expect(result.token_type).toBe("Bearer");
		expect(result.expires_in).toBe(30 * 86400);
		expect((await userinfo(result.access_token, false)).status).toBe(200);
		expect((await userinfo(result.access_token)).status).toBe(401);
	});
});

it("sends no code for a session that ended meanwhile", async () => {
	browser.getSession.mockResolvedValue({
		user: { id: userId },
		session: { id: "ended" },
	});
	const cli = `/oauth/authorize?${new URLSearchParams({
		response_type: "code",
		client_id: "ploy-cli",
		redirect_uri: "http://localhost:9999/callback",
	})}`;

	for (const path of [authorize(), cli]) {
		const response = await app.request(path);
		expect(response.status).toBe(401);
		expect(response.headers.get("location")).toBeNull();
	}
});

it("rejects duplicate valid refresh fields without consuming the credential", async () => {
	const first = await nativeTokens();
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		client_id: clientId,
		refresh_token: first.refresh_token,
	});
	body.append("refresh_token", first.refresh_token);
	const response = await app.request("/oauth/native/token", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body,
	});
	expect(response.status).toBe(400);
	expect(
		(
			await post("native/token", {
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: first.refresh_token,
			})
		).status,
	).toBe(200);
});
function definedForm(
	form: Record<string, string | undefined>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(form).filter(
			(entry): entry is [string, string] => entry[1] !== undefined,
		),
	);
}
