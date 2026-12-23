import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	nativeTokenHash,
	pkceChallenge,
} from "@/services/native-oauth-policy.js";
import {
	createRegisteredNativeClient,
	mutateRegisteredNativeClient,
	resolveNativeClient,
} from "@/services/native-oauth-registry.js";
import {
	exchangeNativeCode,
	issueNativeCode,
	nativeUserinfo,
	refreshNativeToken,
} from "@/services/native-oauth.js";
import { prepareNativeOAuthTestDatabase } from "@/services/native-oauth.test-support.js";

import { db, OrganizationRole, sql, tables } from "@meetploy/db";

import { nativeOauthClients } from "./oauth-native-clients.js";
import { nativeOauth } from "./oauth-native.js";

import type { ServerTypes } from "@/vars.js";

const browser = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("../auth/config.js", () => ({ apiAuth: { api: browser } }));
const suffix = randomUUID();
const users = ["owner", "admin", "member", "viewer", "outsider", "foreign"].map(
	(role) => ({
		id: `registry-${role}-${suffix}`,
		email: `${role}-${suffix}@example.test`,
		name: role,
		emailVerified: false,
		image: null,
		createdAt: new Date(),
		updatedAt: new Date(),
	}),
);
const [owner, admin, member, viewer, outsider, foreign] = users;
const orgId = `registry-org-${suffix}`;
const foreignOrg = `registry-other-${suffix}`;
const oldConfig = process.env.NATIVE_OAUTH_CLIENTS;
const verifier = "v".repeat(43);
const redirectUri = "http://127.0.0.1:49152/callback";
const scope = "openid profile email phantom";
const state = "state-12345678901234567890";
let counter = 0;
const app = new OpenAPIHono<ServerTypes>();
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);
app.use("*", async (c, next) => {
	const user = users.find((entry) => entry.id === c.req.header("x-test-user"));
	if (user) {
		c.set("user", user);
	}
	await next();
});
app.route("/orgs", nativeOauthClients);
app.route("/oauth/native", nativeOauth);

async function request(
	method: string,
	path: string,
	user = owner,
	body?: unknown,
) {
	return await app.request(`/orgs/${orgId}/oauth/native/clients${path}`, {
		method,
		headers: {
			"x-test-user": user.id,
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}
async function client(publicLogin = false) {
	const created = await createRegisteredNativeClient(owner.id, orgId, {
		name: `desktop-${counter++}`,
		redirectUris: ["http://127.0.0.1/callback"],
		scopes: scope.split(" "),
	});
	return publicLogin
		? await mutateRegisteredNativeClient(
				owner.id,
				orgId,
				created.clientId,
				"update",
				created.clientId,
				{ allowPublicLogin: true },
			)
		: created;
}
function authorize(clientId: string, requestedScope = scope) {
	return `/oauth/native/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, state, scope: requestedScope, code_challenge: pkceChallenge(verifier)!, code_challenge_method: "S256" })}`;
}
async function consentPage(
	clientId: string,
	user = owner,
	requestedScope = scope,
) {
	browser.getSession.mockResolvedValue({ user, session: { id: user.id } });
	const response = await app.request(authorize(clientId, requestedScope));
	if (response.status === 200) {
		expect(response.headers.get("referrer-policy")).toBe("same-origin");
		expect(response.headers.get("content-security-policy")).toBe(
			`default-src 'none'; form-action 'self' ${new URL(redirectUri).origin}; frame-ancestors 'none'; base-uri 'none'`,
		);
	}
	const html = await response.text();
	const ticket = /name="consent" value="([^"]+)"/.exec(html)?.[1];
	return { response, html, ticket };
}
async function approve(
	ticket: string,
	user = owner,
	action = "approve",
	origin = "http://localhost:4002",
) {
	browser.getSession.mockResolvedValue({ user, session: { id: user.id } });
	return await app.request("/oauth/native/authorize", {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Origin: origin,
			Cookie: "browser-session=test",
		},
		body: new URLSearchParams({ consent: ticket, action }),
	});
}
async function grant(clientId: string, user = owner) {
	const page = await consentPage(clientId, user);
	expect(page.response.status).toBe(200);
	const response = await approve(page.ticket!, user);
	expect(response.status).toBe(302);
	const callback = new URL(response.headers.get("location")!);
	expect(callback.searchParams.get("state")).toBe(state);
	const result = await exchangeNativeCode({
		clientId,
		code: callback.searchParams.get("code")!,
		redirectUri,
		codeVerifier: verifier,
	});
	expect(result).not.toBeNull();
	return result!;
}

const testSession = (id: string) => ({
	id,
	userId: id,
	token: id,
	expiresAt: new Date(Date.now() + 3_600_000),
});

beforeAll(async () => {
	await prepareNativeOAuthTestDatabase();
	await db.insert(tables.user).values(users);
	await db
		.insert(tables.session)
		.values(users.map(({ id }) => testSession(id)));
	await db.insert(tables.organization).values([
		{ id: orgId, name: "<script>untrusted organization</script>" },
		{ id: foreignOrg, name: "Other" },
	]);
	await db.insert(tables.userOrganization).values([
		{ userId: owner.id, organizationId: orgId, role: OrganizationRole.OWNER },
		{ userId: admin.id, organizationId: orgId, role: OrganizationRole.ADMIN },
		{
			userId: member.id,
			organizationId: orgId,
			role: OrganizationRole.DEVELOPER,
		},
		{ userId: viewer.id, organizationId: orgId, role: OrganizationRole.VIEWER },
		{
			userId: foreign.id,
			organizationId: foreignOrg,
			role: OrganizationRole.OWNER,
		},
	]);
});
beforeEach(() => {
	browser.getSession.mockReset().mockResolvedValue(null);
	process.env.NATIVE_OAUTH_CLIENTS = "[]";
});
afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(sql`${tables.organization.id} IN (${orgId}, ${foreignOrg})`);
	for (const user of users) {
		await db.delete(tables.user).where(sql`${tables.user.id} = ${user.id}`);
	}
	if (oldConfig === undefined) {
		delete process.env.NATIVE_OAUTH_CLIENTS;
	} else {
		process.env.NATIVE_OAUTH_CLIENTS = oldConfig;
	}
});

describe("persistent native OAuth ownership and policy", () => {
	it("persists globally unique org-owned IDs and private-by-default policy", async () => {
		const response = await request("POST", "", owner, {
			name: `api-${counter++}`,
			redirectUris: ["http://127.0.0.1/callback"],
			scopes: ["openid", "phantom"],
		});
		expect(response.status).toBe(201);
		const body = (await response.json()) as {
			client: {
				clientId: string;
				allowPublicLogin: boolean;
				organizationId: string;
			};
		};
		expect(body.client.clientId).toBe(`org_${orgId}_api-${counter - 1}`);
		expect(body.client.allowPublicLogin).toBe(false);
		expect(body.client.organizationId).toBe(orgId);
		expect(
			(await request("GET", `/${body.client.clientId}`, admin)).status,
		).toBe(200);
		expect((await request("GET", "", owner)).status).toBe(200);
	});
	it("rejects audience/owner injection and reserved environment IDs", async () => {
		const input = {
			name: `reserved-${counter++}`,
			redirectUris: ["http://127.0.0.1/callback"],
			scopes: ["openid"],
		};
		expect(
			(
				await request("POST", "", owner, {
					...input,
					clientId: "suneiro-desktop",
				})
			).status,
		).toBe(400);
		expect(
			(
				await request("POST", "", owner, {
					...input,
					organizationId: foreignOrg,
				})
			).status,
		).toBe(400);
		process.env.NATIVE_OAUTH_CLIENTS = JSON.stringify([
			{
				clientId: `org_${orgId}_${input.name}`,
				redirectUris: input.redirectUris,
				scopes: input.scopes,
			},
		]);
		expect((await request("POST", "", owner, input)).status).toBe(409);
	});
	it("blocks members/viewers/non-members for every management read and mutation", async () => {
		const created = await client();
		for (const user of [member, viewer, outsider, foreign]) {
			for (const [method, path, body] of [
				["GET", "", undefined],
				["GET", `/${created.clientId}`, undefined],
				[
					"POST",
					"",
					{
						name: "forbidden",
						redirectUris: ["http://127.0.0.1/callback"],
						scopes: ["openid"],
					},
				],
				[
					"PATCH",
					`/${created.clientId}`,
					{ confirm: created.clientId, allowPublicLogin: true },
				],
				["POST", `/${created.clientId}/revoke`, { confirm: created.clientId }],
				[
					"DELETE",
					`/${created.clientId}`,
					{ confirm: created.clientId, confirmation: "DELETE" },
				],
			] as const) {
				expect([403, 404]).toContain(
					(await request(method, path, user, body)).status,
				);
			}
		}
	});
	it("requires exact confirmation and prevents cross-org mutation", async () => {
		const created = await client();
		expect(
			(
				await request("PATCH", `/${created.clientId}`, owner, {
					confirm: "wrong",
					allowPublicLogin: true,
				})
			).status,
		).toBe(400);
		expect(
			(
				await request("DELETE", `/${created.clientId}`, owner, {
					confirm: created.clientId,
				})
			).status,
		).toBe(400);
		const cross = await app.request(
			`/orgs/${foreignOrg}/oauth/native/clients/${created.clientId}`,
			{
				method: "PATCH",
				headers: {
					"x-test-user": foreign.id,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					confirm: created.clientId,
					allowPublicLogin: true,
				}),
			},
		);
		expect(cross.status).toBe(404);
	});
	it("revision changes permanently invalidate old access/refresh/code even when policy is restored", async () => {
		const created = await client();
		const first = await grant(created.clientId);
		const code = await issueNativeCode({
			userId: owner.id,
			clientId: created.clientId,
			redirectUri,
			codeChallenge: pkceChallenge(verifier)!,
			scope,
		});
		await mutateRegisteredNativeClient(
			owner.id,
			orgId,
			created.clientId,
			"update",
			created.clientId,
			{ scopes: ["openid"] },
		);
		expect(await nativeUserinfo(first.access_token)).toBeNull();
		expect(
			await refreshNativeToken(created.clientId, first.refresh_token),
		).toBeNull();
		expect(
			await exchangeNativeCode({
				clientId: created.clientId,
				code,
				redirectUri,
				codeVerifier: verifier,
			}),
		).toBeNull();
		await mutateRegisteredNativeClient(
			owner.id,
			orgId,
			created.clientId,
			"update",
			created.clientId,
			{ scopes: scope.split(" ") },
		);
		expect(await nativeUserinfo(first.access_token)).toBeNull();
		expect(
			await nativeUserinfo((await grant(created.clientId)).access_token),
		).not.toBeNull();
	});
	it("retains permanent ID tombstones and isolates revocation to the owning client", async () => {
		const first = await client();
		const second = await client();
		const a = await grant(first.clientId);
		const b = await grant(second.clientId);
		expect(
			(
				await request("POST", `/${first.clientId}/revoke`, admin, {
					confirm: first.clientId,
				})
			).status,
		).toBe(200);
		expect(await nativeUserinfo(a.access_token)).toBeNull();
		expect(await nativeUserinfo(b.access_token)).not.toBeNull();
		expect(
			(
				await request("DELETE", `/${first.clientId}`, owner, {
					confirm: first.clientId,
					confirmation: "DELETE",
				})
			).status,
		).toBe(200);
		expect(
			(
				await request("POST", "", owner, {
					name: first.name,
					redirectUris: first.redirectUris,
					scopes: first.scopes,
				})
			).status,
		).toBe(409);
		expect(await resolveNativeClient(first.clientId)).toBeUndefined();
	});
});

describe("explicit public identity consent", () => {
	it("private apps deny outsiders, public apps consent explicitly without creating membership", async () => {
		const created = await client();
		expect(
			(await consentPage(created.clientId, outsider)).response.status,
		).toBe(403);
		await mutateRegisteredNativeClient(
			owner.id,
			orgId,
			created.clientId,
			"update",
			created.clientId,
			{ allowPublicLogin: true },
		);
		const first = await grant(created.clientId, outsider);
		const identity = await nativeUserinfo(first.access_token);
		expect(identity).toMatchObject({
			sub: outsider.id,
			aud: created.clientId,
			client_id: created.clientId,
			scope,
		});
		expect(identity).not.toHaveProperty("organizationId");
		expect(
			await db.query.userOrganization.findFirst({
				where: { userId: outsider.id, organizationId: orgId },
			}),
		).toBeUndefined();
		expect(
			await db.query.session.findFirst({
				where: { token: first.access_token },
			}),
		).toBeUndefined();
	});
	it("shows escaped app/org/scope/redirect and secure browser headers before issuance", async () => {
		const created = await client(true);
		const unsafe = "<script>alert(1)</script>";
		await mutateRegisteredNativeClient(
			owner.id,
			orgId,
			created.clientId,
			"update",
			created.clientId,
			{ scopes: ["openid", unsafe] },
		);
		const page = await consentPage(
			created.clientId,
			outsider,
			`openid ${unsafe}`,
		);
		expect(page.response.status).toBe(200);
		expect(page.response.headers.get("location")).toBeNull();
		expect(page.response.headers.get("content-security-policy")).toContain(
			"frame-ancestors 'none'",
		);
		expect(page.response.headers.get("x-frame-options")).toBe("DENY");
		expect(page.html).not.toContain("<script>");
		expect(page.html).toContain("&lt;script&gt;");
		expect(page.html).toContain(created.clientId);
		expect(page.html).toContain(redirectUri);
		const stored = await db.query.nativeOauthConsent.findFirst({
			where: { tokenHash: nativeTokenHash(page.ticket!) },
		});
		expect(stored).not.toHaveProperty("token");
		expect(stored?.registrationRevision).toBeGreaterThan(0);
	});
	it("rejects cross-origin, absent-origin, wrong-user and unauthenticated approval without consuming a valid ticket", async () => {
		const created = await client(true);
		const page = await consentPage(created.clientId, outsider);
		expect(
			(await approve(page.ticket!, outsider, "approve", "https://evil.example"))
				.status,
		).toBe(403);
		expect((await approve(page.ticket!, outsider, "approve", "")).status).toBe(
			403,
		);
		expect((await approve(page.ticket!, owner)).status).toBe(400);
		browser.getSession.mockResolvedValue(null);
		expect(
			(
				await app.request("/oauth/native/authorize", {
					method: "POST",
					headers: {
						Origin: "http://localhost:4002",
						"Content-Type": "application/x-www-form-urlencoded",
					},
					body: new URLSearchParams({
						consent: page.ticket!,
						action: "approve",
					}),
				})
			).status,
		).toBe(401);
		expect((await approve(page.ticket!, outsider)).status).toBe(302);
	});
	it("consumes consent once under concurrent approval and denial sends only access_denied", async () => {
		const created = await client(true);
		const page = await consentPage(created.clientId, outsider);
		const results = await Promise.all(
			Array.from({ length: 6 }, () => approve(page.ticket!, outsider)),
		);
		expect(results.filter((response) => response.status === 302)).toHaveLength(
			1,
		);
		const next = await consentPage(created.clientId, outsider);
		const denied = await approve(next.ticket!, outsider, "deny");
		const callback = new URL(denied.headers.get("location")!);
		expect(callback.searchParams.get("error")).toBe("access_denied");
		expect(callback.searchParams.get("state")).toBe(state);
		expect(callback.searchParams.has("code")).toBe(false);
	});
	it("sends no code when the session ended before the consent", async () => {
		const created = await client(true);
		const page = await consentPage(created.clientId, outsider);
		await db
			.delete(tables.session)
			.where(sql`${tables.session.id} = ${outsider.id}`);

		const response = await approve(page.ticket!, outsider);

		expect(response.status).toBe(401);
		expect(response.headers.get("location")).toBeNull();
		await db.insert(tables.session).values(testSession(outsider.id));
	});

	it("rejects expired or policy-stale consent and disables external identities when public login is revoked", async () => {
		const created = await client(true);
		const expired = await consentPage(created.clientId, outsider);
		await db
			.update(tables.nativeOauthConsent)
			.set({ expiresAt: new Date() })
			.where(
				sql`${tables.nativeOauthConsent.tokenHash} = ${nativeTokenHash(expired.ticket!)}`,
			);
		expect((await approve(expired.ticket!, outsider)).status).toBe(400);
		const first = await grant(created.clientId, outsider);
		const stale = await consentPage(created.clientId, outsider);
		await mutateRegisteredNativeClient(
			owner.id,
			orgId,
			created.clientId,
			"update",
			created.clientId,
			{ allowPublicLogin: false },
		);
		expect((await approve(stale.ticket!, outsider)).status).toBe(400);
		expect(await nativeUserinfo(first.access_token)).toBeNull();
		expect(
			await refreshNativeToken(created.clientId, first.refresh_token),
		).toBeNull();
	});
});

it("rejects unauthenticated registry reads and atomically reserves a client ID under creation races", async () => {
	expect(
		(await app.request(`/orgs/${orgId}/oauth/native/clients`)).status,
	).toBe(401);
	const body = {
		name: `race-${counter++}`,
		redirectUris: ["http://127.0.0.1/callback"],
		scopes: ["openid", "phantom"],
	};
	const results = await Promise.all(
		Array.from({ length: 6 }, () => request("POST", "", owner, body)),
	);
	expect(results.filter((response) => response.status === 201)).toHaveLength(1);
	expect(results.filter((response) => response.status === 409)).toHaveLength(5);
});

it("does not allow approval racing policy revocation to leave a usable code", async () => {
	const created = await client(true);
	const page = await consentPage(created.clientId, outsider);
	const [approval] = await Promise.all([
		approve(page.ticket!, outsider),
		mutateRegisteredNativeClient(
			owner.id,
			orgId,
			created.clientId,
			"revoke",
			created.clientId,
		),
	]);
	if (approval.status === 302) {
		const callback = new URL(approval.headers.get("location")!);
		expect(
			await exchangeNativeCode({
				clientId: created.clientId,
				code: callback.searchParams.get("code")!,
				redirectUri,
				codeVerifier: verifier,
			}),
		).toBeNull();
	} else {
		expect(approval.status).toBe(400);
	}
});

it("rejects stale revision codes inserted after policy invalidation and never revives them", async () => {
	const created = await client();
	await mutateRegisteredNativeClient(
		owner.id,
		orgId,
		created.clientId,
		"revoke",
		created.clientId,
	);
	const code = `late-code-${randomUUID()}`;
	await db.insert(tables.nativeOauthCode).values({
		userId: owner.id,
		clientId: created.clientId,
		registrationRevision: created.revision,
		codeHash: nativeTokenHash(code),
		redirectUri,
		codeChallenge: pkceChallenge(verifier)!,
		scope,
		expiresAt: new Date(Date.now() + 60000),
	});
	expect(
		await exchangeNativeCode({
			clientId: created.clientId,
			code,
			redirectUri,
			codeVerifier: verifier,
		}),
	).toBeNull();
});

it("private app identity authorization follows current membership without granting management privileges", async () => {
	const created = await client();
	const first = await grant(created.clientId, member);
	expect(await nativeUserinfo(first.access_token)).not.toBeNull();
	await db
		.delete(tables.userOrganization)
		.where(
			sql`${tables.userOrganization.userId} = ${member.id} AND ${tables.userOrganization.organizationId} = ${orgId}`,
		);
	expect(await nativeUserinfo(first.access_token)).toBeNull();
	expect(
		await refreshNativeToken(created.clientId, first.refresh_token),
	).toBeNull();
	await db.insert(tables.userOrganization).values({
		userId: member.id,
		organizationId: orgId,
		role: OrganizationRole.DEVELOPER,
	});
});

it("rejects consent that expires while waiting for the registration policy lock", async () => {
	const created = await client(true);
	const page = await consentPage(created.clientId, outsider);
	await db
		.update(tables.nativeOauthConsent)
		.set({ expiresAt: new Date(Date.now() + 1000) })
		.where(
			sql`${tables.nativeOauthConsent.tokenHash} = ${nativeTokenHash(page.ticket!)}`,
		);
	let release!: () => void;
	let locked!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const acquired = new Promise<void>((resolve) => {
		locked = resolve;
	});
	const locker = db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT client_id FROM ${tables.nativeOauthClient} WHERE client_id = ${created.clientId} FOR UPDATE`,
		);
		locked();
		await released;
	});
	await acquired;
	const pending = approve(page.ticket!, outsider);
	await new Promise((resolve) => setTimeout(resolve, 1200));
	release();
	await locker;
	expect((await pending).status).toBe(400);
});
async function browserConsentOriginProtection() {
	const created = await client(true);
	const page = await consentPage(created.clientId, outsider);
	expect(page.response.headers.get("referrer-policy")).toBe("same-origin");
	const rejected = await approve(page.ticket!, outsider, "approve", "null");
	expect(rejected.status).toBe(403);
	expect(rejected.headers.get("referrer-policy")).toBe("no-referrer");
	const accepted = await approve(page.ticket!, outsider);
	expect(accepted.status).toBe(302);
	expect(accepted.headers.get("referrer-policy")).toBe("no-referrer");
}

it(
	"preserves same-origin browser POST while null-Origin and callback responses remain protected",
	browserConsentOriginProtection,
);

it("pins the consent form redirect to the validated callback origin without interpolating its path", async () => {
	const created = await client();
	for (const redirect of [
		"http://127.0.0.1:49153/callback",
		"https://desktop.example.test/return;form-action'ignored",
	]) {
		if (redirect.startsWith("https:")) {
			await mutateRegisteredNativeClient(
				owner.id,
				orgId,
				created.clientId,
				"update",
				created.clientId,
				{ redirectUris: [redirect] },
			);
		}
		const query = new URL(authorize(created.clientId), "http://localhost:4002");
		query.searchParams.set("redirect_uri", redirect);
		browser.getSession.mockResolvedValue({
			user: owner,
			session: { id: owner.id },
		});
		const response = await app.request(query.pathname + query.search);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-security-policy")).toBe(
			`default-src 'none'; form-action 'self' ${new URL(redirect).origin}; frame-ancestors 'none'; base-uri 'none'`,
		);
		expect(response.headers.get("content-security-policy")).not.toContain("*");
		expect(response.headers.get("content-security-policy")).not.toContain(
			"49152",
		);
		expect(response.headers.get("content-security-policy")).not.toContain(
			"return;",
		);
	}
});

it("rejects callback hosts that would introduce CSP wildcards, delimiters or quotes before issuing consent", async () => {
	const created = await client();
	for (const redirect of [
		"https://*.public-synthetic.example/callback",
		"https://desktop.example.test;sandbox/callback",
		"https://desktop.example.test'/callback",
	]) {
		await mutateRegisteredNativeClient(
			owner.id,
			orgId,
			created.clientId,
			"update",
			created.clientId,
			{ redirectUris: [redirect] },
		);
		const query = new URL(authorize(created.clientId), "http://localhost:4002");
		query.searchParams.set("redirect_uri", redirect);
		browser.getSession.mockResolvedValue({
			user: owner,
			session: { id: owner.id },
		});
		const response = await app.request(query.pathname + query.search);
		expect(response.status).toBe(400);
		expect(response.headers.get("content-security-policy")).toBeNull();
		expect(await response.json()).toEqual({ error: "invalid_request" });
		expect(
			await db.query.nativeOauthConsent.findFirst({
				where: { clientId: created.clientId },
			}),
		).toBeUndefined();
	}
});
