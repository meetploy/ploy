import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createPloyAuthAnalyticsClient } from "@meetploy/analytics/ploy-auth";
import {
	authSchemaSql,
	createAuthRoutes,
	createMemoryRateLimiter,
	createSessionToken,
	hashToken,
	PLOY_AUTH_TABLES,
	type AuthRuntime,
} from "@meetploy/tools/auth";
import { incomingBatchSchema } from "@meetploy/tools/product-analytics-validation";

const resources: { db: DatabaseSync; close: () => Promise<unknown> }[] = [];
afterEach(async () => {
	for (const resource of resources.splice(0)) {
		await resource.close();
		resource.db.close();
	}
});
function integration() {
	const db = new DatabaseSync(":memory:");
	db.exec(authSchemaSql());
	db.prepare(
		"INSERT INTO ploy_users(id,email,email_verified) VALUES ('private-user','private@example.com',1)",
	).run();
	const session = createSessionToken(
		"private-user",
		"private@example.com",
		"project-secret",
		3600,
	);
	db.prepare(
		"INSERT INTO ploy_sessions(id,user_id,token_hash,expires_at) VALUES (?,?,?,?)",
	).run(
		session.sessionId,
		"private-user",
		hashToken(session.token),
		session.expiresAt.toISOString(),
	);
	const state = new Map<string, string>();
	const ingest = vi.fn().mockResolvedValue({ accepted: 1, duplicates: 0 });
	const rt: AuthRuntime = {
		scope: "project",
		secret: "project-secret",
		tables: PLOY_AUTH_TABLES,
		store: {
			query: <T>(sql: string, params: unknown[] = []) =>
				Promise.resolve(
					db.prepare(sql).all(...(params as SQLInputValue[])) as T[],
				),
			execute: (sql, params = []) => {
				db.prepare(sql).run(...(params as SQLInputValue[]));
				return Promise.resolve();
			},
			exec: (sql) => {
				db.exec(sql);
				return Promise.resolve();
			},
		},
		settings: {
			passwordEnabled: true,
			passkeyEnabled: false,
			magicLinkEnabled: false,
			emailCodeEnabled: false,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 3600,
			requireEmailVerification: false,
			providers: {},
		},
		authBaseUrl: "https://app.example/_ploy/auth",
		appOrigin: "https://app.example",
		isAllowedAppOrigin: (origin) => origin === "https://app.example",
		clientIp: null,
		secureCookies: true,
		rateLimiter: createMemoryRateLimiter(),
		rpName: "local fixture",
		analytics: {
			secret: "pseudonym-secret",
			generation: "config-v1",
			store: {
				get: (key) => Promise.resolve(state.get(key) ?? null),
				set: (key, value) => {
					state.set(key, value);
					return Promise.resolve();
				},
				delete: (key) => {
					state.delete(key);
					return Promise.resolve();
				},
				consume: (key, consentKey, expected) => {
					const value = state.get(key);
					state.delete(key);
					return Promise.resolve(
						state.get(consentKey) === expected ? (value ?? null) : null,
					);
				},
			},
			ingest,
		},
	};
	const app = new Hono();
	app.route("/_ploy/auth", createAuthRoutes({ resolveRuntime: () => rt }));
	const anonymous: unknown[] = [];
	const actions: string[] = [];
	const transport: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		if (url.hostname === "collector.example") {
			const batch = incomingBatchSchema.parse(JSON.parse(String(init?.body)));
			anonymous.push(batch);
			return Response.json({ accepted: batch.events.length, duplicates: 0 });
		}
		expect(init?.credentials).toBe("include");
		actions.push(url.pathname.split("/").at(-1)!);
		return await app.request(
			new Request(url, {
				...init,
				headers: {
					...Object.fromEntries(new Headers(init?.headers)),
					Origin: "https://app.example",
					Cookie: `ploy_session=${session.token}`,
					"X-Ploy-Auth-Transport": "browser",
				},
			}),
		);
	};
	const client = createPloyAuthAnalyticsClient({
		authOrigin: "https://app.example",
		endpoint: "https://collector.example/events",
		publicKey: "pa_pub_fixture",
		fetch: transport,
		flushIntervalMs: 3600000,
	});
	resources.push({ db, close: () => client.teardown() });
	return { client, db, ingest, anonymous, actions, app, session, rt };
}
describe("public SDK to verified Ploy Auth integration", () => {
	it("keeps old anonymous events separate, requires explicit identity consent, rotates on revoke", async () => {
		const s = integration();
		await s.client.setConsent(true);
		expect(s.client.track("view")).toBe(true);
		await s.client.flush();
		expect(s.anonymous).toHaveLength(1);
		expect(s.actions).toEqual([]);
		const old = incomingBatchSchema.parse(s.anonymous[0]).events[0].anonymousId;
		await s.client.identifyPloyAuth();
		expect(s.actions).toEqual(["consent"]);
		expect(s.client.track("view")).toBe(true);
		await s.client.flush();
		expect(s.actions).toEqual(["consent", "grant", "events"]);
		expect(s.ingest).toHaveBeenCalledOnce();
		const verified = incomingBatchSchema.parse(s.ingest.mock.calls[0][0]);
		expect(verified.events[0].anonymousId).not.toBe(old);
		expect(s.ingest.mock.calls[0][1]).toMatch(/^pauth_[0-9a-f]{64}$/);
		expect(JSON.stringify(s.ingest.mock.calls)).not.toContain("private-user");
		expect(JSON.stringify(s.ingest.mock.calls)).not.toContain(
			"private@example.com",
		);
		await s.client.resetPloyAuth();
		expect(s.client.track("view")).toBe(true);
		await s.client.flush();
		expect(s.actions.at(-1)).toBe("revoke");
		expect(s.anonymous).toHaveLength(2);
		expect(
			incomingBatchSchema.parse(s.anonymous[1]).events[0].anonymousId,
		).not.toBe(verified.events[0].anonymousId);
		expect(s.ingest).toHaveBeenCalledOnce();
	});
	it("blocks after server session revocation without auto-renewal or anonymous fallback", async () => {
		const s = integration();
		await s.client.setConsent(true);
		await s.client.identifyPloyAuth();
		s.db.exec("UPDATE ploy_sessions SET revoked=1");
		s.client.track("view");
		await s.client.flush();
		expect(s.actions).toEqual(["consent", "grant"]);
		expect(s.client.track("view")).toBe(false);
		expect(s.ingest).not.toHaveBeenCalled();
		expect(s.anonymous).toHaveLength(0);
	});
	it("rejects a generation changed after consent and never re-consents automatically", async () => {
		const s = integration();
		await s.client.setConsent(true);
		await s.client.identifyPloyAuth();
		s.rt.analytics!.generation = "config-v2";
		s.client.track("view");
		await s.client.flush();
		expect(s.client.track("view")).toBe(false);
		expect(s.actions.filter((action) => action === "consent")).toHaveLength(1);
		expect(s.ingest).not.toHaveBeenCalled();
	});
});
