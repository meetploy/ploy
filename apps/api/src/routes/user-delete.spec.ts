import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import {
	db,
	inArray,
	OrganizationRole,
	OrganizationStatus,
	tables,
} from "@meetploy/db";

import { user } from "./user.js";

import type { ServerTypes } from "@/vars.js";

vi.mock("@/auth/config.js", () => ({
	apiAuth: { api: { signOut: vi.fn() } },
}));
vi.mock("@/utils/email.js", () => ({ sendEmail: vi.fn() }));

const app = new OpenAPIHono<ServerTypes>();
let signedInUserId: string;
app.use("*", async (c, next) => {
	const record = await db.query.user.findFirst({
		where: { id: signedInUserId },
	});
	c.set("user", record ? { ...record, name: record.name ?? "" } : null);
	await next();
});
app.route("/user", user);

describe("account deletion keeps an organization owner", () => {
	const userIds: string[] = [];
	const organizationIds: string[] = [];
	let ownerId: string;
	let otherId: string;
	let organizationId: string;

	const deleteAccount = () => app.request("/user/me", { method: "DELETE" });
	const organizationStatus = async (id: string) =>
		(
			await db.query.organization.findFirst({
				where: { id: { eq: id } },
				columns: { status: true },
			})
		)?.status;

	beforeEach(async () => {
		const key = crypto.randomUUID();
		const [owner, other] = await db
			.insert(tables.user)
			.values([
				{ email: `delete-owner-${key}@example.com` },
				{ email: `delete-other-${key}@example.com` },
			])
			.returning();
		ownerId = owner.id;
		otherId = other.id;
		signedInUserId = ownerId;
		userIds.push(ownerId, otherId);

		const [org] = await db
			.insert(tables.organization)
			.values({ name: `Delete ${key}` })
			.returning();
		organizationId = org.id;
		organizationIds.push(organizationId);
		await db.insert(tables.userOrganization).values({
			userId: ownerId,
			organizationId,
			role: OrganizationRole.OWNER,
		});
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(inArray(tables.organization.id, organizationIds));
		await db.delete(tables.user).where(inArray(tables.user.id, userIds));
	});

	test("the only owner of a shared organization cannot delete their account", async () => {
		await db.insert(tables.userOrganization).values({
			userId: otherId,
			organizationId,
			role: OrganizationRole.ADMIN,
		});

		const res = await deleteAccount();

		expect(res.status).toBe(409);
		expect(
			await db.query.user.findFirst({ where: { id: { eq: ownerId } } }),
		).toBeDefined();
		expect(await organizationStatus(organizationId)).toBe(
			OrganizationStatus.ACTIVE,
		);
	});

	test("an owner with a co-owner can delete their account", async () => {
		await db.insert(tables.userOrganization).values({
			userId: otherId,
			organizationId,
			role: OrganizationRole.OWNER,
		});

		expect((await deleteAccount()).status).toBe(200);
		expect(
			await db.query.user.findFirst({ where: { id: { eq: ownerId } } }),
		).toBeUndefined();
		expect(await organizationStatus(organizationId)).toBe(
			OrganizationStatus.ACTIVE,
		);
	});

	test("deleting the sole member soft-deletes their organization", async () => {
		expect((await deleteAccount()).status).toBe(200);
		expect(await organizationStatus(organizationId)).toBe(
			OrganizationStatus.DELETED,
		);
	});
});
