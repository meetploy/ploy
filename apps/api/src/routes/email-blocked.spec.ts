import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";

import {
	db,
	EmailMessageStatus,
	EmailPurpose,
	EmailSuppressionReason,
	eq,
	inArray,
	like,
	OrganizationRole,
	tables,
} from "@meetploy/db";
import { emailProvider, setEmailProvider } from "@meetploy/email";

const key = crypto.randomUUID().slice(0, 8);
const ADMIN_EMAIL = `blocked-platform-admin-${key}@example.com`;
const removeSuppression = vi.fn(async () => {});

type Person = "owner" | "admin" | "developer" | "viewer" | "outsider" | "ploy";
const users = new Map<Person, { id: string; email: string }>();
let organizationId: string;
let otherOrganizationId: string;
let projectId: string;
let sequence = 0;

/** Every request is authenticated like the CLI's: with the user's token. */
async function call(
	person: Person,
	method: string,
	path: string,
	body?: unknown,
) {
	const response = await app.request(path, {
		method,
		headers: {
			authorization: `Bearer ${person}-${key}`,
			"content-type": "application/json",
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return {
		status: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

const lift = (person: Person, email: string, org = organizationId) =>
	call(person, "POST", `/orgs/${org}/email/blocked/lift`, { email });

async function blocked(
	reason = EmailSuppressionReason.BOUNCE,
	project: string | null = projectId,
) {
	const email = `${reason}-${++sequence}-${key}@example.net`;
	const bounce = reason === EmailSuppressionReason.BOUNCE;
	await db.insert(tables.emailMessage).values({
		organizationId,
		projectId: project,
		purpose: EmailPurpose.WORKER,
		fromAddress: "noreply@example.com",
		toAddress: email,
		subject: "Hi",
		status: bounce ? EmailMessageStatus.BOUNCED : EmailMessageStatus.COMPLAINED,
	});
	await db.insert(tables.emailSuppression).values({
		email,
		organizationId: bounce ? null : organizationId,
		reason,
		detail: "550 5.1.1 user unknown",
	});
	return email;
}

function row(email: string) {
	return db.query.emailSuppression.findFirst({ where: { email } });
}

beforeAll(async () => {
	vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", ADMIN_EMAIL);
	vi.stubEnv("EMAIL_PROVIDER", "log");
	setEmailProvider({ ...emailProvider(), removeSuppression });
	const people: Person[] = [
		"owner",
		"admin",
		"developer",
		"viewer",
		"outsider",
		"ploy",
	];
	for (const person of people) {
		const email =
			person === "ploy" ? ADMIN_EMAIL : `blocked-${person}-${key}@example.com`;
		const [user] = await db
			.insert(tables.user)
			.values({ email, emailVerified: true })
			.returning();
		users.set(person, { id: user.id, email });
		await db.insert(tables.session).values({
			userId: user.id,
			token: `${person}-${key}`,
			expiresAt: new Date(Date.now() + 60 * 60 * 1000),
		});
	}
	const organizations = await db
		.insert(tables.organization)
		.values([{ name: `Blocked ${key}` }, { name: `Blocked other ${key}` }])
		.returning();
	[organizationId, otherOrganizationId] = organizations.map((org) => org.id);
	const id = (person: Person) => users.get(person)?.id ?? "";
	await db.insert(tables.userOrganization).values([
		{ userId: id("owner"), organizationId, role: OrganizationRole.OWNER },
		{ userId: id("admin"), organizationId, role: OrganizationRole.ADMIN },
		{
			userId: id("developer"),
			organizationId,
			role: OrganizationRole.DEVELOPER,
		},
		{ userId: id("viewer"), organizationId, role: OrganizationRole.VIEWER },
		{
			userId: id("outsider"),
			organizationId: otherOrganizationId,
			role: OrganizationRole.OWNER,
		},
	]);
	const [project] = await db
		.insert(tables.project)
		.values({
			organizationId,
			name: `blocked-${key}`,
			deploymentUrl: `blocked-${key}.example.test`,
		})
		.returning();
	projectId = project.id;
});

afterAll(async () => {
	vi.unstubAllEnvs();
	setEmailProvider(null);
	await db
		.delete(tables.emailSuppression)
		.where(like(tables.emailSuppression.email, `%${key}%`));
	await db
		.delete(tables.emailSuppressionLift)
		.where(like(tables.emailSuppressionLift.email, `%${key}%`));
	await db
		.delete(tables.organization)
		.where(
			inArray(tables.organization.id, [organizationId, otherOrganizationId]),
		);
	for (const { id } of users.values()) {
		await db.delete(tables.user).where(eq(tables.user.id, id));
	}
});

describe("lifting a block as an organization", () => {
	test.each(["owner", "admin"] as const)("%s lifts a bounce", async (role) => {
		const email = await blocked();
		const response = await lift(role, email.toUpperCase());
		expect(response).toMatchObject({
			status: 200,
			body: {
				lift: {
					email,
					projectId,
					reason: "bounce",
					detail: "550 5.1.1 user unknown",
					liftedBy: users.get(role)?.email,
					admin: false,
					viaToken: true,
				},
			},
		});
		expect(await row(email)).toBeUndefined();
	});

	test.each(["developer", "viewer"] as const)(
		"a %s's token is refused and lists no lifts, but sees the block",
		async (role) => {
			const email = await blocked();
			expect((await lift(role, email)).status).toBe(403);
			expect(await row(email)).toBeDefined();
			expect(
				(await call(role, "GET", `/orgs/${organizationId}/email/blocked/lifts`))
					.status,
			).toBe(403);
			const list = await call(
				role,
				"GET",
				`/orgs/${organizationId}/email/deliverability`,
			);
			expect(list).toMatchObject({
				status: 200,
				body: {
					blocked: {
						addresses: expect.arrayContaining([
							expect.objectContaining({ email }),
						]),
					},
				},
			});
		},
	);

	test("another organization gets 404 here and the not-blocked answer at home", async () => {
		const email = await blocked();
		expect((await lift("outsider", email)).status).toBe(404);
		const foreign = await lift("outsider", email, otherOrganizationId);
		const unknown = await lift(
			"outsider",
			`nobody-${key}@example.net`,
			otherOrganizationId,
		);
		expect(foreign).toEqual(unknown);
		expect(foreign).toEqual({
			status: 404,
			body: {
				error: true,
				status: 404,
				code: "not_blocked",
				message: "This address is not blocked.",
			},
		});
		expect(await row(email)).toBeDefined();
	});

	test("complaints and manual blocks point to support", async () => {
		for (const reason of [
			EmailSuppressionReason.COMPLAINT,
			EmailSuppressionReason.MANUAL,
		]) {
			const email = await blocked(reason);
			const response = await lift("owner", email);
			expect(response).toMatchObject({
				status: 403,
				body: { code: "lift_not_allowed" },
			});
			expect(response.body.message).toContain("support");
			expect(await row(email)).toBeDefined();
		}
	});

	test("a second bounce answers from when it can be lifted, as does the list", async () => {
		const email = await blocked();
		await lift("owner", email);
		await db.insert(tables.emailMessage).values({
			organizationId,
			purpose: EmailPurpose.WORKER,
			fromAddress: "noreply@example.com",
			toAddress: email,
			subject: "Hi",
			status: EmailMessageStatus.BOUNCED,
		});
		const [again] = await db
			.insert(tables.emailSuppression)
			.values({ email, reason: EmailSuppressionReason.BOUNCE })
			.returning();
		const availableAt = new Date(
			again.createdAt.getTime() + 7 * 24 * 60 * 60 * 1000,
		).toISOString();
		expect(await lift("owner", email)).toMatchObject({
			status: 409,
			body: { code: "lift_not_yet", availableAt },
		});
		const list = await call(
			"owner",
			"GET",
			`/orgs/${organizationId}/email/deliverability`,
		);
		expect(list.body).toMatchObject({
			blocked: {
				addresses: expect.arrayContaining([
					expect.objectContaining({
						email,
						lift: { status: "waiting", availableAt },
					}),
				]),
			},
		});
	});

	test("a failing provider is a clear error that changes nothing", async () => {
		const email = await blocked();
		removeSuppression.mockRejectedValueOnce(new Error(`denied: ${email}`));
		const response = await lift("owner", email);
		expect(response).toMatchObject({
			status: 502,
			body: { code: "lift_failed" },
		});
		expect(JSON.stringify(response.body)).not.toContain(email);
		expect(await row(email)).toBeDefined();
		expect((await lift("owner", email)).status).toBe(200);
	});

	test("filters blocks and lifts by project", async () => {
		const without = await blocked(EmailSuppressionReason.BOUNCE, null);
		const within = await blocked();
		const path = `/orgs/${organizationId}/email`;
		const list = await call(
			"viewer",
			"GET",
			`${path}/deliverability?projectId=${projectId}&blockedLimit=100`,
		);
		expect(JSON.stringify(list.body)).toContain(within);
		expect(JSON.stringify(list.body)).not.toContain(without);
		await lift("owner", without);
		await lift("owner", within);
		const all = await call("owner", "GET", `${path}/blocked/lifts?limit=2`);
		expect(all.body).toMatchObject({
			lifts: [{ email: within }, { email: without, projectId: null }],
		});
		const filtered = await call(
			"owner",
			"GET",
			`${path}/blocked/lifts?projectId=${projectId}`,
		);
		expect(JSON.stringify(filtered.body)).toContain(within);
		expect(JSON.stringify(filtered.body)).not.toContain(without);
	});
});

describe("Ploy's admins", () => {
	test("find and lift any block; nobody else can", async () => {
		const email = await blocked(EmailSuppressionReason.COMPLAINT);
		const search = { email: email.toUpperCase() };
		const body = { email, organizationId };
		expect(
			(await call("owner", "POST", "/admin/email/blocked/search", search))
				.status,
		).toBe(403);
		expect(
			(await call("owner", "POST", "/admin/email/blocked/lift", body)).status,
		).toBe(403);
		expect(
			await call("ploy", "POST", "/admin/email/blocked/search", search),
		).toMatchObject({
			status: 200,
			body: {
				blocks: [{ email, organizationId, reason: "complaint", bounces: 0 }],
				lifts: [],
			},
		});
		// The platform-wide block is another one, and there is none.
		expect(
			(
				await call("ploy", "POST", "/admin/email/blocked/lift", {
					email,
					organizationId: null,
				})
			).status,
		).toBe(404);
		expect(
			await call("ploy", "POST", "/admin/email/blocked/lift", body),
		).toMatchObject({
			status: 200,
			body: { lift: { admin: true, userEmail: ADMIN_EMAIL } },
		});
		expect(await row(email)).toBeUndefined();

		// The organization sees that support did it, but not who.
		const lifts = await call(
			"owner",
			"GET",
			`/orgs/${organizationId}/email/blocked/lifts?limit=1`,
		);
		expect(lifts.body).toMatchObject({
			lifts: [{ email, admin: true, liftedBy: null }],
		});
		expect(JSON.stringify(lifts.body)).not.toContain(ADMIN_EMAIL);
	});
});
