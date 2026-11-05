import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { authSchemaSql, PLOY_AUTH_TABLES } from "./schema.js";
import { createSessionToken, hashToken } from "./tokens.js";

import type { AuthRuntime } from "./types.js";

const eventTimestamp = new Date().toISOString();

const databases: DatabaseSync[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const db of databases.splice(0)) {
		db.close();
	}
});
function setup(scope = "project-a", state = new Map<string, string>()) {
	const db = new DatabaseSync(":memory:");
	databases.push(db);
	db.exec(authSchemaSql());
	db.prepare(
		"INSERT INTO ploy_users (id,email,email_verified) VALUES (?,?,1)",
	).run("user-a", "private@example.com");
	const session = createSessionToken(
		"user-a",
		"private@example.com",
		`secret-${scope}`,
		3600,
	);
	db.prepare(
		"INSERT INTO ploy_sessions (id,user_id,token_hash,expires_at) VALUES (?,?,?,?)",
	).run(
		session.sessionId,
		"user-a",
		hashToken(session.token),
		session.expiresAt.toISOString(),
	);
	const ingest = vi.fn().mockResolvedValue({ accepted: 1, duplicates: 0 });
	const runtime: AuthRuntime = {
		scope,
		secret: `secret-${scope}`,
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
		authBaseUrl: "https://app.example.com/_ploy/auth",
		appOrigin: "https://app.example.com",
		isAllowedAppOrigin: (o) => o === "https://app.example.com",
		clientIp: null,
		secureCookies: true,
		rateLimiter: createMemoryRateLimiter(),
		rpName: "app",
		analytics: {
			secret: "pseudonym-secret",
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
	const app = createAuthRoutes({ resolveRuntime: () => runtime });
	const post = (path: string, body: unknown, headers: object = {}) =>
		app.request(`/analytics/${path}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "https://app.example.com",
				"X-Ploy-Auth-Transport": "browser",
				Cookie: `ploy_session=${session.token}`,
				...headers,
			},
			body: JSON.stringify(body),
		});
	return { db, post, runtime, ingest, session, state };
}
const batch = (anonymousId = "fresh-anonymous") => ({
	version: 1,
	consent: true,
	events: [
		{
			id: "550e8400-e29b-41d4-a716-446655440000",
			name: "view",
			version: 1,
			timestamp: eventTimestamp,
			anonymousId,
			properties: {},
		},
	],
});
async function consent(s: ReturnType<typeof setup>) {
	const r = await s.post("consent", {
		consent: true,
		anonymousId: "fresh-anonymous",
	});
	expect(r.status).toBe(200);
	return (await r.json()) as { consentToken: string; expiresAt: string };
}
async function grant(s: ReturnType<typeof setup>, consentToken: string) {
	const r = await s.post("grant", { consentToken });
	expect(r.status).toBe(200);
	return (await r.json()) as { grant: string; expiresAt: string };
}
describe("verified analytics identity", () => {
	it("requires separate explicit consent and emits no PII or historical anonymous alias", async () => {
		const s = setup();
		const c = await consent(s);
		const g = await grant(s, c.consentToken);
		expect(g.grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const r = await s.post("events", { grant: g.grant, batch: batch() });
		expect(r.status).toBe(200);
		expect(s.ingest).toHaveBeenCalledOnce();
		const args = s.ingest.mock.calls[0];
		expect(args[0]).toMatchObject(batch());
		expect(args[1]).toMatch(/^pauth_[0-9a-f]{64}$/);
		expect(JSON.stringify(args)).not.toContain("user-a");
		expect(JSON.stringify(args)).not.toContain("private@example.com");
		expect(
			(await s.post("events", { grant: g.grant, batch: batch() })).status,
		).toBe(403);
	});
	it("rejects identity claims, groups and organization membership rather than pretending verification", async () => {
		const s = setup();
		for (const field of [
			"userId",
			"actorId",
			"groupId",
			"organizationId",
			"groups",
		]) {
			expect(
				(
					await s.post("consent", {
						consent: true,
						anonymousId: "fresh-anonymous",
						[field]: "fake",
					})
				).status,
			).toBe(400);
		}
		expect(
			(
				await s.post("consent", {
					consent: false,
					anonymousId: "fresh-anonymous",
				})
			).status,
		).toBe(400);
		expect((await s.post("grant", { consentToken: "fake" })).status).toBe(400);
	});
	it("rejects forged transport, cross-origin and bearer-only consent", async () => {
		const s = setup();
		const body = { consent: true, anonymousId: "fresh-anonymous" };
		for (const headers of [
			{ "X-Ploy-Auth-Transport": "worker" },
			{ "X-Ploy-Auth-Transport": "" },
			{ Origin: "https://evil.example" },
			{ Cookie: "", Authorization: `Bearer ${s.session.token}` },
		]) {
			expect((await s.post("consent", body, headers)).status).toBe(403);
		}
	});
	it("rejects unverified users, revoked sessions and expired stored sessions", async () => {
		const s = setup();
		s.db.exec("UPDATE ploy_users SET email_verified=0");
		expect(
			(
				await s.post("consent", {
					consent: true,
					anonymousId: "fresh-anonymous",
				})
			).status,
		).toBe(403);
		s.db.exec("UPDATE ploy_users SET email_verified=1");
		const c = await consent(s);
		const g = await grant(s, c.consentToken);
		s.db.exec("UPDATE ploy_sessions SET revoked=1");
		expect(
			(await s.post("events", { grant: g.grant, batch: batch() })).status,
		).toBe(403);
		s.db.exec(
			"UPDATE ploy_sessions SET revoked=0, expires_at='2000-01-01T00:00:00.000Z'",
		);
		expect(
			(await s.post("grant", { consentToken: c.consentToken })).status,
		).toBe(403);
		expect(s.ingest).not.toHaveBeenCalled();
	});
	it("binds grants to project, session, audience and exact anonymous identifier", async () => {
		const s = setup();
		const c = await consent(s);
		const g = await grant(s, c.consentToken);
		const other = setup("project-b", s.state);
		expect(
			(await other.post("events", { grant: g.grant, batch: batch() })).status,
		).toBe(403);
		expect(
			(await s.post("events", { grant: c.consentToken, batch: batch() }))
				.status,
		).toBe(403);
		expect(
			(
				await s.post("events", {
					grant: g.grant,
					batch: batch("old-anonymous"),
				})
			).status,
		).toBe(403);
		expect(s.ingest).not.toHaveBeenCalled();
	});
	it("revokes all outstanding grants and prevents automatic re-consent from stale tabs", async () => {
		const s = setup();
		const c = await consent(s);
		const a = await grant(s, c.consentToken);
		const b = await grant(s, c.consentToken);
		expect((await s.post("revoke", { consent: false })).status).toBe(200);
		for (const g of [a, b]) {
			expect(
				(await s.post("events", { grant: g.grant, batch: batch() })).status,
			).toBe(403);
		}
		expect(
			(await s.post("grant", { consentToken: c.consentToken })).status,
		).toBe(403);
		expect(s.ingest).not.toHaveBeenCalled();
	});
	it("expires grants at the exact 60 second boundary even if storage retains stale state", async () => {
		vi.useFakeTimers();
		const s = setup();
		const c = await consent(s);
		const g = await grant(s, c.consentToken);
		vi.setSystemTime(Date.now() + 60000);
		expect(
			(await s.post("events", { grant: g.grant, batch: batch() })).status,
		).toBe(403);
		expect(s.ingest).not.toHaveBeenCalled();
	});
	it("fails closed when identity opt-in is disabled or state storage is unavailable", async () => {
		const s = setup();
		s.runtime.analytics = undefined;
		expect(
			(
				await s.post("consent", {
					consent: true,
					anonymousId: "fresh-anonymous",
				})
			).status,
		).toBe(404);
		const enabled = setup();
		enabled.runtime.analytics!.store.get = () =>
			Promise.reject(new Error("offline"));
		expect(
			(await enabled.post("grant", { consentToken: "a".repeat(43) })).status,
		).toBe(503);
	});
});
describe("analytics identity lifecycle boundaries", () => {
	it("never retains raw identity, session, consent or anonymous identifiers in grant state", async () => {
		const s = setup();
		const anonymousId = "private-anonymous@example.com";
		const response = await s.post("consent", { consent: true, anonymousId });
		const data = (await response.json()) as { consentToken: string };
		await grant(s, data.consentToken);
		const serialized = JSON.stringify([...s.state]);
		for (const raw of [
			anonymousId,
			"private@example.com",
			"user-a",
			s.session.token,
			data.consentToken,
		]) {
			expect(serialized).not.toContain(raw);
		}
	});
	it("rejects a valid different session for the same account", async () => {
		const s = setup();
		const c = await consent(s);
		const g = await grant(s, c.consentToken);
		const other = createSessionToken(
			"user-a",
			"private@example.com",
			s.runtime.secret,
			3600,
		);
		s.db
			.prepare(
				"INSERT INTO ploy_sessions(id,user_id,token_hash,expires_at) VALUES (?,?,?,?)",
			)
			.run(
				other.sessionId,
				"user-a",
				hashToken(other.token),
				other.expiresAt.toISOString(),
			);
		expect(
			(
				await s.post(
					"events",
					{ grant: g.grant, batch: batch() },
					{ Cookie: `ploy_session=${other.token}` },
				)
			).status,
		).toBe(403);
		expect(
			(
				await s.post(
					"consent",
					{ consent: true, anonymousId: "fresh-anonymous" },
					{ Cookie: `ploy_session=${s.session.token.slice(0, -1)}!` },
				)
			).status,
		).toBe(403);
		expect(s.ingest).not.toHaveBeenCalled();
	});
	it("consumes a single grant at most once under concurrent replay", async () => {
		const s = setup();
		const c = await consent(s);
		const g = await grant(s, c.consentToken);
		const responses = await Promise.all([
			s.post("events", { grant: g.grant, batch: batch() }),
			s.post("events", { grant: g.grant, batch: batch() }),
		]);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 403]);
		expect(s.ingest).toHaveBeenCalledOnce();
	});
	it("replaces earlier consent without reviving it after config changes", async () => {
		const s = setup();
		const c = await consent(s);
		const g = await grant(s, c.consentToken);
		await consent(s);
		expect(
			(await s.post("grant", { consentToken: c.consentToken })).status,
		).toBe(403);
		expect(
			(await s.post("events", { grant: g.grant, batch: batch() })).status,
		).toBe(403);
		s.runtime.analytics!.generation = "new-config";
		expect(
			(await s.post("grant", { consentToken: c.consentToken })).status,
		).toBe(403);
	});
	it("expires consent at 15 minutes even when a storage adapter retains stale records", async () => {
		vi.useFakeTimers();
		const s = setup();
		const c = await consent(s);
		vi.setSystemTime(Date.now() + 900000);
		expect(
			(await s.post("grant", { consentToken: c.consentToken })).status,
		).toBe(403);
	});
	it("allows withdrawing consent after email verification is removed", async () => {
		const s = setup();
		const c = await consent(s);
		await grant(s, c.consentToken);
		s.db.exec("UPDATE ploy_users SET email_verified=0");
		expect((await s.post("revoke", { consent: false })).status).toBe(200);
		expect([...s.state.keys()].some((key) => key.includes(":consent:"))).toBe(
			false,
		);
	});
	it("bounds all identity requests and rejects compressed transport", async () => {
		const s = setup();
		expect(
			(
				await s.post("consent", {
					consent: true,
					anonymousId: "a".repeat(17000),
				})
			).status,
		).toBe(413);
		expect(
			(
				await s.post(
					"consent",
					{ consent: true, anonymousId: "fresh-anonymous" },
					{ "Content-Encoding": "gzip" },
				)
			).status,
		).toBe(415);
	});
});
describe("analytics admission linearization", () => {
	it("checks revocation atomically at consume rather than trusting an earlier consent read", async () => {
		const s = setup();
		const c = await consent(s);
		const g = await grant(s, c.consentToken);
		const store = s.runtime.analytics!.store;
		const consume = store.consume;
		store.consume = async (key, consentKey, expected) => {
			await store.delete(consentKey);
			return await consume(key, consentKey, expected);
		};
		expect(
			(await s.post("events", { grant: g.grant, batch: batch() })).status,
		).toBe(403);
		expect(s.ingest).not.toHaveBeenCalled();
	});
	it("does not claim revocation can recall a transaction already admitted", async () => {
		const s = setup();
		const c = await consent(s);
		const g = await grant(s, c.consentToken);
		let release: () => void = () => {};
		let admitted: () => void = () => {};
		const admittedPromise = new Promise<void>((resolve) => {
			admitted = resolve;
		});
		const finished = new Promise<void>((resolve) => {
			release = resolve;
		});
		s.ingest.mockImplementationOnce(async () => {
			admitted();
			await finished;
			return { accepted: 1, duplicates: 0 };
		});
		const response = s.post("events", { grant: g.grant, batch: batch() });
		await admittedPromise;
		expect((await s.post("revoke", { consent: false })).status).toBe(200);
		release();
		expect((await response).status).toBe(200);
		expect(
			(await s.post("grant", { consentToken: c.consentToken })).status,
		).toBe(403);
	});
});
it("rejects a grant that expires while its admission state operation is in flight", async () => {
	vi.useFakeTimers();
	const s = setup();
	const c = await consent(s);
	const g = await grant(s, c.consentToken);
	const store = s.runtime.analytics!.store;
	const consume = store.consume;
	store.consume = async (key, consentKey, expected) => {
		vi.setSystemTime(Date.now() + 60000);
		return await consume(key, consentKey, expected);
	};
	expect(
		(await s.post("events", { grant: g.grant, batch: batch() })).status,
	).toBe(403);
	expect(s.ingest).not.toHaveBeenCalled();
});
it("rejects analytics identity for a shared session whose domain lost trust", async () => {
	const s = setup();
	const shared = createSessionToken(
		"user-a",
		"private@example.com",
		s.runtime.secret,
		3600,
		"example.com",
	);
	s.db
		.prepare(
			"INSERT INTO ploy_sessions (id,user_id,token_hash,expires_at) VALUES (?,?,?,?)",
		)
		.run(
			shared.sessionId,
			"user-a",
			hashToken(shared.token),
			shared.expiresAt.toISOString(),
		);
	s.runtime.validatedCookieDomain = "example.com";
	const headers = { Cookie: `ploy_session=${shared.token}` };
	const body = { consent: true, anonymousId: "fresh-anonymous" };
	expect((await s.post("consent", body, headers)).status).toBe(200);
	s.runtime.validatedCookieDomain = null;
	expect((await s.post("consent", body, headers)).status).toBe(403);
});
