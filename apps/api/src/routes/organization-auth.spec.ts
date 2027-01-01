import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	AuthProvider,
	db,
	EmailDomainKind,
	EmailDomainStatus,
	eq,
	OrganizationRole,
	sql,
	tables,
} from "@meetploy/db";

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
		name: "Auth settings test user",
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

interface AuthBindingBody {
	authBinding: {
		previewsEnabled: boolean;
		passwordEnabled: boolean;
		passkeyEnabled: boolean;
		magicLinkEnabled: boolean;
		emailCodeEnabled: boolean;
		hooksEnabled: boolean;
		signInRecordsEnabled: boolean;
		blockAbusiveIps: boolean;
		blockDisposableEmails: boolean;
		blockedEmailDomains: string[];
		allowedSignupEmails: string[];
		emailTemplates: Record<string, Record<string, string>> | null;
		displayName: string | null;
		sessionExpiry: number;
		sessionUpdateAge: number;
		sessionMaxLifetime: number | null;
		sessionCookieCacheMaxAge: number;
		providers: {
			provider: string;
			enabled: boolean;
			clientId: string;
			hasClientSecret: boolean;
		}[];
	};
}

describe("organization auth binding settings", () => {
	const key = crypto.randomUUID();
	let ownerId: string;
	let adminId: string;
	let developerId: string;
	let outsiderId: string;
	let organizationId: string;
	let otherOrganizationId: string;
	let authBindingId: string;
	let verifiedDomainId: string;
	let pendingDomainId: string;
	let foreignDomainId: string;
	let receiveOnlyDomainId: string;

	const patch = (userId: string, body: unknown) =>
		testApp.request(`/orgs/${organizationId}/auth-bindings/${authBindingId}`, {
			method: "PATCH",
			headers: { "x-test-user-id": userId, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});

	beforeAll(async () => {
		const [owner, admin, developer, outsider] = await db
			.insert(tables.user)
			.values([
				{ email: `auth-owner-${key}@example.com` },
				{ email: `auth-admin-${key}@example.com` },
				{ email: `auth-dev-${key}@example.com` },
				{ email: `auth-outsider-${key}@example.com` },
			])
			.returning();
		ownerId = owner.id;
		adminId = admin.id;
		developerId = developer.id;
		outsiderId = outsider.id;

		const [org] = await db
			.insert(tables.organization)
			.values({ name: `Auth ${key}` })
			.returning();
		organizationId = org.id;
		await db.insert(tables.userOrganization).values([
			{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
			{ userId: adminId, organizationId, role: OrganizationRole.ADMIN },
			{ userId: developerId, organizationId, role: OrganizationRole.DEVELOPER },
		]);

		const [project] = await db
			.insert(tables.project)
			.values({
				name: `Auth ${key}`,
				organizationId,
				deploymentUrl: `auth-${key}`,
			})
			.returning();
		const [database] = await db
			.insert(tables.database)
			.values({ name: `auth_${key}`, organizationId, region: "us-central1" })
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
		expect(binding.requireEmailVerification).toBe(true);

		const [other] = await db
			.insert(tables.organization)
			.values({ name: `Auth other ${key}` })
			.returning();
		otherOrganizationId = other.id;
		await db.insert(tables.userOrganization).values({
			userId: outsiderId,
			organizationId: otherOrganizationId,
			role: OrganizationRole.OWNER,
		});
		const [verified, pending, foreign, receiveOnly] = await db
			.insert(tables.emailDomain)
			.values([
				{
					organizationId,
					domain: `mail.verified-${key}.example.com`,
					kind: EmailDomainKind.CUSTOM,
					status: EmailDomainStatus.VERIFIED,
				},
				{
					organizationId,
					domain: `mail.pending-${key}.example.com`,
					kind: EmailDomainKind.CUSTOM,
				},
				{
					organizationId: otherOrganizationId,
					domain: `mail.foreign-${key}.example.com`,
					kind: EmailDomainKind.CUSTOM,
					status: EmailDomainStatus.VERIFIED,
				},
				{
					organizationId,
					domain: `in.receive-only-${key}.example.com`,
					kind: EmailDomainKind.CUSTOM,
					receiveOnlyStatus: EmailDomainStatus.VERIFIED,
				},
			])
			.returning();
		verifiedDomainId = verified.id;
		pendingDomainId = pending.id;
		foreignDomainId = foreign.id;
		receiveOnlyDomainId = receiveOnly.id;

		const [otherProject] = await db
			.insert(tables.project)
			.values({
				name: `Auth other ${key}`,
				organizationId: otherOrganizationId,
				deploymentUrl: `auth-other-${key}`,
			})
			.returning();
		await db.insert(tables.customDomain).values([
			{
				projectId: project.id,
				domain: `app.cd-${key}.example.com`,
				branch: "main",
				verified: true,
			},
			{
				projectId: project.id,
				domain: `app.pending-cd-${key}.example.com`,
				branch: "main",
			},
			{
				projectId: project.id,
				domain: `app.shared-${key}.example.com`,
				branch: "main",
				verified: true,
			},
			{
				projectId: otherProject.id,
				domain: `shop.shared-${key}.example.com`,
				branch: "main",
				verified: true,
			},
		]);
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, otherOrganizationId));
		for (const userId of [ownerId, adminId, developerId, outsiderId]) {
			await db.delete(tables.user).where(eq(tables.user.id, userId));
		}
	});

	test("admins enable a provider; the secret is encrypted and never returned", async () => {
		const response = await patch(adminId, {
			passkeyEnabled: true,
			sessionExpiry: 86400,
			providers: {
				github: {
					enabled: true,
					clientId: "gh-client",
					clientSecret: "gh-secret-value",
				},
			},
		});
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).not.toContain("gh-secret-value");
		const { authBinding } = JSON.parse(text) as AuthBindingBody;
		expect(authBinding).toMatchObject({
			passwordEnabled: true,
			passkeyEnabled: true,
			sessionExpiry: 86400,
			sessionUpdateAge: 43200,
		});
		expect(authBinding.providers.find((p) => p.provider === "github")).toEqual({
			provider: "github",
			enabled: true,
			clientId: "gh-client",
			hasClientSecret: true,
			teamId: null,
			keyId: null,
			scopes: [],
			supportsCustomScopes: true,
			identityScopes: ["read:user", "user:email"],
			audiences: [],
			authorizedParties: [],
			requireNonce: false,
		});

		const raw = await db.execute<{ client_secret: string }>(
			sql`SELECT client_secret FROM project_auth_provider WHERE auth_binding_id = ${authBindingId}`,
		);
		expect(raw.rows[0]?.client_secret).toMatch(/^ploy:v1:/);
	});

	test("saves native sign-in settings and the access token lifetime", async () => {
		const response = await patch(adminId, {
			accessTokenTtl: 900,
			providers: {
				google: {
					enabled: true,
					clientId: "web-client",
					clientSecret: "google-secret",
					audiences: ["other-client", "other-client"],
					authorizedParties: ["ios-client"],
					requireNonce: true,
				},
			},
		});
		expect(response.status).toBe(200);
		const { authBinding } = (await response.json()) as AuthBindingBody & {
			authBinding: { accessTokenTtl: number };
		};
		expect(authBinding.accessTokenTtl).toBe(900);
		expect(
			authBinding.providers.find((p) => p.provider === "google"),
		).toMatchObject({
			audiences: ["other-client"],
			authorizedParties: ["ios-client"],
			requireNonce: true,
		});

		const appleParties = await patch(adminId, {
			providers: { apple: { authorizedParties: ["ios-client"] } },
		});
		expect(appleParties.status).toBe(400);
		const shortTtl = await patch(adminId, { accessTokenTtl: 60 });
		expect(shortTtl.status).toBe(400);

		// Later tests rely on Google not counting as a sign-in method.
		const off = await patch(adminId, {
			providers: { google: { enabled: false } },
		});
		expect(off.status).toBe(200);
	});

	test("keeps a saved secret when only toggling", async () => {
		const off = await patch(adminId, {
			providers: { github: { enabled: false } },
		});
		expect(off.status).toBe(200);
		const on = await patch(adminId, {
			providers: { github: { enabled: true } },
		});
		expect(on.status).toBe(200);
		const row = await db.query.projectAuthProvider.findFirst({
			where: { authBindingId, provider: AuthProvider.GITHUB },
		});
		expect(row?.clientSecret).toBe("gh-secret-value");
	});

	test("saves extra provider scopes without duplicates or identity scopes", async () => {
		const response = await patch(adminId, {
			providers: {
				github: { scopes: ["repo", "read:user", "repo", "read:org"] },
			},
		});
		expect(response.status).toBe(200);
		const { authBinding } = (await response.json()) as AuthBindingBody;
		expect(
			authBinding.providers.find((p) => p.provider === "github"),
		).toMatchObject({ enabled: true, scopes: ["repo", "read:org"] });

		await patch(adminId, { providers: { github: { enabled: true } } });
		const row = await db.query.projectAuthProvider.findFirst({
			where: { authBindingId, provider: AuthProvider.GITHUB },
		});
		expect(row?.scopes).toEqual(["repo", "read:org"]);

		const cleared = await patch(adminId, {
			providers: { github: { scopes: [] } },
		});
		const body = (await cleared.json()) as AuthBindingBody;
		expect(
			body.authBinding.providers.find((p) => p.provider === "github"),
		).toMatchObject({ scopes: [] });
	});

	test("rejects malformed scopes and scopes for Apple", async () => {
		for (const providers of [
			{ github: { scopes: ["repo user"] } },
			{ github: { scopes: ['repo"'] } },
			{ google: { scopes: Array.from({ length: 51 }, (_, i) => `s${i}`) } },
			{ apple: { scopes: ["repo"] } },
		]) {
			const response = await patch(adminId, { providers });
			expect(response.status, JSON.stringify(providers)).toBe(400);
		}
	});

	test("developers cannot change provider scopes", async () => {
		const response = await patch(developerId, {
			providers: { github: { scopes: ["repo"] } },
		});
		expect(response.status).toBe(403);
	});

	test("rejects enabling Apple without its team and key IDs", async () => {
		const response = await patch(adminId, {
			providers: {
				apple: {
					enabled: true,
					clientId: "com.example.web",
					clientSecret: "k",
				},
			},
		});
		expect(response.status).toBe(400);
	});

	test("requires at least one sign-in method", async () => {
		const response = await patch(adminId, {
			passwordEnabled: false,
			passkeyEnabled: false,
			magicLinkEnabled: false,
			providers: { github: { enabled: false } },
		});
		expect(response.status).toBe(400);
	});

	test("saves session refresh settings that fit the session lifetime", async () => {
		const saved = await patch(adminId, {
			sessionExpiry: 7 * 86400,
			sessionUpdateAge: 3600,
			sessionMaxLifetime: 30 * 86400,
			sessionCookieCacheMaxAge: 300,
		});
		expect(saved.status).toBe(200);
		expect(((await saved.json()) as AuthBindingBody).authBinding).toMatchObject(
			{
				sessionExpiry: 7 * 86400,
				sessionUpdateAge: 3600,
				sessionMaxLifetime: 30 * 86400,
				sessionCookieCacheMaxAge: 300,
			},
		);

		expect((await patch(adminId, { sessionUpdateAge: 7 * 86400 })).status).toBe(
			400,
		);
		expect((await patch(adminId, { sessionUpdateAge: 8 * 86400 })).status).toBe(
			400,
		);
		expect((await patch(adminId, { sessionExpiry: 31 * 86400 })).status).toBe(
			400,
		);
		expect(
			(await patch(adminId, { sessionCookieCacheMaxAge: 3600 })).status,
		).toBe(400);
		expect((await patch(developerId, { sessionUpdateAge: 0 })).status).toBe(
			403,
		);

		const fixed = await patch(adminId, {
			sessionUpdateAge: 0,
			sessionMaxLifetime: null,
			sessionCookieCacheMaxAge: 0,
		});
		expect(fixed.status).toBe(200);
		expect(((await fixed.json()) as AuthBindingBody).authBinding).toMatchObject(
			{ sessionUpdateAge: 0, sessionMaxLifetime: null },
		);
	});

	test("saves the magic link toggle, which counts as a sign-in method", async () => {
		const magicOnly = await patch(adminId, {
			passwordEnabled: false,
			passkeyEnabled: false,
			magicLinkEnabled: true,
			providers: { github: { enabled: false } },
		});
		expect(magicOnly.status).toBe(200);
		expect(
			((await magicOnly.json()) as AuthBindingBody).authBinding,
		).toMatchObject({
			passwordEnabled: false,
			passkeyEnabled: false,
			magicLinkEnabled: true,
		});

		const lastMethod = await patch(adminId, { magicLinkEnabled: false });
		expect(lastMethod.status).toBe(400);

		const restored = await patch(adminId, {
			passwordEnabled: true,
			passkeyEnabled: true,
			magicLinkEnabled: false,
			providers: { github: { enabled: true } },
		});
		expect(restored.status).toBe(200);
		expect(
			((await restored.json()) as AuthBindingBody).authBinding,
		).toMatchObject({ magicLinkEnabled: false });
	});

	test("saves the email code toggle, which counts as a sign-in method", async () => {
		const codeOnly = await patch(adminId, {
			passwordEnabled: false,
			passkeyEnabled: false,
			magicLinkEnabled: false,
			emailCodeEnabled: true,
			providers: { github: { enabled: false } },
		});
		expect(codeOnly.status).toBe(200);
		expect(
			((await codeOnly.json()) as AuthBindingBody).authBinding,
		).toMatchObject({ emailCodeEnabled: true, magicLinkEnabled: false });

		const lastMethod = await patch(adminId, { emailCodeEnabled: false });
		expect(lastMethod.status).toBe(400);

		const restored = await patch(adminId, {
			passwordEnabled: true,
			passkeyEnabled: true,
			emailCodeEnabled: false,
			providers: { github: { enabled: true } },
		});
		expect(restored.status).toBe(200);
		expect(
			((await restored.json()) as AuthBindingBody).authBinding,
		).toMatchObject({ emailCodeEnabled: false });
	});

	test("lets only owners and admins turn auth hooks on and off", async () => {
		const denied = await patch(developerId, { hooksEnabled: true });
		expect(denied.status).toBe(403);

		const enabled = await patch(adminId, { hooksEnabled: true });
		expect(enabled.status).toBe(200);
		expect(
			((await enabled.json()) as AuthBindingBody).authBinding,
		).toMatchObject({ hooksEnabled: true });

		const disabled = await patch(ownerId, { hooksEnabled: false });
		expect(
			((await disabled.json()) as AuthBindingBody).authBinding,
		).toMatchObject({ hooksEnabled: false });
	});

	test("screens sign-ups by default and saves the screening settings", async () => {
		const initial = await patch(ownerId, {});
		expect(
			((await initial.json()) as AuthBindingBody).authBinding,
		).toMatchObject({
			blockAbusiveIps: true,
			blockDisposableEmails: true,
			blockedEmailDomains: [],
			allowedSignupEmails: [],
		});

		const saved = await patch(adminId, {
			blockAbusiveIps: false,
			blockedEmailDomains: [" B.example ", "@a.example", "b.example"],
		});
		expect(saved.status).toBe(200);
		expect(((await saved.json()) as AuthBindingBody).authBinding).toMatchObject(
			{
				blockAbusiveIps: false,
				blockedEmailDomains: ["a.example", "b.example"],
			},
		);

		const invalid = await patch(adminId, {
			blockedEmailDomains: ["not a domain"],
		});
		expect(invalid.status).toBe(400);

		const denied = await patch(developerId, { blockedEmailDomains: [] });
		expect(denied.status).toBe(403);

		const allowed = await patch(adminId, {
			allowedSignupEmails: [
				" Jane@Example.com ",
				"@Corp.Example",
				"jane@example.com",
			],
		});
		expect(
			((await allowed.json()) as AuthBindingBody).authBinding,
		).toMatchObject({
			allowedSignupEmails: ["@corp.example", "jane@example.com"],
		});
		expect(
			(await patch(adminId, { allowedSignupEmails: ["nope"] })).status,
		).toBe(400);

		const cleared = await patch(ownerId, {
			blockAbusiveIps: true,
			blockedEmailDomains: [],
			allowedSignupEmails: [],
		});
		expect(
			((await cleared.json()) as AuthBindingBody).authBinding,
		).toMatchObject({
			blockAbusiveIps: true,
			blockedEmailDomains: [],
			allowedSignupEmails: [],
		});
	});

	test("keeps sign-in records only when turned on, and deletes them on confirmation", async () => {
		const enabled = async (response: Response) =>
			((await response.json()) as AuthBindingBody).authBinding
				.signInRecordsEnabled;
		const binding = await db.query.projectAuthBinding.findFirst({
			where: { id: authBindingId },
		});
		const stores = () =>
			db.query.authSignInRecordStore.findMany({
				where: { projectId: binding!.projectId },
			});
		expect(await enabled(await patch(ownerId, {}))).toBe(false);
		expect(await stores()).toEqual([]);
		expect(
			(await patch(developerId, { signInRecordsEnabled: true })).status,
		).toBe(403);

		expect(
			await enabled(await patch(adminId, { signInRecordsEnabled: true })),
		).toBe(true);
		expect(await stores()).toHaveLength(1);
		// Saving other settings changes nothing.
		expect(await enabled(await patch(adminId, { requireName: false }))).toBe(
			true,
		);

		expect((await patch(adminId, { signInRecordsEnabled: false })).status).toBe(
			400,
		);
		expect(
			await enabled(
				await patch(adminId, {
					signInRecordsEnabled: false,
					signInRecordsConfirmation: "DELETE",
				}),
			),
		).toBe(false);
		const [store] = await stores();
		expect(store.nextCleanupAt.getTime()).toBeLessThan(Date.now() + 61_000);
	});

	test("saves email templates, dropping empty fields, and resets them", async () => {
		const response = await patch(adminId, {
			emailTemplates: {
				magic_link: {
					subject: "  Sign in to {{app_name}} ",
					heading: "",
					body: "Hello {{email}}",
					buttonLabel: null,
				},
				reset_password: { subject: "" },
			},
		});
		expect(response.status).toBe(200);
		expect(
			((await response.json()) as AuthBindingBody).authBinding.emailTemplates,
		).toEqual({
			magic_link: {
				subject: "Sign in to {{app_name}}",
				body: "Hello {{email}}",
			},
		});

		const untouched = await patch(adminId, { allowSignups: true });
		expect(
			((await untouched.json()) as AuthBindingBody).authBinding.emailTemplates,
		).toMatchObject({ magic_link: { body: "Hello {{email}}" } });

		const reset = await patch(adminId, { emailTemplates: null });
		expect(reset.status).toBe(200);
		expect(
			((await reset.json()) as AuthBindingBody).authBinding.emailTemplates,
		).toBeNull();
	});

	test("validates email template lengths and kinds", async () => {
		for (const emailTemplates of [
			{ magic_link: { subject: "a".repeat(201) } },
			{ magic_link: { heading: "a".repeat(201) } },
			{ magic_link: { body: "a".repeat(2001) } },
			{ magic_link: { buttonLabel: "a".repeat(51) } },
			{ welcome: { subject: "Hi" } },
		]) {
			const response = await patch(adminId, { emailTemplates });
			expect(response.status).toBe(400);
		}
		const atLimit = await patch(adminId, {
			emailTemplates: {
				email_code: {
					subject: "a".repeat(200),
					heading: "a".repeat(200),
					body: "a".repeat(2000),
					buttonLabel: "a".repeat(50),
				},
			},
		});
		expect(atLimit.status).toBe(200);
		await patch(adminId, { emailTemplates: null });
	});

	test("previews an email with unsaved overrides, escaped", async () => {
		const response = await testApp.request(
			`/orgs/${organizationId}/auth-bindings/${authBindingId}/email-preview`,
			{
				method: "POST",
				headers: {
					"x-test-user-id": developerId,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					kind: "email_code",
					template: { subject: "Code {{code}}", body: "<b>{{email}}</b>" },
				}),
			},
		);
		expect(response.status).toBe(200);
		const preview = (await response.json()) as {
			subject: string;
			html: string;
			text: string;
		};
		expect(preview.subject).toBe("Code 123456");
		expect(preview.html).toContain("&lt;b&gt;jane@example.com&lt;/b&gt;");
		expect(preview.html).toContain(">123456</p>");

		const invalid = await testApp.request(
			`/orgs/${organizationId}/auth-bindings/${authBindingId}/email-preview`,
			{
				method: "POST",
				headers: {
					"x-test-user-id": developerId,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ kind: "welcome" }),
			},
		);
		expect(invalid.status).toBe(400);
	});

	test("saves the display name, trimmed, and keeps it without the field", async () => {
		for (const userId of [ownerId, adminId]) {
			const saved = await patch(userId, { displayName: "  Acme & Söhne 🚀 " });
			expect(saved.status).toBe(200);
			expect(
				((await saved.json()) as AuthBindingBody).authBinding.displayName,
			).toBe("Acme & Söhne 🚀");

			const oldClient = await patch(userId, { requireName: false });
			expect(
				((await oldClient.json()) as AuthBindingBody).authBinding.displayName,
			).toBe("Acme & Söhne 🚀");

			for (const empty of [null, "", "  "]) {
				await patch(userId, { displayName: "Acme" });
				const cleared = await patch(userId, { displayName: empty });
				expect(cleared.status).toBe(200);
				expect(
					((await cleared.json()) as AuthBindingBody).authBinding.displayName,
				).toBeNull();
			}
		}
	});

	test("refuses display names that are not a plain name", async () => {
		await patch(adminId, { displayName: "Acme" });
		for (const displayName of [
			"a".repeat(61),
			"Acme\nShop",
			"Acme\u0000",
			"Ac\u200bme",
			"Acme \u202eemca",
			"Acme \ud83d",
			"<b>Acme</b>",
			"Acme @ home",
			"https://acme",
			"{{link}}",
			"www.acme",
			"acme.example/login",
			"Acme.com",
		]) {
			const response = await patch(adminId, { displayName });
			expect(response.status, JSON.stringify(displayName)).toBe(400);
			expect(await response.text()).toMatch(/^The display name /);
		}
		expect((await patch(adminId, { displayName: 7 })).status).toBe(400);
		const kept = await patch(adminId, {});
		expect(
			((await kept.json()) as AuthBindingBody).authBinding.displayName,
		).toBe("Acme");
		await patch(adminId, { displayName: null });
	});

	test("names what a display name cannot contain", async () => {
		await patch(adminId, { displayName: "Acme" });
		const markup =
			"The display name cannot contain <, >, @, =?, \\, ://, {{ or }}";
		const link =
			"The display name cannot look like a web address or phone number, because mail programs turn those into links. Write Example instead of example.com";
		for (const [displayName, error] of [
			["=?utf-8?q?Acme?=", markup],
			["Acme \\ Shop", markup],
			["＜Acme＞", markup],
			["Ａｃｍｅ．ｃｏｍ", link],
			["acme。com", link],
			["tel:911", link],
			["030/1234567", link],
			["０３０／１２３４５６７", link],
			["+49 30 1234567", link],
		]) {
			const response = await patch(adminId, { displayName });
			expect(response.status, displayName).toBe(400);
			expect(await response.text(), displayName).toBe(error);
		}
		const kept = await patch(adminId, {});
		expect(
			((await kept.json()) as AuthBindingBody).authBinding.displayName,
		).toBe("Acme");
		await patch(adminId, { displayName: null });
	});

	test("saves ordinary display names as typed", async () => {
		for (const displayName of [
			"Hotel:Nord",
			"Profile:One",
			"Season 2025/2026",
			"Ａｃｍｅ",
		]) {
			const saved = await patch(adminId, { displayName });
			expect(saved.status, displayName).toBe(200);
			expect(
				((await saved.json()) as AuthBindingBody).authBinding.displayName,
			).toBe(displayName);
		}
		await patch(adminId, { displayName: null });
	});

	test("only owners and admins of the organization set the display name", async () => {
		expect((await patch(developerId, { displayName: "Acme" })).status).toBe(
			403,
		);
		expect((await patch(outsiderId, { displayName: "Acme" })).status).toBe(403);
		const foreign = await testApp.request(
			`/orgs/${otherOrganizationId}/auth-bindings/${authBindingId}`,
			{
				method: "PATCH",
				headers: {
					"x-test-user-id": outsiderId,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ displayName: "Acme" }),
			},
		);
		expect(foreign.status).toBe(404);
		const kept = await patch(adminId, {});
		expect(
			((await kept.json()) as AuthBindingBody).authBinding.displayName,
		).toBeNull();
	});

	test("previews emails with the display name, else the project name", async () => {
		const preview = async () => {
			const response = await testApp.request(
				`/orgs/${organizationId}/auth-bindings/${authBindingId}/email-preview`,
				{
					method: "POST",
					headers: {
						"x-test-user-id": developerId,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						kind: "verify_email",
						template: { heading: "Hi from {{app_name}}" },
					}),
				},
			);
			expect(response.status).toBe(200);
			return (await response.json()) as { subject: string; text: string };
		};
		const before = await preview();
		expect(before.subject).toBe(`Verify your email for Auth ${key}`);
		expect(before.text).toContain(`Hi from Auth ${key}\n`);

		await patch(adminId, { displayName: "Acme" });
		const after = await preview();
		expect(after.subject).toBe("Verify your email for Acme");
		expect(after.text).toContain("Hi from Acme\n");
		expect(after.text).not.toContain(key);
		await patch(adminId, { displayName: null });
	});

	test("saves the auth email sender settings", async () => {
		const response = await patch(adminId, {
			requireEmailVerification: true,
			emailDomainId: verifiedDomainId,
			emailFromLocalPart: "hello.team",
			emailFromName: "Acme Support",
		});
		expect(response.status).toBe(200);
		const { authBinding } = (await response.json()) as {
			authBinding: Record<string, unknown>;
		};
		expect(authBinding).toMatchObject({
			requireEmailVerification: true,
			emailDomainId: verifiedDomainId,
			emailFromLocalPart: "hello.team",
			emailFromName: "Acme Support",
		});

		const optOut = await patch(adminId, { requireEmailVerification: false });
		expect(optOut.status).toBe(200);
		expect(
			((await optOut.json()) as { authBinding: Record<string, unknown> })
				.authBinding.requireEmailVerification,
		).toBe(false);

		const sameBrowser = await patch(adminId, {
			verificationLinkSameBrowser: true,
		});
		expect(sameBrowser.status).toBe(200);
		expect(
			(await patch(adminId, { verificationLinkSameBrowser: "yes" })).status,
		).toBe(400);

		const reset = await patch(adminId, {
			emailDomainId: null,
			emailFromName: null,
		});
		expect(reset.status).toBe(200);
		expect(
			((await reset.json()) as { authBinding: Record<string, unknown> })
				.authBinding,
		).toMatchObject({
			emailDomainId: null,
			emailFromName: null,
			requireEmailVerification: false,
			verificationLinkSameBrowser: true,
		});
	});

	test("rejects sending domains that are unverified or of another organization", async () => {
		for (const emailDomainId of [
			pendingDomainId,
			foreignDomainId,
			receiveOnlyDomainId,
			"does-not-exist",
		]) {
			const response = await patch(adminId, { emailDomainId });
			expect(response.status).toBe(400);
		}
	});

	test("validates the from address parts", async () => {
		for (const body of [
			{ emailFromLocalPart: "" },
			{ emailFromLocalPart: "a".repeat(65) },
			{ emailFromLocalPart: "no reply" },
			{ emailFromLocalPart: "a..b" },
			{ emailFromLocalPart: "x@evil.com" },
			{ emailFromName: "Acme\r\nBcc: victim@example.com" },
			{ emailFromName: "a".repeat(101) },
		]) {
			const response = await patch(adminId, body);
			expect(response.status).toBe(400);
		}
	});

	test("developers cannot change auth settings", async () => {
		const response = await patch(developerId, { passwordEnabled: false });
		expect(response.status).toBe(403);
	});

	test("previews use production auth by default", async () => {
		const response = await testApp.request(
			`/orgs/${organizationId}/auth-bindings`,
			{ headers: { "x-test-user-id": developerId } },
		);
		expect(response.status).toBe(200);
		const { authBindings } = (await response.json()) as {
			authBindings: (AuthBindingBody["authBinding"] & { id: string })[];
		};
		expect(authBindings.find((b) => b.id === authBindingId)).toMatchObject({
			previewsEnabled: true,
		});
	});

	test("owners and admins turn preview auth off and on", async () => {
		for (const userId of [ownerId, adminId]) {
			const off = await patch(userId, { previewsEnabled: false });
			expect(off.status).toBe(200);
			expect(
				((await off.json()) as AuthBindingBody).authBinding.previewsEnabled,
			).toBe(false);
			const row = await db.query.projectAuthBinding.findFirst({
				where: { id: authBindingId },
			});
			expect(row?.previewsEnabled).toBe(false);

			const on = await patch(userId, { previewsEnabled: true });
			expect(on.status).toBe(200);
			expect(
				((await on.json()) as AuthBindingBody).authBinding.previewsEnabled,
			).toBe(true);
		}
	});

	test("offers the project's verified custom domains and their parents", async () => {
		const response = await testApp.request(
			`/orgs/${organizationId}/auth-bindings`,
			{ headers: { "x-test-user-id": developerId } },
		);
		const { authBindings } = (await response.json()) as {
			authBindings: { id: string; cookieDomainOptions: string[] }[];
		};
		const options = authBindings.find(
			(b) => b.id === authBindingId,
		)?.cookieDomainOptions;
		expect(options).toEqual(
			expect.arrayContaining([
				`cd-${key}.example.com`,
				`app.cd-${key}.example.com`,
			]),
		);
		expect(options).not.toContain(`pending-cd-${key}.example.com`);
	});

	test("shares sessions across a verified custom domain's parent", async () => {
		const response = await patch(adminId, {
			cookieDomain: `.CD-${key}.Example.com`,
		});
		expect(response.status).toBe(200);
		const row = await db.query.projectAuthBinding.findFirst({
			where: { id: authBindingId },
		});
		expect(row?.cookieDomain).toBe(`cd-${key}.example.com`);

		const off = await patch(adminId, { cookieDomain: null });
		expect(off.status).toBe(200);
		const cleared = await db.query.projectAuthBinding.findFirst({
			where: { id: authBindingId },
		});
		expect(cleared?.cookieDomain).toBeNull();
	});

	test("rejects cookie domains the project does not own", async () => {
		for (const cookieDomain of [
			"com",
			"co.uk",
			"ploy.app",
			"shop.ploy.app",
			"acme.ploy.email",
			"127.0.0.1",
			"evil.com",
			`pending-cd-${key}.example.com`,
			`shared-${key}.example.com`,
		]) {
			const response = await patch(adminId, { cookieDomain });
			expect(response.status, cookieDomain).toBe(400);
		}
	});

	test("developers cannot change the cookie domain", async () => {
		const response = await patch(developerId, {
			cookieDomain: `cd-${key}.example.com`,
		});
		expect(response.status).toBe(403);
	});

	test("developers cannot change preview auth", async () => {
		const response = await patch(developerId, { previewsEnabled: false });
		expect(response.status).toBe(403);
		const row = await db.query.projectAuthBinding.findFirst({
			where: { id: authBindingId },
		});
		expect(row?.previewsEnabled).toBe(true);
	});
});
