import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { AUTH_SIGN_IN_RECORD_RETENTION_DAYS } from "@meetploy/shared";

import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import {
	cleanupSignInRecords,
	listSignInRecordsForAdmin,
	SIGN_IN_RECORD_LIMITS,
	SIGN_IN_RECORDS_TABLE,
	signInRecordsKeptFrom,
} from "./sign-in-records.js";

import type { AuthRuntime, AuthSettings, AuthStore } from "./types.js";

const EMAIL = "ada@example.com";
const PASSWORD = "password123";
const ADDRESS = "203.0.113.4";
const CHROME =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const DAY_MS = 24 * 60 * 60 * 1000;
const BEGINNING = new Date(0);

function sqliteStore(): AuthStore & { db: DatabaseSync } {
	const db = new DatabaseSync(":memory:");
	return {
		db,
		query: <T>(sql: string, params: unknown[] = []) =>
			Promise.resolve(
				db.prepare(sql).all(...(params as SQLInputValue[])) as T[],
			),
		execute: (sql: string, params: unknown[] = []) => {
			db.prepare(sql).run(...(params as SQLInputValue[]));
			return Promise.resolve();
		},
		exec: (sql: string) => {
			db.exec(sql);
			return Promise.resolve();
		},
	};
}

let scopeCounter = 0;

function setup(
	settings: Partial<AuthSettings> = {},
	overrides: Partial<AuthRuntime> = {},
	store = sqliteStore(),
) {
	const warnings: unknown[] = [];
	const memory = createMemoryRateLimiter();
	const id = String(++scopeCounter);
	const rt: AuthRuntime = {
		scope: `records-${id}`,
		store: { ...store },
		tables: PLOY_AUTH_TABLES,
		secret: `secret-${id}`,
		settings: {
			passwordEnabled: true,
			passkeyEnabled: true,
			magicLinkEnabled: true,
			emailCodeEnabled: true,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 3600,
			requireEmailVerification: false,
			providers: {},
			signInRecords: true,
			...settings,
		},
		authBaseUrl: "https://app.example.com/_ploy/auth",
		appOrigin: "https://app.example.com",
		isAllowedAppOrigin: (origin) => origin === "https://app.example.com",
		clientIp: ADDRESS,
		userAgent: CHROME,
		secureCookies: true,
		// Only the record budgets are under test, not the sign-in limits.
		rateLimiter: {
			hit: (key, limit, windowSeconds) =>
				key.includes(":signInRecord:")
					? memory.hit(key, limit, windowSeconds)
					: Promise.resolve({ allowed: true, retryAfter: 0 }),
		},
		rpName: "Test App",
		onWarning: (message, details) => {
			warnings.push([message, details]);
		},
		...overrides,
	};
	const app = createAuthRoutes({ resolveRuntime: () => rt });
	const post = async (path: string, body: unknown) =>
		await app.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	const records = async () =>
		(
			await listSignInRecordsForAdmin(rt, {
				keptFrom: BEGINNING,
				limit: 1000,
				offset: 0,
			})
		).records;
	return {
		rt,
		store,
		warnings,
		post,
		records,
		signup: () => post("/signup", { email: EMAIL, password: PASSWORD }),
		signin: (password = PASSWORD, transport?: "token") =>
			post("/signin", { email: EMAIL, password, transport }),
		recorded: (count: number) =>
			vi.waitFor(
				async () => {
					const all = await records();
					expect(all).toHaveLength(count);
					return all;
				},
				{ timeout: 10_000 },
			),
	};
}

/** Lets background writes finish before asserting that nothing was written. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe("sign-in records", () => {
	it("leaves the auth database alone while off", async () => {
		const { signup, signin, store } = setup({ signInRecords: undefined });
		await signup();
		expect((await signin()).status).toBe(200);
		await settle();
		expect(
			store.db
				.prepare("SELECT name FROM sqlite_master WHERE name = ?")
				.all(SIGN_IN_RECORDS_TABLE),
		).toEqual([]);
	});

	it("records browser and native sign-ins, failures and refusals", async () => {
		const { signup, signin, post, rt, recorded } = setup();
		await signup();
		await recorded(1);
		await signin(PASSWORD, "token");
		await recorded(2);
		await signin("wrong-password");
		await recorded(3);
		rt.hooks = {
			before: () => Promise.resolve({ allow: false, message: null }),
			after: () => Promise.resolve(),
		};
		await signin();
		await recorded(4);
		await post("/signin", { email: "nobody@example.com", password: PASSWORD });
		await settle();
		const all = await recorded(4);
		expect(all.map(({ result }) => result).sort()).toEqual([
			"failed",
			"refused",
			"success",
			"success",
		]);
		for (const record of all) {
			expect(record).toMatchObject({
				email: EMAIL,
				address: ADDRESS,
				browser: "Chrome on macOS",
				method: "password",
				provider: null,
			});
		}
	});

	it("records a password sign-in refused for an unverified email", async () => {
		const { signup, signin, recorded } = setup(
			{ requireEmailVerification: true },
			{ email: { send: () => Promise.resolve() } },
		);
		await signup();
		expect((await signin()).status).toBe(403);
		expect(await recorded(1)).toMatchObject([{ result: "refused" }]);
	});

	it("keeps address and browser unreadable to whoever queries the database", async () => {
		const { signup, recorded, store, rt } = setup();
		await signup();
		const [record] = await recorded(1);
		const raw = JSON.stringify(
			store.db.prepare(`SELECT * FROM ${SIGN_IN_RECORDS_TABLE}`).all(),
		);
		expect(raw).not.toContain(ADDRESS);
		expect(raw).not.toContain("Chrome");
		const other = await listSignInRecordsForAdmin(
			{ ...rt, secret: "other-project" },
			{ keptFrom: BEGINNING, limit: 10, offset: 0 },
		);
		expect(other.records).toEqual([
			{ ...record, address: null, browser: null },
		]);
	});

	it("leaves out address and browser for a project without request logs", async () => {
		const { signup, signin, recorded } = setup({}, { anonymous: true });
		await signup();
		await recorded(1);
		await signin("wrong-password");
		const all = await recorded(2);
		expect(all.map(({ result }) => result).sort()).toEqual([
			"failed",
			"success",
		]);
		for (const record of all) {
			expect(record).toMatchObject({ address: null, browser: null });
		}
	});

	it("shows a project only its own records in a shared database", async () => {
		const first = setup();
		const second = setup({}, {}, first.store);
		await first.signup();
		await first.recorded(1);
		expect(await second.records()).toEqual([]);
		await cleanupSignInRecords(second.store, second.rt.scope, null);
		await first.recorded(1);
	});

	it("bounds the records per user, failures apart from successes", async () => {
		const { signup, signin, recorded } = setup();
		await signup();
		const { failed } = SIGN_IN_RECORD_LIMITS.user;
		for (let i = 0; i < failed + 5; i++) {
			await signin("wrong-password");
		}
		await signin();
		await settle();
		const all = await recorded(failed + 2);
		expect(all.filter(({ result }) => result === "failed")).toHaveLength(
			failed,
		);
	}, 60_000);

	it.each([
		["the project's budget is used up", { allowed: false, retryAfter: 60 }],
		[
			"the counters are unavailable",
			{ allowed: true, retryAfter: 0, unavailable: true },
		],
	])("signs in without a record when %s", async (_name, answer) => {
		const { signup, records } = setup(
			{},
			{
				rateLimiter: {
					hit: (key) =>
						Promise.resolve(
							key.includes(":signInRecord:") && key.endsWith(":project")
								? answer
								: { allowed: true, retryAfter: 0 },
						),
				},
			},
		);
		expect((await signup()).status).toBe(200);
		await settle();
		expect(await records()).toEqual([]);
	});

	it("signs in while a write hangs, and despite one that fails", async () => {
		const { signup, signin, store, rt, recorded, warnings } = setup();
		await signup();
		await recorded(1);
		const isRecord = (sql: string) => sql.includes(SIGN_IN_RECORDS_TABLE);
		let release: () => void = () => undefined;
		const hang = new Promise<void>((resolve) => {
			release = resolve;
		});
		rt.store.execute = async (sql, params) => {
			if (isRecord(sql)) {
				await hang;
			}
			await store.execute(sql, params);
		};
		expect((await signin()).status).toBe(200);
		await recorded(1);
		release();
		await recorded(2);
		rt.store.execute = (sql, params) =>
			isRecord(sql)
				? Promise.reject(new Error("disk full"))
				: store.execute(sql, params);
		expect((await signin()).status).toBe(200);
		await vi.waitFor(() => {
			expect(warnings).toEqual([
				["Sign-in record not stored", { error: "disk full" }],
			]);
		});
	});

	it("records two first sign-ins at once", async () => {
		const { signup, signin, rt, recorded } = setup({ signInRecords: false });
		await signup();
		rt.settings.signInRecords = true;
		const answers = await Promise.all([signin(), signin()]);
		expect(answers.map(({ status }) => status)).toEqual([200, 200]);
		await recorded(2);
	});

	it("records a wrong and a right email code", async () => {
		const mails: string[] = [];
		const { signup, post, recorded, records } = setup(
			{},
			{
				email: {
					send: (message) => {
						mails.push(message.text);
						return Promise.resolve();
					},
				},
			},
		);
		await signup();
		await recorded(1);
		mails.length = 0;
		expect((await post("/email-code", { email: EMAIL })).status).toBe(200);
		const code = await vi.waitFor(() => {
			const found = /Your code: (\d{6})/.exec(mails.join())?.[1];
			expect(found).toBeDefined();
			return found!;
		});
		const wrong = code === "000000" ? "000001" : "000000";
		await post("/email-code/verify", { email: EMAIL, code: wrong });
		await recorded(2);
		expect(
			(await post("/email-code/verify", { email: EMAIL, code })).status,
		).toBe(200);
		await recorded(3);
		const codes = (await records()).filter(
			({ method }) => method === "email_code",
		);
		expect(codes.map(({ result }) => result).sort()).toEqual([
			"failed",
			"success",
		]);
	});

	it("limits what a hung database piles up, for its own project only", async () => {
		const hung = setup();
		const other = setup();
		await Promise.all([hung.signup(), other.signup()]);
		await Promise.all([hung.recorded(1), other.recorded(1)]);
		let waiting = 0;
		let release: () => void = () => undefined;
		const hang = new Promise<void>((resolve) => {
			release = resolve;
		});
		hung.rt.store.execute = async (sql, params) => {
			if (sql.includes(SIGN_IN_RECORDS_TABLE)) {
				waiting += 1;
				await hang;
			}
			await hung.store.execute(sql, params);
		};
		for (let i = 0; i < 12; i++) {
			expect((await hung.signin()).status).toBe(200);
		}
		await settle();
		expect(waiting).toBe(10);
		await other.signin();
		await other.recorded(2);
		release();
		await hung.recorded(11);
		await hung.signin();
		await hung.recorded(12);
	}, 60_000);

	it("deletes a user's records with the user", async () => {
		const { signup, recorded, post, store } = setup();
		await signup();
		const [record] = await recorded(1);
		store.db.exec("PRAGMA foreign_keys = OFF");
		const deleted = await post("/users/delete", { userId: record.userId });
		expect(deleted.status).toBe(200);
		expect(
			store.db.prepare(`SELECT id FROM ${SIGN_IN_RECORDS_TABLE}`).all(),
		).toEqual([]);
	});

	it("deletes expired records without a new sign-in, and all when off", async () => {
		const { signup, recorded, records, store, rt } = setup();
		await signup();
		const [record] = await recorded(1);
		const now = new Date();
		const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
		const insert = store.db.prepare(
			`INSERT INTO ${SIGN_IN_RECORDS_TABLE} (id, project_id, user_id, method, result, created_at) VALUES (?, ?, ?, 'password', 'success', ?)`,
		);
		for (let i = 0; i < 1500; i++) {
			insert.run(
				`old-${String(i)}`,
				rt.scope,
				record.userId,
				ago(AUTH_SIGN_IN_RECORD_RETENTION_DAYS + 1).toISOString(),
			);
		}
		insert.run("recent", rt.scope, record.userId, ago(89).toISOString());
		const keptFrom = signInRecordsKeptFrom(BEGINNING, now);
		expect(await cleanupSignInRecords(store, rt.scope, keptFrom)).toBe(
			"deleted",
		);
		expect(await cleanupSignInRecords(store, rt.scope, keptFrom)).toBe("empty");
		expect((await records()).map(({ id }) => id)).toEqual([
			record.id,
			"recent",
		]);
		// Turned on again after a break: nothing from before counts as kept.
		expect(signInRecordsKeptFrom(ago(2), now)).toEqual(ago(2));
		expect(await cleanupSignInRecords(store, rt.scope, null)).toBe("deleted");
		expect(await records()).toEqual([]);
	});

	it("cleans up a database that never held a record", async () => {
		expect(await cleanupSignInRecords(sqliteStore(), "p", null)).toBe("empty");
	});
});
