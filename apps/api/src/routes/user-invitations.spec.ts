import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db, eq, inArray, InvitationStatus, tables } from "@meetploy/db";

import { userInvitations } from "./user-invitations.js";

import type { ServerTypes } from "@/vars.js";

const inviterId = "invite-security-inviter";
const inviteeId = "invite-security-invitee";
const userIds = [inviterId, inviteeId];
const invitedEmail = "invited-security@example.com";

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	const record = await db.query.user.findFirst({ where: { id: inviteeId } });
	c.set("user", record ? { ...record, name: record.name ?? "" } : null);
	await next();
});
app.route("/user", userInvitations);

let organizationId: string;
let invitationId: string;

async function cleanup() {
	await db.delete(tables.user).where(inArray(tables.user.id, userIds));
	if (organizationId) {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	}
}

async function setInviteeVerified(emailVerified: boolean) {
	await db
		.update(tables.user)
		.set({ emailVerified })
		.where(eq(tables.user.id, inviteeId));
}

async function membership() {
	return await db.query.userOrganization.findFirst({
		where: { userId: inviteeId, organizationId },
	});
}

describe("user invitations email verification", () => {
	beforeEach(async () => {
		await cleanup();
		await db.insert(tables.user).values([
			{
				id: inviterId,
				name: "Inviter",
				email: "inviter-security@example.com",
				emailVerified: true,
			},
			{
				id: inviteeId,
				name: "Invitee",
				email: invitedEmail,
				emailVerified: false,
			},
		]);
		const [organization] = await db
			.insert(tables.organization)
			.values({ name: "Invite security org" })
			.returning();
		organizationId = organization.id;
		const [invitation] = await db
			.insert(tables.organizationInvitation)
			.values({
				organizationId,
				email: invitedEmail,
				token: `invite-security-${Date.now()}`,
				invitedById: inviterId,
				expiresAt: new Date(Date.now() + 60 * 60 * 1000),
			})
			.returning();
		invitationId = invitation.id;
	});
	afterAll(cleanup);

	it("hides invitations from an unverified address", async () => {
		const response = await app.request("/user/invitations");
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ invitations: [] });
	});

	it.each(["accept", "decline"])(
		"refuses to %s with an unverified address",
		async (action) => {
			const response = await app.request(
				`/user/invitations/${invitationId}/${action}`,
				{ method: "POST" },
			);
			expect(response.status).toBe(403);
			expect(await membership()).toBeUndefined();
			const invitation = await db.query.organizationInvitation.findFirst({
				where: { id: invitationId },
			});
			expect(invitation?.status).toBe(InvitationStatus.PENDING);
		},
	);

	it("accepts once the address is verified", async () => {
		await setInviteeVerified(true);
		const list = await app.request("/user/invitations");
		await expect(list.json()).resolves.toMatchObject({
			invitations: [{ id: invitationId }],
		});
		const response = await app.request(
			`/user/invitations/${invitationId}/accept`,
			{ method: "POST" },
		);
		expect(response.status).toBe(200);
		expect(await membership()).toBeDefined();
	});
});
