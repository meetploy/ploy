import { OpenAPIHono } from "@hono/zod-openapi";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { adminMiddleware, hasAdminFullAccess } from "@/middleware/admin.js";
import { sendEmail } from "@/utils/email.js";

import { db, eq, inArray, tables } from "@meetploy/db";

import { user } from "./user.js";

import type { ServerTypes } from "@/vars.js";

vi.mock("@/auth/config.js", () => ({ apiAuth: { api: {} } }));
vi.mock("@/utils/email.js", () => ({ sendEmail: vi.fn() }));

const attackerId = "email-security-user";
const adminId = "email-security-admin";
const otherId = "email-security-other";
const userIds = [attackerId, adminId, otherId];
let signedInUserId: string | null = attackerId;
const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	const record = signedInUserId
		? await db.query.user.findFirst({ where: { id: signedInUserId } })
		: undefined;
	c.set("user", record ? { ...record, name: record.name ?? "" } : null);
	const session = signedInUserId
		? await db.query.session.findFirst({ where: { userId: signedInUserId } })
		: undefined;
	c.set("session", session ?? null);
	await next();
});
app.route("/user", user);
app.get("/admin/test", adminMiddleware, (c) => c.json({ ok: true }));

function patch(body: object) {
	return app.request("/user/me", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function verificationUrl() {
	const email = vi.mocked(sendEmail).mock.calls.at(-1)?.[0];
	const url = email?.html.match(/href="([^"]+)"/)?.[1];
	if (!url) {
		throw new Error("No verification email sent");
	}
	return url;
}

async function currentUser() {
	return await db.query.user.findFirst({ where: { id: attackerId } });
}

async function cleanup() {
	await db.delete(tables.verification).where(
		inArray(
			tables.verification.identifier,
			userIds.map((id) => `email-change:${id}`),
		),
	);
	await db.delete(tables.user).where(inArray(tables.user.id, userIds));
}

describe("profile email security", () => {
	beforeEach(async () => {
		await cleanup();
		vi.clearAllMocks();
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin-security@example.com");
		vi.mocked(sendEmail).mockResolvedValue(true);
		signedInUserId = attackerId;
		await db.insert(tables.user).values([
			{
				id: attackerId,
				name: "Member",
				email: "member-security@example.com",
				emailVerified: true,
			},
			{
				id: adminId,
				name: "Admin",
				email: "admin-security@example.com",
				emailVerified: true,
			},
		]);
		await db.insert(tables.session).values(
			[attackerId, adminId].map((userId) => ({
				userId,
				token: userId,
				expiresAt: new Date(Date.now() + 3_600_000),
			})),
		);
	});
	afterEach(() => vi.unstubAllEnvs());
	afterAll(cleanup);

	it.each(["admin-security@example.com", "ADMIN-SECURITY@EXAMPLE.COM"])(
		"cannot gain admin by patching email to %s",
		async (email) => {
			expect((await app.request("/admin/test")).status).toBe(403);
			expect((await patch({ email })).status).toBe(409);
			expect((await currentUser())?.email).toBe("member-security@example.com");
			expect((await app.request("/admin/test")).status).toBe(403);
		},
	);

	it("ignores the legacy ADMIN_USER_IDS and ADMIN_EMAILS settings", async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
		vi.stubEnv("ADMIN_USER_IDS", attackerId);
		vi.stubEnv("ADMIN_EMAILS", "member-security@example.com");
		expect((await app.request("/admin/test")).status).toBe(403);
		await expect((await app.request("/user/me")).json()).resolves.toMatchObject(
			{ user: { isAdmin: false } },
		);
	});

	it("grants access to a listed email only once the mailbox is verified", async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "new-security@example.com");
		expect((await patch({ email: "new-security@example.com" })).status).toBe(
			200,
		);
		expect((await app.request("/admin/test")).status).toBe(403);
		expect((await app.request(verificationUrl())).status).toBe(302);
		expect((await app.request("/admin/test")).status).toBe(200);
	});

	it("grants access only to verified configured emails and fails closed", async () => {
		vi.stubEnv(
			"ADMIN_FULL_ACCESS_EMAILS",
			` , ADMIN-Security@Example.com , , `,
		);
		const adminEmail = "admin-security@example.com";
		expect(hasAdminFullAccess({ email: adminEmail, emailVerified: true })).toBe(
			true,
		);
		expect(
			hasAdminFullAccess({
				email: ` ${adminEmail.toUpperCase()} `,
				emailVerified: true,
			}),
		).toBe(true);
		expect(
			hasAdminFullAccess({ email: adminEmail, emailVerified: false }),
		).toBe(false);
		expect(
			hasAdminFullAccess({
				email: "admin-security@example.co",
				emailVerified: true,
			}),
		).toBe(false);
		expect(hasAdminFullAccess(undefined)).toBe(false);
		signedInUserId = adminId;
		expect((await app.request("/admin/test")).status).toBe(200);
		await expect((await app.request("/user/me")).json()).resolves.toMatchObject(
			{ user: { isAdmin: true } },
		);
		await db
			.update(tables.user)
			.set({ emailVerified: false })
			.where(eq(tables.user.id, adminId));
		expect((await app.request("/admin/test")).status).toBe(403);
		await db
			.update(tables.user)
			.set({ email: "renamed-admin@example.com", emailVerified: true })
			.where(eq(tables.user.id, adminId));
		expect((await app.request("/admin/test")).status).toBe(403);
		await expect((await app.request("/user/me")).json()).resolves.toMatchObject(
			{ user: { isAdmin: false } },
		);
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
		expect((await app.request("/admin/test")).status).toBe(403);
		signedInUserId = null;
		expect((await app.request("/admin/test")).status).toBe(401);
		expect((await patch({ email: "new-security@example.com" })).status).toBe(
			401,
		);
	});

	it.each([true, false])(
		"preserves the email and its verified=%s state until confirmation",
		async (emailVerified) => {
			await db
				.update(tables.user)
				.set({ emailVerified })
				.where(eq(tables.user.id, attackerId));
			const response = await patch({
				name: "Updated",
				email: " NEW-SECURITY@EXAMPLE.COM ",
			});
			expect(response.status).toBe(200);
			await expect(response.json()).resolves.toMatchObject({
				user: {
					name: "Updated",
					email: "member-security@example.com",
					emailVerified,
					isAdmin: false,
				},
				message: expect.stringContaining("confirm"),
			});
			expect(sendEmail).toHaveBeenCalledWith(
				expect.objectContaining({ to: "new-security@example.com" }),
			);
			const url = verificationUrl();
			expect((await currentUser())?.email).toBe("member-security@example.com");
			const verification = await db.query.verification.findFirst({
				where: { identifier: `email-change:${attackerId}` },
			});
			expect(JSON.stringify(verification)).not.toContain(
				new URL(url).searchParams.get("token"),
			);
			expect((await app.request(url)).status).toBe(302);
			expect(await currentUser()).toMatchObject({
				email: "new-security@example.com",
				emailVerified: true,
			});
			expect((await app.request(url)).status).toBe(400);
		},
	);

	it("allows name-only, empty, and unchanged-email patches without sending mail", async () => {
		for (const body of [
			{ name: "New name" },
			{},
			{ email: "MEMBER-SECURITY@EXAMPLE.COM" },
		]) {
			expect((await patch(body)).status).toBe(200);
		}
		expect(sendEmail).not.toHaveBeenCalled();
		expect(await currentUser()).toMatchObject({
			name: "New name",
			emailVerified: true,
		});
	});

	it("does not allow injected privilege or verification fields", async () => {
		await db
			.update(tables.user)
			.set({ emailVerified: false })
			.where(eq(tables.user.id, attackerId));
		expect(
			(
				await patch({
					id: adminId,
					emailVerified: true,
					isAdmin: true,
					name: "Member",
				})
			).status,
		).toBe(200);
		expect(await currentUser()).toMatchObject({
			id: attackerId,
			emailVerified: false,
		});
		expect((await app.request("/admin/test")).status).toBe(403);
	});

	it("rejects use by a different or signed-out account without consuming the token", async () => {
		await patch({ email: "new-security@example.com" });
		const url = verificationUrl();
		signedInUserId = adminId;
		expect((await app.request(url)).status).toBe(400);
		signedInUserId = null;
		expect((await app.request(url)).status).toBe(401);
		signedInUserId = attackerId;
		expect((await app.request(url)).status).toBe(302);
	});

	it("rejects expired, invalid, and superseded links", async () => {
		await patch({ email: "first-security@example.com" });
		const oldUrl = verificationUrl();
		await patch({ email: "new-security@example.com" });
		const url = verificationUrl();
		expect((await app.request(oldUrl)).status).toBe(400);
		await db
			.update(tables.verification)
			.set({ expiresAt: new Date(0) })
			.where(eq(tables.verification.identifier, `email-change:${attackerId}`));
		expect((await app.request(url)).status).toBe(400);
		expect(
			(await app.request(`/user/me/email/verify?token=${"0".repeat(64)}`))
				.status,
		).toBe(400);
		expect((await app.request("/user/me/email/verify?token=bad")).status).toBe(
			400,
		);
		expect((await currentUser())?.email).toBe("member-security@example.com");
	});

	it("rejects links issued before the current email changed", async () => {
		await patch({ email: "new-security@example.com" });
		await db
			.update(tables.user)
			.set({ email: "changed-security@example.com" })
			.where(eq(tables.user.id, attackerId));
		expect((await app.request(verificationUrl())).status).toBe(400);
	});

	it("leaves the profile untouched and removes the token when delivery fails", async () => {
		vi.mocked(sendEmail).mockResolvedValue(false);
		expect(
			(await patch({ name: "Changed", email: "new-security@example.com" }))
				.status,
		).toBe(503);
		expect(await currentUser()).toMatchObject({
			name: "Member",
			email: "member-security@example.com",
			emailVerified: true,
		});
		expect(
			await db.query.verification.findFirst({
				where: { identifier: `email-change:${attackerId}` },
			}),
		).toBeUndefined();
	});

	it("rejects addresses claimed after the verification email was sent", async () => {
		await patch({ email: "new-security@example.com" });
		await db
			.insert(tables.user)
			.values({ id: otherId, email: "NEW-SECURITY@EXAMPLE.COM" });
		expect((await app.request(verificationUrl())).status).toBe(409);
		expect((await currentUser())?.email).toBe("member-security@example.com");
	});

	it("consumes a verification token only once under concurrent requests", async () => {
		await patch({ email: "new-security@example.com" });
		const url = verificationUrl();
		const responses = await Promise.all([app.request(url), app.request(url)]);
		expect(responses.map((r) => r.status).sort()).toEqual([302, 400]);
	});

	it.each(["ADMIN-SECURITY@EXAMPLE.COM", " admin-security@example.com "])(
		"enforces canonical uniqueness for direct inserts and updates: %s",
		async (email) => {
			await expect(
				db.insert(tables.user).values({ id: otherId, email }),
			).rejects.toThrow();
			await expect(
				db
					.update(tables.user)
					.set({ email })
					.where(eq(tables.user.id, attackerId)),
			).rejects.toThrow();
		},
	);

	it.each([
		["no body", {}],
		["a text body", { headers: { "Content-Type": "text/plain" }, body: "x" }],
		["a form body", { body: new URLSearchParams({ code: "x" }) }],
	])("rejects invite code redemption with %s", async (_, init) => {
		const res = await app.request("/user/me/invite-code", {
			method: "POST",
			...init,
		});
		expect(res.status).toBe(400);
	});
});
