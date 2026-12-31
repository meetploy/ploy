import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";

import { db, eq, inArray, tables } from "@meetploy/db";

import { PAUSED_ACTION_MESSAGE } from "./paused-actions.js";

const key = crypto.randomUUID();
const EMAIL = `paused-actions-${key}@example.com`;
const CODE = `paused-${key}`;
const codeIds: string[] = [];
let userId: string;
let codeId: string;

const request = (
	method: string,
	path: string,
	{ body, signedIn = true }: { body?: unknown; signedIn?: boolean } = {},
) =>
	app.request(path, {
		method,
		headers: {
			...(signedIn ? { Authorization: `Bearer ${key}` } : {}),
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});

beforeAll(async () => {
	vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", EMAIL);
	const [user] = await db
		.insert(tables.user)
		.values({ email: EMAIL, emailVerified: true })
		.returning();
	userId = user.id;
	await db.insert(tables.session).values({
		userId,
		token: key,
		expiresAt: new Date(Date.now() + 60 * 60 * 1000),
	});
	const [code] = await db
		.insert(tables.inviteCode)
		.values({ code: CODE })
		.returning();
	codeId = code.id;
	codeIds.push(codeId);
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.inviteCode)
		.where(inArray(tables.inviteCode.id, codeIds));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
});

async function expectNothingChanged() {
	expect(
		await db.query.user.findFirst({ where: { id: userId } }),
	).toBeDefined();
	expect(
		await db.query.inviteCode.findFirst({ where: { id: codeId } }),
	).toBeDefined();
	expect(
		await db.query.inviteCodeUsage.findFirst({
			where: { inviteCodeId: codeId },
		}),
	).toBeUndefined();
}

describe("paused actions", () => {
	test.each([
		["POST", () => "/user/me/invite-code"],
		["POST", () => "/user/me/invite-code?x=1"],
		["POST", () => "/user/me/invite%2Dcode"],
		["POST", () => "/%75ser/me/invite-code"],
		["DELETE", () => "/user/me"],
		["DELETE", () => "/user/me?x=1"],
		["DELETE", () => "/user/%6De"],
		["DELETE", () => `/admin/invite-codes/${codeId}`],
		["DELETE", () => `/admin/invite%2Dcodes/${codeId}`],
	])("%s %s is refused, signed in or not", async (method, path) => {
		for (const signedIn of [true, false]) {
			const body = method === "POST" ? { code: CODE } : undefined;
			const res = await request(method, path(), { body, signedIn });
			expect(res.status).toBe(503);
			expect(res.headers.get("Retry-After")).toBe("3600");
			expect(await res.json()).toMatchObject({
				message: PAUSED_ACTION_MESSAGE,
			});
		}
		await expectNothingChanged();
	});

	test.each([
		["POST", () => "/user/me/invite-code/"],
		["POST", () => "//user/me/invite-code"],
		["POST", () => "/USER/me/invite-code"],
		["DELETE", () => "/user/me/"],
		["DELETE", () => "/user//me"],
		["DELETE", () => `/admin/invite-codes/${codeId}/`],
	])("%s %s reaches no handler", async (method, path) => {
		const body = method === "POST" ? { code: CODE } : undefined;
		expect((await request(method, path(), { body })).status).toBe(404);
		await expectNothingChanged();
	});

	test("related actions keep working", async () => {
		expect((await request("GET", "/user/me")).status).toBe(200);
		expect(
			(await request("PATCH", "/user/me", { body: { name: "Renamed" } }))
				.status,
		).toBe(200);
		expect((await request("GET", "/user/invitations")).status).toBe(200);
		expect((await request("GET", "/orgs")).status).toBe(200);
		expect((await request("GET", "/admin/invite-codes")).status).toBe(200);
		const created = await request("POST", "/admin/invite-codes", {
			body: { code: `${CODE}-new` },
		});
		expect(created.status).toBe(201);
		const { inviteCodes } = (await created.json()) as {
			inviteCodes: { id: string }[];
		};
		codeIds.push(inviteCodes[0].id);
		expect((await request("GET", "/user/me", { signedIn: false })).status).toBe(
			401,
		);
		expect((await request("GET", "/livez")).status).toBe(200);
	});
});
