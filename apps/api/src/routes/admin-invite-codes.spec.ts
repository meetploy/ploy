import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import {
	activatedAtForNewOrganization,
	redeemInviteCode,
} from "@/lib/billing.js";

import { db, eq, inArray, tables } from "@meetploy/db";

import adminInviteCodes from "./admin-invite-codes.js";

import type { ServerTypes } from "@/vars.js";

const key = crypto.randomUUID();
const ADMIN_EMAIL = `invite-codes-admin-${key}@example.com`;
const HOLDER_ID = `invite-codes-holder-${key}`;
const OTHER_ID = `invite-codes-other-${key}`;

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", {
		id: "invite-codes-admin",
		name: "Admin",
		email: ADMIN_EMAIL,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	await next();
});
app.route("/admin", adminInviteCodes);

const codeIds: string[] = [];

async function createCode(code: string) {
	const response = await app.request("/admin/invite-codes", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code }),
	});
	if (response.status !== 201) {
		return { status: response.status, id: "" };
	}
	const body = (await response.json()) as { inviteCodes: { id: string }[] };
	codeIds.push(body.inviteCodes[0].id);
	return { status: response.status, id: body.inviteCodes[0].id };
}

const deleteCode = async (id: string) =>
	(await app.request(`/admin/invite-codes/${id}`, { method: "DELETE" })).status;

async function cleanup() {
	await db
		.delete(tables.inviteCodeUsage)
		.where(inArray(tables.inviteCodeUsage.inviteCodeId, codeIds));
	await db
		.delete(tables.inviteCode)
		.where(inArray(tables.inviteCode.id, codeIds));
	await db
		.delete(tables.user)
		.where(inArray(tables.user.id, [HOLDER_ID, OTHER_ID]));
	codeIds.length = 0;
}

describe("deleting invite codes", () => {
	beforeEach(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", ADMIN_EMAIL);
		vi.stubEnv("SIGNUP_PAYMENT_REQUIRED", "true");
		await cleanup();
		await db.insert(tables.user).values([
			{ id: HOLDER_ID, email: `${HOLDER_ID}@example.com` },
			{ id: OTHER_ID, email: `${OTHER_ID}@example.com` },
		]);
	});

	afterAll(async () => {
		await cleanup();
		vi.unstubAllEnvs();
	});

	test("a used code cannot be deleted or created again, and keeps its grant", async () => {
		const code = `spent-${key}`;
		const { id } = await createCode(code);
		expect(await redeemInviteCode(HOLDER_ID, code)).toBe("redeemed");

		expect(await deleteCode(id)).toBe(409);
		expect((await createCode(code)).status).toBe(409);
		expect(await redeemInviteCode(OTHER_ID, code)).toBe("used");
		expect(
			await db.transaction((tx) =>
				activatedAtForNewOrganization(tx, HOLDER_ID),
			),
		).toBeInstanceOf(Date);
	});

	test("stays blocked after the account that used the code is deleted", async () => {
		const code = `orphaned-${key}`;
		const { id } = await createCode(code);
		await redeemInviteCode(HOLDER_ID, code);
		await db.delete(tables.user).where(eq(tables.user.id, HOLDER_ID));

		expect(await deleteCode(id)).toBe(409);
		expect((await createCode(code)).status).toBe(409);
		expect(await redeemInviteCode(OTHER_ID, code)).toBe("used");
	});

	test("the database refuses to delete a used code", async () => {
		const code = `direct-${key}`;
		const { id } = await createCode(code);
		await redeemInviteCode(HOLDER_ID, code);

		await expect(
			db.delete(tables.inviteCode).where(eq(tables.inviteCode.id, id)),
		).rejects.toThrow();
		expect(await redeemInviteCode(OTHER_ID, code)).toBe("used");
	});

	test("an unused code can still be deleted and created again", async () => {
		const code = `unused-${key}`;
		const { id } = await createCode(code);

		expect(await deleteCode(id)).toBe(200);
		expect(await deleteCode(id)).toBe(404);
		expect((await createCode(code)).status).toBe(201);
	});
});
