import { randomInt } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import { redeemInviteCode } from "@/lib/billing.js";

import {
	db,
	inArray,
	OrganizationRole,
	OrganizationStatus,
	RepositoryProvider,
	SandboxStatus,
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
	const operationIds: string[] = [];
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
			.delete(tables.sandboxRecipeOperation)
			.where(inArray(tables.sandboxRecipeOperation.id, operationIds));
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

	test("deleting an account keeps its invite code used", async () => {
		const [code] = await db
			.insert(tables.inviteCode)
			.values({ code: `delete-${crypto.randomUUID()}` })
			.returning();
		try {
			await db
				.insert(tables.inviteCodeUsage)
				.values({ inviteCodeId: code.id, userId: ownerId });

			expect((await deleteAccount()).status).toBe(200);

			expect(await redeemInviteCode(otherId, code.code)).toBe("used");
		} finally {
			await db
				.delete(tables.inviteCodeUsage)
				.where(inArray(tables.inviteCodeUsage.inviteCodeId, [code.id]));
			await db
				.delete(tables.inviteCode)
				.where(inArray(tables.inviteCode.id, [code.id]));
		}
	});

	async function createProjectWithResources() {
		const key = crypto.randomUUID();
		const [repository] = await db
			.insert(tables.repository)
			.values({
				provider: RepositoryProvider.GITHUB,
				githubId: randomInt(1_000_000_000, 2_000_000_000),
				name: "app",
				fullName: `fixture/${key}`,
				url: `https://git.invalid/${key}`,
				cloneUrl: `https://git.invalid/${key}.git`,
				userId: ownerId,
			})
			.returning();
		await db.insert(tables.project).values({
			id: key,
			name: "Account deletion",
			organizationId,
			repositoryId: repository.id,
			deploymentUrl: key,
		});
		await db.insert(tables.sandbox).values({
			organizationId,
			projectId: key,
			externalId: "fixture",
			volumeName: "fixture",
			image: "fixture",
			status: SandboxStatus.SLEEPING,
		});
		await db.insert(tables.sandboxRecipeOperation).values({
			id: key,
			organizationId,
			projectId: key,
			idempotencyKey: key,
			recipeHash: "fixture",
			sourceDigest: "fixture",
			recipe: {},
			state: {},
			expiresAt: new Date(),
		});
		operationIds.push(key);
		return { projectId: key, repositoryId: repository.id };
	}

	test.each([
		["keeps a project of an organization that stays", true],
		["leaves a project of a deleted organization to its cleanup", false],
	])("%s, with its sandboxes and recipe operations", async (_, shared) => {
		if (shared) {
			await db.insert(tables.userOrganization).values({
				userId: otherId,
				organizationId,
				role: OrganizationRole.OWNER,
			});
		}
		const { projectId, repositoryId } = await createProjectWithResources();

		expect((await deleteAccount()).status).toBe(200);

		expect(await organizationStatus(organizationId)).toBe(
			shared ? OrganizationStatus.ACTIVE : OrganizationStatus.DELETED,
		);
		expect(
			await db.query.project.findFirst({ where: { id: projectId } }),
		).toMatchObject({ repositoryId: null });
		expect(
			await db.query.sandbox.findFirst({ where: { projectId } }),
		).toBeDefined();
		expect(
			await db.query.sandboxRecipeOperation.findFirst({ where: { projectId } }),
		).toBeDefined();
		expect(
			await db.query.repository.findFirst({ where: { id: repositoryId } }),
		).toBeUndefined();
	});
});
