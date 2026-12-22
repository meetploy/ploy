import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { db, eq, tables } from "@meetploy/db";
import {
	AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID,
	DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
} from "@meetploy/shared";

import adminAuth from "./admin-auth.js";

import type { ServerTypes } from "@/vars.js";

const key = crypto.randomUUID().slice(0, 8);
const ADMIN_EMAIL = `blocked-domains-admin-${key}@example.com`;

const testApp = new OpenAPIHono<ServerTypes>();
testApp.onError((error, c) =>
	c.json(
		{ message: error.message },
		"status" in error ? (error.status as 400) : 500,
	),
);
testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	const user = await db.query.user.findFirst({ where: { id: { eq: userId } } });
	c.set("user", {
		id: userId,
		name: "Blocked domains test user",
		email: user?.email ?? `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/admin", adminAuth);

const PATH = "/admin/auth/blocked-email-domains";

async function call(
	userId: string,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; body: { domains?: string[]; added?: string[] } }> {
	const response = await testApp.request(path, {
		method,
		headers: { "x-test-user-id": userId, "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return {
		status: response.status,
		body: (await response.json()) as { domains?: string[]; added?: string[] },
	};
}

describe("admin blocked registration domains", () => {
	let adminId: string;
	let memberId: string;
	let original: typeof tables.systemSetting.$inferSelect | undefined;

	beforeAll(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", ADMIN_EMAIL);
		const [admin, member] = await db
			.insert(tables.user)
			.values([
				{ email: ADMIN_EMAIL },
				{ email: `blocked-domains-member-${key}@example.com` },
			])
			.returning();
		adminId = admin.id;
		memberId = member.id;
		original = await db.query.systemSetting.findFirst({
			where: { id: AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID },
		});
		await db
			.delete(tables.systemSetting)
			.where(
				eq(tables.systemSetting.id, AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID),
			);
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		await db
			.delete(tables.systemSetting)
			.where(
				eq(tables.systemSetting.id, AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID),
			);
		if (original) {
			await db.insert(tables.systemSetting).values(original);
		}
		for (const id of [adminId, memberId]) {
			await db.delete(tables.user).where(eq(tables.user.id, id));
		}
	});

	test("is restricted to platform admins", async () => {
		for (const [method, path, body] of [
			["GET", PATH, undefined],
			["POST", PATH, { domains: ["evil.com"] }],
			["PATCH", `${PATH}/duck.com`, { domain: "evil.com" }],
			["DELETE", `${PATH}/duck.com`, undefined],
		] as const) {
			expect((await call(memberId, method, path, body)).status).toBe(403);
		}
		expect((await call(adminId, "GET", PATH)).body.domains).toContain(
			"duck.com",
		);
	});

	test("shows the sign-in counts of all projects to admins only", async () => {
		const path = "/admin/auth/sign-in-counts";
		expect((await call(memberId, "GET", path)).status).toBe(403);
		const { status, body } = await call(adminId, "GET", path);
		expect(status).toBe(200);
		expect(body).toEqual({
			projects: expect.any(Array),
			addresses: expect.any(Array),
		});
	});

	test("lists the starter domains, including duck.com", async () => {
		const { status, body } = await call(adminId, "GET", PATH);
		expect(status).toBe(200);
		expect(body.domains).toEqual([...DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS]);
	});

	test("adds domains normalized and deduplicated", async () => {
		const added = await call(adminId, "POST", PATH, {
			domains: [
				" Spam-Inbox.COM ",
				"spam-inbox.com",
				"@other-spam.io",
				"duck.com",
			],
		});
		expect(added.status).toBe(200);
		expect(added.body.added).toEqual(["spam-inbox.com", "other-spam.io"]);
		expect(added.body.domains).toContain("spam-inbox.com");
		expect(added.body.domains).toContain("other-spam.io");
		expect(
			added.body.domains?.filter((domain) => domain === "duck.com"),
		).toHaveLength(1);

		const again = await call(adminId, "POST", PATH, {
			domains: ["SPAM-INBOX.com"],
		});
		expect(again.status).toBe(200);
		expect(again.body.added).toEqual([]);
	});

	test.each([
		"not a domain",
		"localhost",
		"user@spam.com",
		"https://spam.com",
		"-spam.com",
		"spam..com",
	])("rejects %j without changing the list", async (domain) => {
		const before = (await call(adminId, "GET", PATH)).body.domains;
		const response = await call(adminId, "POST", PATH, {
			domains: ["valid-spam.com", domain],
		});
		expect(response.status).toBe(400);
		expect((await call(adminId, "GET", PATH)).body.domains).toEqual(before);
	});

	test("edits a domain", async () => {
		const renamed = await call(adminId, "PATCH", `${PATH}/spam-inbox.com`, {
			domain: "Spam-Inbox.NET",
		});
		expect(renamed.status).toBe(200);
		expect(renamed.body.domains).toContain("spam-inbox.net");
		expect(renamed.body.domains).not.toContain("spam-inbox.com");

		expect(
			(
				await call(adminId, "PATCH", `${PATH}/missing-spam.com`, {
					domain: "x-spam.com",
				})
			).status,
		).toBe(404);
		expect(
			(
				await call(adminId, "PATCH", `${PATH}/spam-inbox.net`, {
					domain: "duck.com",
				})
			).status,
		).toBe(409);
		expect(
			(
				await call(adminId, "PATCH", `${PATH}/spam-inbox.net`, {
					domain: "not valid",
				})
			).status,
		).toBe(400);
	});

	test("removes a domain", async () => {
		const removed = await call(adminId, "DELETE", `${PATH}/DUCK.com`);
		expect(removed.status).toBe(200);
		expect(removed.body.domains).not.toContain("duck.com");
		expect((await call(adminId, "DELETE", `${PATH}/duck.com`)).status).toBe(
			404,
		);

		const row = await db.query.systemSetting.findFirst({
			where: { id: AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID },
		});
		expect(JSON.parse(row?.value ?? "[]")).toEqual(removed.body.domains);
	});
});
