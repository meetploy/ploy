import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeEach, describe, expect, test } from "vitest";

import { db, eq, OrganizationRole, sql, tables } from "@meetploy/db";

import organization from "./organization.js";

import type { ServerTypes } from "@/vars.js";

const testApp = new OpenAPIHono<ServerTypes>();

testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	c.set("user", {
		id: userId,
		name: "Members test user",
		email: `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/orgs", organization);

describe("organization members keep an owner", () => {
	const organizationIds: string[] = [];
	const userIds: string[] = [];
	let organizationId: string;
	let ownerId: string;
	let adminId: string;
	let memberIds: Record<"owner" | "admin", string>;

	const setRole = (userId: string, memberId: string, role: OrganizationRole) =>
		testApp.request(`/orgs/${organizationId}/members/${memberId}`, {
			method: "PATCH",
			headers: { "x-test-user-id": userId, "Content-Type": "application/json" },
			body: JSON.stringify({ role }),
		});
	const remove = (userId: string, memberId: string) =>
		testApp.request(`/orgs/${organizationId}/members/${memberId}`, {
			method: "DELETE",
			headers: { "x-test-user-id": userId },
		});
	const roleOf = async (memberId: string) =>
		(
			await db.query.userOrganization.findFirst({
				where: { id: { eq: memberId } },
				columns: { role: true },
			})
		)?.role;

	beforeEach(async () => {
		const key = crypto.randomUUID();
		const [owner, admin] = await db
			.insert(tables.user)
			.values([
				{ email: `members-owner-${key}@example.com` },
				{ email: `members-admin-${key}@example.com` },
			])
			.returning();
		ownerId = owner.id;
		adminId = admin.id;
		userIds.push(ownerId, adminId);

		const [org] = await db
			.insert(tables.organization)
			.values({ name: `Members ${key}` })
			.returning();
		organizationId = org.id;
		organizationIds.push(organizationId);

		const [ownerMember, adminMember] = await db
			.insert(tables.userOrganization)
			.values([
				{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
				{ userId: adminId, organizationId, role: OrganizationRole.ADMIN },
			])
			.returning();
		memberIds = { owner: ownerMember.id, admin: adminMember.id };
	});

	afterAll(async () => {
		for (const id of organizationIds) {
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, id));
		}
		for (const id of userIds) {
			await db.delete(tables.user).where(eq(tables.user.id, id));
		}
	});

	const add = (userId: string, init: RequestInit) =>
		testApp.request(`/orgs/${organizationId}/members`, {
			method: "POST",
			...init,
			headers: { "x-test-user-id": userId, ...init.headers },
		});
	const memberCount = async () =>
		(
			await db.query.userOrganization.findMany({
				where: { organizationId: { eq: organizationId } },
				columns: { id: true },
			})
		).length;

	test("adds the member named in the request", async () => {
		const [developer] = await db
			.insert(tables.user)
			.values({ email: `members-new-${crypto.randomUUID()}@example.com` })
			.returning();
		userIds.push(developer.id);

		const res = await add(ownerId, {
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email: developer.email,
				role: OrganizationRole.DEVELOPER,
			}),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			member: { userId: developer.id, role: OrganizationRole.DEVELOPER },
		});
	});

	test("adding a member needs a JSON body", async () => {
		for (const init of [{}, { body: "email=a@example.com" }]) {
			const res = await add(adminId, init);

			expect(res.status).toBe(400);
			expect(await memberCount()).toBe(2);
		}
	});

	test("the last owner cannot demote themselves", async () => {
		const res = await setRole(
			ownerId,
			memberIds.owner,
			OrganizationRole.DEVELOPER,
		);

		expect(res.status).toBe(409);
		expect(await roleOf(memberIds.owner)).toBe(OrganizationRole.OWNER);
	});

	test("the last owner cannot remove themselves", async () => {
		const res = await remove(ownerId, memberIds.owner);

		expect(res.status).toBe(409);
		expect(await roleOf(memberIds.owner)).toBe(OrganizationRole.OWNER);
	});

	test("an owner can step down once another member is an owner", async () => {
		expect(
			(await setRole(ownerId, memberIds.admin, OrganizationRole.OWNER)).status,
		).toBe(200);

		expect(
			(await setRole(ownerId, memberIds.owner, OrganizationRole.ADMIN)).status,
		).toBe(200);
		expect(await roleOf(memberIds.owner)).toBe(OrganizationRole.ADMIN);

		expect((await remove(adminId, memberIds.owner)).status).toBe(200);
		expect(await roleOf(memberIds.owner)).toBeUndefined();
	});

	test("an owner can remove another owner while two exist", async () => {
		await db
			.update(tables.userOrganization)
			.set({ role: OrganizationRole.OWNER })
			.where(eq(tables.userOrganization.id, memberIds.admin));

		expect((await remove(ownerId, memberIds.admin)).status).toBe(200);
		expect(await roleOf(memberIds.admin)).toBeUndefined();

		const res = await remove(ownerId, memberIds.owner);
		expect(res.status).toBe(409);
		expect(await res.text()).toContain("at least one owner");
	});

	test("two owners demoting each other at once leave one owner", async () => {
		await db
			.update(tables.userOrganization)
			.set({ role: OrganizationRole.OWNER })
			.where(eq(tables.userOrganization.id, memberIds.admin));

		const results = await Promise.all([
			setRole(ownerId, memberIds.admin, OrganizationRole.DEVELOPER),
			setRole(adminId, memberIds.owner, OrganizationRole.DEVELOPER),
		]);

		expect(results.filter((res) => res.status === 200)).toHaveLength(1);
		const owners = await db.query.userOrganization.findMany({
			where: {
				organizationId: { eq: organizationId },
				role: OrganizationRole.OWNER,
			},
		});
		expect(owners).toHaveLength(1);
	});

	test.each(["PATCH", "DELETE"] as const)(
		"%s rereads the target's role under the lock",
		async (method) => {
			const key = crypto.randomUUID();
			const [promoted] = await db
				.insert(tables.user)
				.values({ email: `members-promoted-${key}@example.com` })
				.returning();
			userIds.push(promoted.id);
			const [promotedMember] = await db
				.insert(tables.userOrganization)
				.values({
					userId: promoted.id,
					organizationId,
					role: OrganizationRole.DEVELOPER,
				})
				.returning();

			let request: ReturnType<typeof setRole> | undefined;
			await db.transaction(async (tx) => {
				await tx.execute(
					sql`SELECT id FROM organization WHERE id = ${organizationId} FOR NO KEY UPDATE`,
				);
				await tx
					.update(tables.userOrganization)
					.set({ role: OrganizationRole.OWNER })
					.where(eq(tables.userOrganization.id, promotedMember.id));
				await tx
					.update(tables.userOrganization)
					.set({ role: OrganizationRole.DEVELOPER })
					.where(eq(tables.userOrganization.id, memberIds.owner));
				const xid = (
					await tx.execute<{ xid: string }>(
						sql`SELECT pg_current_xact_id()::text AS xid`,
					)
				).rows[0].xid;

				// The admin's request reads the promoted member's old role, then waits.
				request =
					method === "PATCH"
						? setRole(adminId, promotedMember.id, OrganizationRole.VIEWER)
						: remove(adminId, promotedMember.id);

				let waiting = false;
				for (let i = 0; i < 200 && !waiting; i++) {
					const rows = await db.execute<{ waiting: boolean }>(
						sql`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted AND transactionid::text = ${xid}) AS waiting`,
					);
					waiting = rows.rows[0].waiting;
				}
				expect(waiting).toBe(true);
			});

			expect((await request!).status).toBe(403);
			expect(await roleOf(promotedMember.id)).toBe(OrganizationRole.OWNER);
		},
	);

	test("admins still cannot demote or remove owners", async () => {
		expect(
			(await setRole(adminId, memberIds.owner, OrganizationRole.DEVELOPER))
				.status,
		).toBe(403);
		expect((await remove(adminId, memberIds.owner)).status).toBe(403);
	});
});
