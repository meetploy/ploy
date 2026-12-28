import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { OpenAPIHono } from "@hono/zod-openapi";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	db,
	EmailAccessStatus,
	EmailDomainKind,
	EmailDomainStatus,
	eq,
	OrganizationRole,
	RequestLogs,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	authSchemaSql,
	createMemoryRateLimiter,
	PLOY_AUTH_TABLES,
	recordSignIn,
	type AuthRuntime,
} from "@meetploy/tools/auth";

import { organizationAuthUsers } from "./organization-auth-users.js";

import type { ServerTypes } from "@/vars.js";

const { sqlite, sendEmail, sendAuthAfterHook, consumeRateLimit } = vi.hoisted(
	() => ({
		sqlite: { db: null as DatabaseSync | null },
		sendEmail: vi.fn(() => Promise.resolve({ id: "email_1" })),
		sendAuthAfterHook: vi.fn(() => Promise.resolve()),
		consumeRateLimit: vi.fn((_key: string) =>
			Promise.resolve({ allowed: true, retryAfter: 0 }),
		),
	}),
);

vi.mock("@/lib/db-service-client.js", () => ({
	postToDbService: (payload: {
		method: "prepare" | "exec";
		query: string;
		params?: unknown[];
	}) => {
		const database = sqlite.db!;
		if (payload.method === "exec") {
			database.exec(payload.query);
			return Promise.resolve(Response.json({ success: true, results: [] }));
		}
		const statement = database.prepare(payload.query);
		const params = (payload.params ?? []) as SQLInputValue[];
		const results = statement.columns().length
			? statement.all(...params)
			: (statement.run(...params), []);
		return Promise.resolve(Response.json({ success: true, results }));
	},
}));

vi.mock("@meetploy/email", async (importOriginal) => ({
	...(await importOriginal<object>()),
	sendEmail,
}));

vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<object>()),
	sendAuthAfterHook,
}));

vi.mock("@meetploy/cache", async (importOriginal) => ({
	...(await importOriginal<object>()),
	consumeRateLimit,
}));

const testApp = new OpenAPIHono<ServerTypes>();
testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	c.set("user", {
		id: userId,
		name: "Auth users test user",
		email: `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/orgs", organizationAuthUsers);

describe("organization auth users", () => {
	const key = crypto.randomUUID();
	let ownerId: string;
	let developerId: string;
	let organizationId: string;
	let authBindingId: string;

	const request = (userId: string, path: string, method = "GET") =>
		testApp.request(
			`/orgs/${organizationId}/auth-bindings/${authBindingId}${path}`,
			{ method, headers: { "x-test-user-id": userId } },
		);

	function seedUser(id: string, email: string, verified = 0) {
		sqlite
			.db!.prepare(
				"INSERT INTO ploy_users (id, email, email_verified, password_hash, created_at) VALUES (?, ?, ?, 'hash', ?)",
			)
			.run(id, email, verified, `2026-0${id.length}-01 00:00:00`);
	}

	beforeAll(async () => {
		const [owner, developer] = await db
			.insert(tables.user)
			.values([
				{ email: `users-owner-${key}@example.com` },
				{ email: `users-dev-${key}@example.com` },
			])
			.returning();
		ownerId = owner.id;
		developerId = developer.id;
		const [org] = await db
			.insert(tables.organization)
			.values({ name: `Auth users ${key}` })
			.returning();
		organizationId = org.id;
		await db.insert(tables.userOrganization).values([
			{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
			{ userId: developerId, organizationId, role: OrganizationRole.DEVELOPER },
		]);
		await db.insert(tables.emailAccess).values({
			organizationId,
			status: EmailAccessStatus.APPROVED,
			useCase: "Auth emails",
		});
		await db.insert(tables.emailDomain).values({
			organizationId,
			domain: `users-${key}.ploy.email`,
			kind: EmailDomainKind.PLATFORM,
			status: EmailDomainStatus.VERIFIED,
		});
		const [project] = await db
			.insert(tables.project)
			.values({
				name: "Shop",
				organizationId,
				deploymentUrl: `users-${key}`,
			})
			.returning();
		const [database] = await db
			.insert(tables.database)
			.values({ name: `users_${key}`, organizationId, region: "us-central1" })
			.returning();
		const [binding] = await db
			.insert(tables.projectAuthBinding)
			.values({
				projectId: project.id,
				databaseId: database.id,
				bindingName: "AUTH_DB",
				jwtSecret: "secret",
			})
			.returning();
		authBindingId = binding.id;
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		for (const userId of [ownerId, developerId]) {
			await db.delete(tables.user).where(eq(tables.user.id, userId));
		}
	});

	beforeEach(() => {
		sqlite.db = new DatabaseSync(":memory:");
		sqlite.db.exec(authSchemaSql());
		sendEmail.mockClear();
		sendAuthAfterHook.mockClear();
		seedUser("u1", "old@example.com");
		seedUser("u22", "new@example.com");
		seedUser("u333", "done@example.com", 1);
	});

	test("lists users newest first to organization members", async () => {
		const response = await request(developerId, "/users?limit=2");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			users: [
				expect.objectContaining({
					email: "done@example.com",
					emailVerified: true,
				}),
				expect.objectContaining({
					email: "new@example.com",
					emailVerified: false,
					signInMethods: ["password"],
				}),
			],
			hasMore: true,
			emailUnavailableReason: null,
		});
		const search = await request(ownerId, "/users?search=OLD");
		expect(
			((await search.json()) as { users: { email: string }[] }).users,
		).toEqual([expect.objectContaining({ email: "old@example.com" })]);
	});

	test("shows sign-in records to owners and admins only", async () => {
		expect((await request(developerId, "/sign-in-records")).status).toBe(403);
		const off = await request(ownerId, "/sign-in-records");
		expect(await off.json()).toEqual({
			enabled: false,
			records: [],
			hasMore: false,
		});

		const binding = await db.query.projectAuthBinding.findFirst({
			where: { id: authBindingId },
		});
		const setSince = (signInRecordsSince: Date | null) =>
			db
				.update(tables.projectAuthBinding)
				.set({ signInRecordsSince })
				.where(eq(tables.projectAuthBinding.id, authBindingId));
		await setSince(new Date(0));
		const log = vi.spyOn(logger, "info");
		try {
			recordSignIn(
				{
					scope: binding!.projectId,
					secret: "secret",
					clientIp: "203.0.113.4",
					userAgent: "MyApp/1.0",
					tables: PLOY_AUTH_TABLES,
					settings: { signInRecords: true },
					rateLimiter: createMemoryRateLimiter(),
					store: {
						query: (sql: string, params: SQLInputValue[] = []) =>
							Promise.resolve(sqlite.db!.prepare(sql).all(...params)),
						execute: (sql: string, params: SQLInputValue[] = []) => {
							sqlite.db!.prepare(sql).run(...params);
							return Promise.resolve();
						},
						exec: (sql: string) => {
							sqlite.db!.exec(sql);
							return Promise.resolve();
						},
					},
				} as unknown as AuthRuntime,
				{
					userId: "u1",
					method: "password",
					provider: null,
					result: "failed",
				},
			);
			await vi.waitFor(async () => {
				const response = await request(ownerId, "/sign-in-records?userId=u1");
				expect(await response.json()).toEqual({
					enabled: true,
					hasMore: false,
					records: [
						{
							id: expect.any(String),
							userId: "u1",
							email: "old@example.com",
							createdAt: expect.any(String),
							address: "203.0.113.4",
							browser: "MyApp/1.0",
							method: "password",
							provider: null,
							result: "failed",
						},
					],
				});
			});
			expect((await request(developerId, "/sign-in-records")).status).toBe(403);
			const other = await request(ownerId, "/sign-in-records?userId=u22");
			expect(await other.json()).toMatchObject({ records: [] });
			expect(JSON.stringify(log.mock.calls)).not.toContain("203.0.113.4");
		} finally {
			log.mockRestore();
			await setSince(null);
		}
	});

	test("only owners and admins resend verification emails", async () => {
		expect(
			(await request(developerId, "/users/u22/verification-email", "POST"))
				.status,
		).toBe(403);
		expect(sendEmail).not.toHaveBeenCalled();
	});

	test("resends the verification email and exempts the user", async () => {
		const response = await request(
			ownerId,
			"/users/u22/verification-email",
			"POST",
		);
		expect(response.status).toBe(200);
		expect(sendEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId,
				to: "new@example.com",
				from: `Shop <noreply@users-${key}.ploy.email>`,
				subject: "Verify your email for Shop",
				text: expect.stringContaining(
					`/_ploy/auth/email/verify?token=`,
				) as unknown,
			}),
		);
		expect(
			sqlite
				.db!.prepare("SELECT screening_exempt FROM ploy_users WHERE id = 'u22'")
				.get(),
		).toEqual({ screening_exempt: 1 });

		expect(
			(await request(ownerId, "/users/u333/verification-email", "POST")).status,
		).toBe(400);
		expect(
			(await request(ownerId, "/users/nope/verification-email", "POST")).status,
		).toBe(404);
	});

	test("counts limits under a hash while request logs are off", async () => {
		const resend = async (requestLogs: RequestLogs) => {
			await db
				.update(tables.project)
				.set({ requestLogs })
				.where(eq(tables.project.organizationId, organizationId));
			consumeRateLimit.mockClear();
			await request(ownerId, "/users/u22/verification-email", "POST");
			return consumeRateLimit.mock.calls.map(([limitKey]) => limitKey);
		};
		const clear = await resend(RequestLogs.FULL);
		expect(clear.length).toBeGreaterThan(0);
		expect(clear.join()).not.toMatch(/ploy-auth:[0-9a-f]{64}/);
		for (const limitKey of await resend(RequestLogs.OFF)) {
			expect(limitKey).toMatch(/^ploy-auth:[0-9a-f]{64}$/);
		}
		expect(consumeRateLimit).toHaveBeenCalledTimes(clear.length);
		await resend(RequestLogs.FULL);
	});

	test("names the display name in the email, not in the sender", async () => {
		const setDisplayName = (displayName: string | null) =>
			db
				.update(tables.projectAuthBinding)
				.set({ displayName })
				.where(eq(tables.projectAuthBinding.id, authBindingId));
		try {
			for (const [displayName, name] of [
				["Acme & Co", "Acme & Co"],
				["Hotel:Nord", "Hotel:Nord"],
				["=?utf-8?q?Acme?=", "Shop"],
				["acme。com", "Shop"],
			] as const) {
				await setDisplayName(displayName);
				sendEmail.mockClear();
				const response = await request(
					ownerId,
					"/users/u22/verification-email",
					"POST",
				);
				expect(response.status).toBe(200);
				expect(sendEmail).toHaveBeenCalledWith(
					expect.objectContaining({
						from: `Shop <noreply@users-${key}.ploy.email>`,
						subject: `Verify your email for ${name}`,
						text: expect.stringContaining(`your ${name} account`) as unknown,
						html: expect.stringContaining(
							`${name.replace("&", "&amp;")}</p>`,
						) as unknown,
					}),
				);
			}
		} finally {
			await setDisplayName(null);
		}
	});

	test("marks an email verified without sending email", async () => {
		const response = await request(ownerId, "/users/u1/verify", "POST");
		expect(response.status).toBe(200);
		expect(
			sqlite
				.db!.prepare("SELECT email_verified FROM ploy_users WHERE id = 'u1'")
				.get(),
		).toEqual({ email_verified: 1 });
		expect(sendEmail).not.toHaveBeenCalled();
		expect((await request(ownerId, "/users/u1/verify", "POST")).status).toBe(
			400,
		);
		expect(
			(await request(developerId, "/users/u22/verify", "POST")).status,
		).toBe(403);
	});

	test("explains when the organization cannot send email", async () => {
		await db
			.update(tables.emailAccess)
			.set({ status: EmailAccessStatus.REQUESTED })
			.where(eq(tables.emailAccess.organizationId, organizationId));
		try {
			const list = await request(ownerId, "/users");
			expect(await list.json()).toMatchObject({
				emailUnavailableReason: expect.stringContaining(
					"isn't enabled",
				) as unknown,
			});
			const resend = await request(
				ownerId,
				"/users/u22/verification-email",
				"POST",
			);
			expect(resend.status).toBe(400);
			expect(sendEmail).not.toHaveBeenCalled();
		} finally {
			await db
				.update(tables.emailAccess)
				.set({ status: EmailAccessStatus.APPROVED })
				.where(eq(tables.emailAccess.organizationId, organizationId));
		}
	});
});
