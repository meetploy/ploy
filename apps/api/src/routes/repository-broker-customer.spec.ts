import {
	createHash,
	createHmac,
	generateKeyPairSync,
	randomBytes,
	randomInt,
	randomUUID,
} from "node:crypto";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { cleanupCustomerConsents } from "@/services/repository-broker-customer.js";
import {
	cleanupRepositoryLeases,
	configureBroker,
} from "@/services/repository-broker.js";

import { db, OrganizationRole, sql, tables } from "@meetploy/db";

import { createRepositoryBrokerRoutes } from "./repository-broker.js";

const suffix = randomUUID();
const ORIGIN = "http://localhost:4002";
const ISSUER = "https://accounts.customer.example";
const CONFIRM_URL = `${ISSUER}/repositories/confirm`;
const orgId = `customer-org-${suffix}`;
const projectId = `customer-project-${suffix}`;
const otherProjectId = `other-project-${suffix}`;
const adminId = `customer-admin-${suffix}`;
const serviceSecret = randomBytes(32).toString("base64url");
const clientSecret = randomBytes(20).toString("hex");
const webhookSecret = randomBytes(20).toString("hex");
const base = randomInt(1_000_000_000, 1_500_000_000);
const APP_ID = String(base);
const PLATFORM_APP_ID = String(base + 1);
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const appConfig = {
	projectId,
	name: "Fixture Cloud",
	issuer: ISSUER,
	confirmUrl: CONFIRM_URL,
	appId: APP_ID,
	slug: "fixture-cloud",
	clientId: "Iv23fixtureclient",
	privateKeyEnv: "REPOSITORY_BROKER_APP_FIXTURE_PRIVATE_KEY",
	clientSecretEnv: "REPOSITORY_BROKER_APP_FIXTURE_CLIENT_SECRET",
	webhookSecretEnv: "REPOSITORY_BROKER_APP_FIXTURE_WEBHOOK_SECRET",
};
const alice = {
	subject: randomUUID(),
	tenantId: `tenant-a-${suffix}`,
	email: "alice@example.test",
	github: base + 10,
};
const mallory = {
	subject: randomUUID(),
	tenantId: `tenant-m-${suffix}`,
	email: "mallory@example.test",
	github: base + 11,
};
type Customer = typeof alice;

interface FakeRepository {
	id: number;
	installation: number;
	fullName: string;
	access: Record<number, "read" | "write">;
}
/** GitHub as the broker sees it: only what is listed here is true. */
function fakeGitHub() {
	const aliceInstallation = base + 100;
	const malloryInstallation = base + 101;
	const state = {
		installations: new Map([
			[aliceInstallation, { appId: Number(APP_ID), suspended: false }],
			[malloryInstallation, { appId: Number(APP_ID), suspended: false }],
		]),
		repositories: [
			{
				id: base + 200,
				installation: aliceInstallation,
				fullName: "alice/private",
				access: { [alice.github]: "write" },
			},
			{
				id: base + 201,
				installation: aliceInstallation,
				fullName: "alice/read-only",
				access: { [alice.github]: "read" },
			},
			{
				// Alice's organization installed the App on it, Alice cannot see it.
				id: base + 202,
				installation: aliceInstallation,
				fullName: "alice/secret",
				access: { [mallory.github]: "write" },
			},
			{
				id: base + 203,
				installation: malloryInstallation,
				fullName: "mallory/private",
				access: { [mallory.github]: "write" },
			},
		] as FakeRepository[],
		codes: new Map<string, { user: number; challenge: string }>(),
		userTokens: new Map<string, number>(),
		tokens: new Map<
			string,
			{ repository: number; permissions: Record<string, string> }
		>(),
		minted: [] as {
			installation: number;
			issuer: string;
			body: { repository_ids: number[]; permissions: Record<string, string> };
		}[],
		revoked: [] as string[],
		/** User tokens the App ended itself. */
		endedUserTokens: [] as string[],
		userRevocation: "up" as "up" | "down",
		/** Lets a test make GitHub answer with a broader token than requested. */
		widen: (scope: Record<string, unknown>) => scope,
	};
	const login = (id: number) =>
		id === alice.github ? "alice-gh" : "mallory-gh";
	const reply = (body: unknown, status = 200) =>
		Response.json(body, { status });
	const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const token = (
			new Headers(init?.headers).get("authorization") ?? ""
		).replace("Bearer ", "");
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		if (url.href === "https://github.com/login/oauth/access_token") {
			const code = state.codes.get(body.code);
			state.codes.delete(body.code);
			if (
				!code ||
				body.client_id !== appConfig.clientId ||
				body.client_secret !== clientSecret ||
				body.redirect_uri !== `${ORIGIN}/repository-broker/customer/callback` ||
				createHash("sha256").update(body.code_verifier).digest("base64url") !==
					code.challenge
			) {
				return reply({ error: "bad_verification_code" });
			}
			const access_token = `ghu_${randomUUID()}`;
			state.userTokens.set(access_token, code.user);
			return reply({ access_token, token_type: "bearer", expires_in: 28800 });
		}
		if (url.origin !== "https://api.github.com") {
			throw new Error(`Unexpected request to ${url.origin}`);
		}
		if (
			url.pathname === `/applications/${appConfig.clientId}/token` &&
			init?.method === "DELETE"
		) {
			const basic = Buffer.from(`${appConfig.clientId}:${clientSecret}`);
			if (token !== `Basic ${basic.toString("base64")}`) {
				return reply({}, 401);
			}
			if (state.userRevocation === "down") {
				return reply({}, 502);
			}
			const known = state.userTokens.delete(body.access_token);
			state.endedUserTokens.push(body.access_token);
			return known ? new Response(null, { status: 204 }) : reply({}, 404);
		}
		const mint = /^\/app\/installations\/([0-9]+)\/access_tokens$/.exec(
			url.pathname,
		);
		if (mint) {
			const installation = Number(mint[1]);
			const issuer = JSON.parse(
				Buffer.from(token.split(".")[1], "base64url").toString(),
			).iss;
			state.minted.push({ installation, issuer, body });
			const known = state.installations.get(installation);
			if (!known || String(known.appId) !== issuer) {
				return reply({}, 404);
			}
			if (known.suspended) {
				return reply({}, 403);
			}
			const repository = state.repositories.find(
				(r) =>
					r.id === body.repository_ids[0] && r.installation === installation,
			);
			if (!repository) {
				return reply({}, 422);
			}
			const minted = `ghs_${randomUUID()}`;
			state.tokens.set(minted, {
				repository: repository.id,
				permissions: body.permissions,
			});
			return reply(
				state.widen({
					token: minted,
					expires_at: new Date(Date.now() + 3_600_000).toISOString(),
					permissions: body.permissions,
					repository_selection: "selected",
					repositories: [{ id: repository.id }],
				}),
				201,
			);
		}
		if (url.pathname === "/installation/token" && init?.method === "DELETE") {
			state.revoked.push(token);
			return new Response(null, {
				status: state.tokens.delete(token) ? 204 : 401,
			});
		}
		const user = state.userTokens.get(token);
		if (user !== undefined) {
			if (url.pathname === "/user") {
				return reply({ id: user, login: login(user) });
			}
			const visible = state.repositories.filter((r) => r.access[user]);
			if (url.pathname === "/user/installations") {
				return reply({
					installations: [...state.installations]
						.filter(([id]) => visible.some((r) => r.installation === id))
						.map(([id, i]) => ({
							id,
							app_id: i.appId,
							suspended_at: i.suspended ? new Date().toISOString() : null,
						})),
				});
			}
			const listed = /^\/user\/installations\/([0-9]+)\/repositories$/.exec(
				url.pathname,
			);
			const repositories = visible.filter(
				(r) => r.installation === Number(listed?.[1]),
			);
			return listed
				? reply({
						total_count: repositories.length,
						repositories: repositories.map((r) => ({
							id: r.id,
							full_name: r.fullName,
							private: true,
							default_branch: "main",
							permissions: { pull: true, push: r.access[user] === "write" },
						})),
					})
				: reply({}, 404);
		}
		const scope = state.tokens.get(token);
		const target = state.repositories.find((r) => r.id === scope?.repository);
		if (!scope || !target) {
			return reply({}, 401);
		}
		const path = `/repos/${target.fullName}`;
		if (url.pathname === path) {
			return reply({
				id: target.id,
				full_name: target.fullName,
				default_branch: "main",
			});
		}
		const member = new RegExp(
			`^${path}/collaborators/([^/]+)/permission$`,
		).exec(url.pathname);
		if (member) {
			const id = member[1] === "alice-gh" ? alice.github : mallory.github;
			return reply({
				permission: target.access[id] ?? "none",
				user: { id },
			});
		}
		if (url.pathname === `${path}/branches`) {
			return reply([{ name: "main", commit: { sha: "a".repeat(40) } }]);
		}
		return reply({}, 404);
	};
	return { state, fetcher, aliceInstallation, malloryInstallation };
}
let github: ReturnType<typeof fakeGitHub> = fakeGitHub();
let brokerId: string;
let readOnly = false;
const { publicRoutes } = createRepositoryBrokerRoutes({
	nativeUserinfo: async () => null,
	browserUser: async () => null,
	registration: async () => ({
		organizationId: orgId,
		revision: 1,
		deletedAt: null,
	}),
});

async function service(
	path: string,
	body: unknown,
	secret = serviceSecret,
	method = "POST",
) {
	return await publicRoutes.request(`/${brokerId}${path}`, {
		method,
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${secret}`,
		},
		body: method === "POST" ? JSON.stringify(body) : undefined,
	});
}
const identity = (customer: Customer) => ({
	issuer: ISSUER,
	subject: customer.subject,
});
function consentRequest(customer: Customer) {
	return {
		tenantId: customer.tenantId,
		identity: identity(customer),
		account: { email: customer.email, emailVerified: true },
		confirmUrl: CONFIRM_URL,
		permissions: readOnly ? ["read"] : ["read", "publish"],
		ttlSeconds: 3600,
		consentTtlSeconds: 1800,
	};
}
async function start(customer: Customer) {
	const response = await service(
		"/customer-consents",
		consentRequest(customer),
	);
	expect(response.status).toBe(200);
	const consent = (await response.json()) as {
		consentId: string;
		consentUrl: string;
	};
	return {
		id: consent.consentId,
		ticket: new URL(consent.consentUrl).searchParams.get("ticket")!,
	};
}
/** A browser: keeps cookies, follows nothing on its own. */
function browser() {
	let cookie = "";
	const request = async (path: string, form?: Record<string, string>) => {
		const response = await publicRoutes.request(path, {
			method: form ? "POST" : "GET",
			headers: {
				...(cookie ? { Cookie: cookie } : {}),
				...(form
					? {
							Origin: ORIGIN,
							"Content-Type": "application/x-www-form-urlencoded",
						}
					: {}),
			},
			body: form ? new URLSearchParams(form).toString() : undefined,
		});
		const set = response.headers.get("set-cookie");
		if (set) {
			cookie = set.split(";")[0];
		}
		return response;
	};
	return {
		get: async (path: string) => await request(path),
		post: async (path: string, form: Record<string, string>) =>
			await request(path, form),
		cookie: () => cookie,
	};
}
type Browser = ReturnType<typeof browser>;
/** The GitHub user approves on github.com; GitHub answers with a code for the callback. */
function approveOnGitHub(location: string, user: number) {
	const url = new URL(location);
	expect(url.origin + url.pathname).toBe(
		"https://github.com/login/oauth/authorize",
	);
	const code = randomUUID();
	github.state.codes.set(code, {
		user,
		challenge: url.searchParams.get("code_challenge")!,
	});
	return `/customer/callback?${new URLSearchParams({ code, state: url.searchParams.get("state")! }).toString()}`;
}
async function claim(
	b: Browser,
	consent: { id: string; ticket: string },
	email: string,
) {
	return await b.post(`/consent/${consent.id}`, {
		ticket: consent.ticket,
		email,
	});
}
async function signedIn(customer: Customer, githubUser = customer.github) {
	const consent = await start(customer);
	const b = browser();
	const claimed = await claim(b, consent, customer.email);
	expect(claimed.status).toBe(303);
	const callback = await b.get(
		approveOnGitHub(claimed.headers.get("location")!, githubUser),
	);
	expect(callback.status).toBe(303);
	expect(callback.headers.get("location")).toBe(
		`/repository-broker/consent/${consent.id}`,
	);
	return { consent, b };
}
async function choose(b: Browser, id: string, repositoryId: number) {
	return await b.post(`/consent/${id}`, {
		repositoryId: String(repositoryId),
		confirmation: "ALLOW",
	});
}
/** Approves on Ploy's page and returns the code the browser takes to the service. */
async function approved(customer = alice, repositoryId = base + 200) {
	const { consent, b } = await signedIn(customer);
	const response = await choose(b, consent.id, repositoryId);
	expect(response.status).toBe(303);
	const location = new URL(response.headers.get("location")!);
	expect(location.origin + location.pathname).toBe(CONFIRM_URL);
	return { consent, b, code: location.searchParams.get("code")! };
}
async function confirm(customer: Customer, code: string) {
	return await service("/customer-consents/confirm", {
		identity: identity(customer),
		code,
	});
}
async function grantOf(id: string) {
	return await db.query.repositoryBrokerGrant.findFirst({ where: { id } });
}
async function status(customer: Customer, consentId: string) {
	return await service("/customer-consents/status", {
		tenantId: customer.tenantId,
		identity: identity(customer),
		consentId,
	});
}
async function connected(customer = alice, repositoryId = base + 200) {
	const { consent, code } = await approved(customer, repositoryId);
	expect((await confirm(customer, code)).status).toBe(200);
	const result = (await (await status(customer, consent.id)).json()) as {
		status: string;
		selection: { binding: Record<string, unknown> };
	};
	expect(result.status).toBe("active");
	const { url: _url, ...binding } = result.selection.binding;
	return binding;
}
function lease(
	binding: Record<string, unknown>,
	operation: "read" | "push" | "pr" = "read",
	command: Record<string, unknown> = {},
) {
	return {
		...binding,
		taskId: randomUUID(),
		revision: "a".repeat(40),
		operation,
		ttlSeconds: 60,
		...(operation === "read"
			? {}
			: {
					command: {
						operation,
						commandId: randomUUID(),
						expectedRevision: "a".repeat(40),
						expectedContentHash: "b".repeat(64),
						confirm: true,
						branch: "phantom/task-1",
						...(operation === "pr" ? { base: "main", title: "Fixture" } : {}),
						...command,
					},
				}),
	};
}
async function webhook(
	event: string,
	payload: unknown,
	secret = webhookSecret,
) {
	const body = JSON.stringify(payload);
	return await publicRoutes.request(`/customer/webhook/${projectId}`, {
		method: "POST",
		headers: {
			"X-GitHub-Event": event,
			"X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
		},
		body,
	});
}

beforeAll(async () => {
	await db.insert(tables.user).values({
		id: adminId,
		name: adminId,
		email: `${adminId}@example.test`,
		emailVerified: true,
	});
	await db
		.insert(tables.organization)
		.values({ id: orgId, name: "Customer fixture" });
	await db.insert(tables.userOrganization).values({
		userId: adminId,
		organizationId: orgId,
		role: OrganizationRole.OWNER,
	});
	await db.insert(tables.project).values({
		id: projectId,
		organizationId: orgId,
		name: "Customer service fixture",
		deploymentUrl: `https://${suffix}.example.test`,
	});
});
beforeEach(async () => {
	vi.stubEnv("API_URL", ORIGIN);
	vi.stubEnv("REPOSITORY_BROKER_ENABLED", "true");
	vi.stubEnv("GITHUB_APP_ID", PLATFORM_APP_ID);
	vi.stubEnv("GITHUB_APP_NAME", "platform-app");
	vi.stubEnv("GITHUB_APP_PRIVATE_KEY", pem);
	vi.stubEnv("REPOSITORY_BROKER_CUSTOMER_APPS", JSON.stringify([appConfig]));
	vi.stubEnv(appConfig.privateKeyEnv, pem);
	vi.stubEnv(appConfig.clientSecretEnv, clientSecret);
	vi.stubEnv(appConfig.webhookSecretEnv, webhookSecret);
	readOnly = false;
	// Also revokes what the previous test left open, against its own GitHub.

	vi.stubGlobal("fetch", vi.fn(github.fetcher));
	brokerId = (
		await configureBroker(adminId, orgId, projectId, {
			nativeClientId: `org_${orgId}_fixture`,
			nativeClientRevision: 1,
			serviceSecret,
			enabled: true,
			publishEnabled: true,
		})
	).id;
	github = fakeGitHub();
	vi.stubGlobal("fetch", vi.fn(github.fetcher));
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});
afterAll(async () => {
	if (brokerId) {
		await db
			.delete(tables.repositoryBrokerLease)
			.where(sql`${tables.repositoryBrokerLease.brokerId} = ${brokerId}`);
	}
	await db
		.delete(tables.organization)
		.where(sql`${tables.organization.id} = ${orgId}`);
	await db.delete(tables.user).where(sql`${tables.user.id} = ${adminId}`);
});

describe("customer connects a repository with GitHub", () => {
	it("binds project, customer, installation and repository without a Ploy account", async () => {
		const { consent, b } = await signedIn(alice);
		expect(await (await status(alice, consent.id)).json()).toEqual({
			status: "pending",
		});
		const page = await (await b.get(`/consent/${consent.id}`)).text();
		// Said again right above the button, not only at the top.
		const approval = page.slice(
			page.indexOf("</select>"),
			page.indexOf("Connect repository</button>"),
		);
		expect(approval).toContain(alice.email);
		expect(approval).toContain("if this is your own account");
		expect(approval).toContain("Nobody should ever ask you for this");
		expect(page).toContain("alice-gh");
		expect(page).toContain("alice/private");
		expect(page).toContain(
			"https://github.com/apps/fixture-cloud/installations/new",
		);
		const choice = await choose(b, consent.id, base + 200);
		const code = new URL(choice.headers.get("location")!).searchParams.get(
			"code",
		)!;
		expect((await confirm(alice, code)).status).toBe(200);
		expect(await (await status(alice, consent.id)).json()).toMatchObject({
			status: "active",
			selection: {
				repository: {
					id: `github_${base + 200}`,
					label: "alice/private",
					permissions: ["read", "publish"],
					visibility: "private",
				},
				binding: { tenantId: alice.tenantId, identity: identity(alice) },
			},
		});
		const grant = await db.query.repositoryBrokerGrant.findFirst({
			where: { id: consent.id },
		});
		expect(grant).toMatchObject({
			ownerUserId: null,
			customerSubject: alice.subject,
			customerGithub: {
				installationId: github.aliceInstallation,
				userId: alice.github,
				repositoryId: base + 200,
			},
		});
		// The GitHub user token and the address do not outlive the connection.
		await cleanupCustomerConsents();
		expect(
			await db.query.repositoryBrokerCustomerConsent.findFirst({
				where: { id: consent.id },
			}),
		).toMatchObject({ githubToken: null, accountEmail: null });
		expect(github.state.userTokens.size).toBe(0);
	});
	it("needs the service secret, a verified address and the configured issuer", async () => {
		const request = consentRequest(alice);
		expect(
			(await service("/customer-consents", request, "x".repeat(43))).status,
		).toBe(403);
		expect(
			(
				await service("/customer-consents", {
					...request,
					account: { email: alice.email, emailVerified: false },
				})
			).status,
		).toBe(400);
		expect(
			(
				await service("/customer-consents", {
					...request,
					identity: { issuer: ORIGIN, subject: adminId },
				})
			).status,
		).toBe(403);
	});
	it("refuses a cross-site form", async () => {
		const consent = await start(alice);
		const response = await publicRoutes.request(`/consent/${consent.id}`, {
			method: "POST",
			headers: {
				Origin: "https://evil.example",
				"Content-Type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({
				ticket: consent.ticket,
				email: alice.email,
			}).toString(),
		});
		expect(response.status).toBe(403);
	});
});

describe("consent link", () => {
	it("stops a victim who opens another customer's link", async () => {
		const consent = await start(mallory);
		const victim = browser();
		const page = await victim.get(
			`/consent/${consent.id}?ticket=${consent.ticket}`,
		);
		const text = await page.text();
		const warning = text.slice(0, text.indexOf('type="email"'));
		expect(warning).toContain("<strong>m…@e…</strong> gets access");
		expect(warning).toContain("if this is your own account");
		expect(warning).toContain("Nobody should ever ask you for this");
		expect(text).not.toContain("example.test");
		const response = await claim(victim, consent, alice.email);
		expect(response.status).toBe(403);
		expect(await response.text()).toContain("different Fixture Cloud account");
		expect(victim.cookie()).toBe("");
		expect(github.state.userTokens.size).toBe(0);
	});
	it("dies after five wrong addresses, says so, and a new link works at once", async () => {
		const consent = await start(alice);
		const guess = async () =>
			await (await claim(browser(), consent, "guess@x.test")).text();
		for (let i = 0; i < 4; i++) {
			expect(await guess()).toContain("different Fixture Cloud account");
		}
		const usedUp = "this link no longer works";
		expect(await guess()).toContain(usedUp);
		const right = await claim(browser(), consent, alice.email);
		expect(right.status).toBe(403);
		expect(await right.text()).toContain(usedUp);
		const reopened = await browser().get(
			`/consent/${consent.id}?ticket=${consent.ticket}`,
		);
		expect(reopened.status).toBe(403);
		expect(await reopened.text()).toContain("a new link works right away");
		expect(
			(await claim(browser(), await start(alice), alice.email)).status,
		).toBe(303);
	});
	it("stores the GitHub user token, the address and the PKCE verifier encrypted", async () => {
		const { consent, b } = await signedIn(alice);
		await b.post(`/consent/${consent.id}`, { github: "sign-in" });
		const stored = await db.execute<Record<string, string>>(
			sql`SELECT github_token, account_email, code_verifier FROM repository_broker_customer_consent WHERE id = ${consent.id}`,
		);
		for (const value of Object.values(stored.rows[0])) {
			expect(value).toMatch(/^ploy:v1:/);
		}
	});
	it("works once: neither a second browser nor a second approval can reuse it", async () => {
		const consent = await start(alice);
		const first = browser();
		expect((await claim(first, consent, alice.email)).status).toBe(303);
		const second = browser();
		expect((await claim(second, consent, alice.email)).status).toBe(403);
		expect(
			(await second.get(`/consent/${consent.id}?ticket=${consent.ticket}`))
				.status,
		).toBe(403);

		const { consent: used, b } = await signedIn(alice);
		const results = await Promise.all(
			Array.from(
				{ length: 4 },
				async () => await choose(b, used.id, base + 200),
			),
		);
		expect(results.filter((r) => r.status === 303)).toHaveLength(1);
	});
	it("expires, and cleanup erases what the customer left behind", async () => {
		const { consent, b } = await signedIn(alice);
		await db
			.update(tables.repositoryBrokerCustomerConsent)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(sql`${tables.repositoryBrokerCustomerConsent.id} = ${consent.id}`);
		expect((await choose(b, consent.id, base + 200)).status).toBe(403);
		await cleanupCustomerConsents();
		expect(
			await db.query.repositoryBrokerCustomerConsent.findFirst({
				where: { id: consent.id },
			}),
		).toMatchObject({ githubToken: null, accountEmail: null });
		expect(github.state.userTokens.size).toBe(0);
	});
	it("tells only its own customer about it", async () => {
		const consent = await start(alice);
		expect((await status(mallory, consent.id)).status).toBe(404);
		expect(
			(await status({ ...mallory, tenantId: alice.tenantId }, consent.id))
				.status,
		).toBe(404);
	});
});

describe("return from GitHub", () => {
	it("refuses a callback in a browser that did not start it", async () => {
		const consent = await start(mallory);
		const attacker = browser();
		const claimed = await claim(attacker, consent, mallory.email);
		const callback = approveOnGitHub(
			claimed.headers.get("location")!,
			alice.github,
		);
		expect((await browser().get(callback)).status).toBe(403);
		// Not even a victim who has an own sign-in open in this browser.
		const own = browser();
		const ownClaim = await claim(own, await start(alice), alice.email);
		const ownCallback = approveOnGitHub(
			ownClaim.headers.get("location")!,
			alice.github,
		);
		const foreignState = new URL(claimed.headers.get("location")!).searchParams;
		const mixed = new URLSearchParams(ownCallback.split("?")[1]);
		mixed.set("state", foreignState.get("state")!);
		expect(
			(await own.get(`/customer/callback?${mixed.toString()}`)).status,
		).toBe(403);
		expect(github.state.userTokens.size).toBe(0);
		expect((await status(mallory, consent.id)).status).toBe(200);
	});
	it("refuses a browser that only knows the consent ID", async () => {
		const { consent } = await signedIn(alice);
		const response = await publicRoutes.request(`/consent/${consent.id}`, {
			headers: {
				Cookie: `__Host-ploy-customer-consent=${consent.id}.${"x".repeat(43)}`,
			},
		});
		expect(response.status).toBe(403);
	});
	it("accepts the state once and never redirects to an address from the query", async () => {
		const consent = await start(alice);
		const b = browser();
		const claimed = await claim(b, consent, alice.email);
		const callback = `${approveOnGitHub(claimed.headers.get("location")!, alice.github)}&redirect_uri=https://evil.example&installation_id=${github.malloryInstallation}&setup_action=install`;
		const response = await b.get(callback);
		expect(response.headers.get("location")).toBe(
			`/repository-broker/consent/${consent.id}`,
		);
		expect((await b.get(callback)).status).toBe(403);
	});
	it("sends GitHub a fixed return address, state and a PKCE challenge", async () => {
		const consent = await start(alice);
		const claimed = await claim(browser(), consent, alice.email);
		const query = new URL(claimed.headers.get("location")!).searchParams;
		expect(query.get("redirect_uri")).toBe(
			`${ORIGIN}/repository-broker/customer/callback`,
		);
		expect(query.get("code_challenge_method")).toBe("S256");
		expect(query.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(query.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
	});
	it("offers to sign in again after the user declined", async () => {
		const consent = await start(alice);
		const b = browser();
		const claimed = await claim(b, consent, alice.email);
		const state = new URL(claimed.headers.get("location")!).searchParams.get(
			"state",
		)!;
		await b.get(`/customer/callback?error=access_denied&state=${state}`);
		expect(await (await b.get(`/consent/${consent.id}`)).text()).toContain(
			"GitHub is not connected yet",
		);
		expect((await choose(b, consent.id, base + 200)).status).toBe(403);
	});
});

describe("repository choice", () => {
	it.each([
		["another customer's installation", base + 203],
		[
			"a repository of the same installation this user cannot access",
			base + 202,
		],
		[
			"a repository this user can only read when publishing is asked",
			base + 201,
		],
	])("refuses %s", async (_name, repositoryId) => {
		const { consent, b } = await signedIn(alice);
		const page = await (await b.get(`/consent/${consent.id}`)).text();
		expect(page).not.toContain(`value="${repositoryId}"`);
		expect((await choose(b, consent.id, repositoryId)).status).toBe(403);
		expect(await (await status(alice, consent.id)).json()).toEqual({
			status: "pending",
		});
	});
	it("ignores installations of other Apps and suspended ones", async () => {
		const { consent, b } = await signedIn(alice);
		const installation = github.state.installations.get(
			github.aliceInstallation,
		)!;
		installation.appId = Number(PLATFORM_APP_ID);
		expect((await choose(b, consent.id, base + 200)).status).toBe(403);
		installation.appId = Number(APP_ID);
		installation.suspended = true;
		expect((await choose(b, consent.id, base + 200)).status).toBe(403);
		installation.suspended = false;
		expect((await choose(b, consent.id, base + 200)).status).toBe(303);
	});
	it("allows a read-only repository for read-only access", async () => {
		readOnly = true;
		const binding = await connected(alice, base + 201);
		expect((await service("/leases", lease(binding))).status).toBe(200);
		expect((await service("/leases", lease(binding, "push"))).status).toBe(403);
	});
});

describe("confirmation by the account that started", () => {
	it("gives a grant no access at all before", async () => {
		const { redisClient } = await import("@meetploy/cache");
		const limiter = vi.spyOn(redisClient, "eval").mockResolvedValue(1 as never);
		const active = await connected(mallory, base + 203);
		const { consent, code } = await approved();
		const pending = {
			...active,
			tenantId: alice.tenantId,
			identity: identity(alice),
			repositoryId: `github_${base + 200}`,
			authorizationId: consent.id,
			version: 1,
		};
		const uses = async () => [
			(await service("/grants/authorize", pending)).status,
			(await service("/leases", lease(pending))).status,
			(await service("/leases", lease(pending, "push"))).status,
			(await service("/pull-requests", lease(pending, "pr"))).status,
			(await service("/grants/refs", { ...pending, kind: "branches" })).status,
		];
		expect(await uses()).toEqual([403, 403, 403, 403, 403]);
		limiter.mockRestore();
		expect(
			await (
				await service("/grants/list", {
					tenantId: alice.tenantId,
					identity: identity(alice),
				})
			).json(),
		).toEqual([]);
		expect(await (await status(alice, consent.id)).json()).toEqual({
			status: "pending",
		});
		expect(github.state.minted).toHaveLength(0);
		expect((await confirm(alice, code)).status).toBe(200);
		expect((await service("/leases", lease(pending))).status).toBe(200);
	});
	it("tells the service what it has to name, and uses nothing up", async () => {
		const { consent, code } = await approved();
		const describeIt = async () =>
			await service("/customer-consents/confirmation", { code });
		await describeIt();
		expect(await (await describeIt()).json()).toMatchObject({
			account: { ...identity(alice), email: alice.email },
			repository: "alice/private",
			permissions: ["read", "publish"],
		});
		expect((await grantOf(consent.id))?.status).toBe("pending");
	});
	it("refuses another account of the service, also under another issuer", async () => {
		// Mallory started and talked Alice into approving Alice's own repository.
		const { consent, b } = await signedIn(mallory, alice.github);
		const choice = await choose(b, consent.id, base + 200);
		const code = new URL(choice.headers.get("location")!).searchParams.get(
			"code",
		)!;
		expect((await confirm(alice, code)).status).toBe(403);
		expect(
			(
				await service("/customer-consents/confirm", {
					identity: { ...identity(mallory), issuer: ORIGIN },
					code,
				})
			).status,
		).toBe(403);
		expect((await grantOf(consent.id))?.status).toBe("pending");
	});
	it("needs the service secret", async () => {
		const { consent, code } = await approved();
		for (const path of ["confirm", "confirmation"]) {
			const response = await service(
				`/customer-consents/${path}`,
				path === "confirm" ? { identity: identity(alice), code } : { code },
				"x".repeat(43),
			);
			expect(response.status).toBe(403);
		}
		expect((await grantOf(consent.id))?.status).toBe("pending");
	});
	it("refuses a forged code and the code of another connection", async () => {
		const { consent, code } = await approved();
		const other = await approved(alice, base + 200);
		const secretOf = (value: string) => value.split(".")[1];
		for (const forged of [
			`${consent.id}.${"x".repeat(43)}`,
			`${consent.id}.${secretOf(other.code)}`,
			`${randomUUID()}.${secretOf(code)}`,
			(await grantOf(consent.id))!.consentHash!,
		]) {
			expect((await confirm(alice, forged)).status).toBeGreaterThanOrEqual(400);
		}
		expect((await grantOf(consent.id))?.status).toBe("pending");
		expect((await confirm(alice, code)).status).toBe(200);
	});
	it("stores only a hash of the code", async () => {
		const { consent, code } = await approved();
		const stored = JSON.stringify(
			(
				await db.execute(
					sql`SELECT g.*, c.* FROM repository_broker_grant g JOIN repository_broker_customer_consent c ON c.id = g.id WHERE g.id = ${consent.id}`,
				)
			).rows,
		);
		const value = code.split(".")[1];
		expect(stored).not.toContain(value);
		expect(stored).toContain(createHash("sha256").update(value).digest("hex"));
	});
	it("works once, also with several confirmations at the same time", async () => {
		const { consent, code } = await approved();
		const results = await Promise.all(
			Array.from({ length: 4 }, async () => await confirm(alice, code)),
		);
		expect(results.map((r) => r.status).sort()).toEqual([200, 403, 403, 403]);
		expect((await confirm(alice, code)).status).toBe(403);
		expect(await grantOf(consent.id)).toMatchObject({
			status: "active",
			version: 1,
			consentHash: null,
		});
	});
	it("ends after ten minutes and never outlives the link", async () => {
		const { consent } = await approved();
		const short = await signedIn(alice);
		const soon = new Date(Date.now() + 60_000);
		await db
			.update(tables.repositoryBrokerCustomerConsent)
			.set({ expiresAt: soon })
			.where(
				sql`${tables.repositoryBrokerCustomerConsent.id} = ${short.consent.id}`,
			);
		await choose(short.b, short.consent.id, base + 200);
		const left =
			(await grantOf(consent.id))!.consentExpiresAt.getTime() - Date.now();
		expect(left).toBeGreaterThan(590_000);
		expect(left).toBeLessThanOrEqual(600_000);
		expect((await grantOf(short.consent.id))!.consentExpiresAt).toEqual(soon);
	});
	it("refuses an expired code, and cleanup ends the grant and what GitHub issued", async () => {
		const { consent, code } = await approved();
		expect(github.state.userTokens.size).toBe(1);
		await db
			.update(tables.repositoryBrokerGrant)
			.set({ consentExpiresAt: new Date(Date.now() - 1000) })
			.where(sql`${tables.repositoryBrokerGrant.id} = ${consent.id}`);
		expect((await confirm(alice, code)).status).toBe(403);
		expect(
			(await service("/customer-consents/confirmation", { code })).status,
		).toBe(403);
		expect(await (await status(alice, consent.id)).json()).toEqual({
			status: "revoked",
		});
		await cleanupCustomerConsents();
		expect(await grantOf(consent.id)).toMatchObject({
			status: "revoked",
			consentHash: null,
		});
		expect(github.state.userTokens.size).toBe(0);
	});
	it("keeps asking GitHub to end the user token until GitHub confirms", async () => {
		const { consent } = await approved();
		const stored = async () =>
			(await db.query.repositoryBrokerCustomerConsent.findFirst({
				where: { id: consent.id },
			}))!.githubToken;
		github.state.userRevocation = "down";
		await cleanupCustomerConsents();
		expect(await stored()).toMatch(/^ghu_/);
		github.state.userRevocation = "up";
		await cleanupCustomerConsents();
		expect(await stored()).toBeNull();
		expect(github.state.userTokens.size).toBe(0);
	});
	it("ends the other user tokens when one cannot be decrypted", async () => {
		const broken = await approved();
		await approved(mallory, base + 203);
		await db.execute(
			sql`UPDATE repository_broker_customer_consent SET github_token = 'ploy:v1:broken' WHERE id = ${broken.consent.id}`,
		);
		await cleanupCustomerConsents();
		expect([...github.state.userTokens.values()]).toEqual([alice.github]);
		await db
			.delete(tables.repositoryBrokerCustomerConsent)
			.where(
				sql`${tables.repositoryBrokerCustomerConsent.id} = ${broken.consent.id}`,
			);
	});
	it("ends the user token as soon as it is not needed, and not before", async () => {
		const { consent, b } = await signedIn(alice);
		await cleanupCustomerConsents();
		expect(github.state.userTokens.size).toBe(1);
		expect((await choose(b, consent.id, base + 200)).status).toBe(303);
		await cleanupCustomerConsents();
		expect(github.state.userTokens.size).toBe(0);
		expect((await grantOf(consent.id))?.status).toBe("pending");
	});
	it("ends the token of a GitHub user who was replaced by another", async () => {
		const { consent, b } = await signedIn(alice, mallory.github);
		const again = await b.post(`/consent/${consent.id}`, { github: "sign-in" });
		await b.get(approveOnGitHub(again.headers.get("location")!, alice.github));
		expect([...github.state.userTokens.values()]).toEqual([alice.github]);
	});
	it("replaces the older grant only when confirmed", async () => {
		const older = await connected();
		const { code } = await approved();
		expect((await service("/grants/authorize", older)).status).toBe(200);
		expect((await confirm(alice, code)).status).toBe(200);
		expect((await service("/grants/authorize", older)).status).toBe(403);
	});
	it("refuses once the service connection or its App changed", async () => {
		const { consent, code } = await approved();
		vi.stubEnv(
			"REPOSITORY_BROKER_CUSTOMER_APPS",
			JSON.stringify([{ ...appConfig, appId: String(base + 5) }]),
		);
		expect((await confirm(alice, code)).status).toBe(403);
		expect((await grantOf(consent.id))?.status).toBe("pending");
		vi.stubEnv("REPOSITORY_BROKER_CUSTOMER_APPS", JSON.stringify([appConfig]));
		await configureBroker(adminId, orgId, projectId, {
			nativeClientId: `org_${orgId}_fixture`,
			nativeClientRevision: 1,
			serviceSecret,
			enabled: true,
			publishEnabled: true,
		});
		expect((await confirm(alice, code)).status).toBe(403);
	});
	it("ends with a webhook that arrives before the confirmation", async () => {
		const { code } = await approved();
		await webhook("installation", {
			action: "deleted",
			installation: { id: github.aliceInstallation },
		});
		expect((await confirm(alice, code)).status).toBe(403);
	});
	it("sends the browser only to the configured page and lets the form go there", async () => {
		const { consent, b } = await signedIn(alice);
		const page = await b.get(
			`/consent/${consent.id}?confirmUrl=https://evil.example`,
		);
		expect(page.headers.get("content-security-policy")).toContain(
			`form-action 'self' https://github.com ${ISSUER};`,
		);
		const response = await b.post(
			`/consent/${consent.id}?confirmUrl=https://evil.example`,
			{ repositoryId: String(base + 200), confirmation: "ALLOW" },
		);
		expect(response.headers.get("location")).toMatch(
			new RegExp(`^${CONFIRM_URL}\\?code=${consent.id}\\.[A-Za-z0-9_-]{43}$`),
		);
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");
	});
	it("is off for a service that has no such page or another one", async () => {
		const { confirmUrl: _confirmUrl, ...older } = consentRequest(alice);
		expect((await service("/customer-consents", older)).status).toBe(400);
		expect(
			(
				await service("/customer-consents", {
					...older,
					confirmUrl: `${ISSUER}/other`,
				})
			).status,
		).toBe(403);
		for (const confirmUrl of [undefined, `${ISSUER}/other`]) {
			expect(
				await (
					await service("/customer-access", { issuer: ISSUER, confirmUrl })
				).json(),
			).toEqual({ available: false });
		}
	});
});

describe("short-lived credentials", () => {
	it.each([
		["read", { contents: "read", metadata: "read" }],
		["push", { contents: "write", metadata: "read" }],
		["pr", { contents: "read", metadata: "read", pull_requests: "write" }],
	] as const)(
		"mints %s with the project's App for the one repository",
		async (operation, permissions) => {
			const binding = await connected();
			const response = await service("/leases", lease(binding, operation));
			expect(response.status).toBe(200);
			expect(github.state.minted).toEqual([
				{
					installation: github.aliceInstallation,
					issuer: APP_ID,
					body: { repository_ids: [base + 200], permissions },
				},
			]);
		},
	);
	it("accepts a draft pull request command and no draft push", async () => {
		const binding = await connected();
		const pr = lease(binding, "pr", { draft: true });
		const response = await service("/leases", pr);
		expect(await response.json()).toMatchObject({ command: { draft: true } });
		expect(
			(await service("/leases", lease(binding, "push", { draft: true })))
				.status,
		).toBe(400);
	});
	it.each([
		[
			"another permission",
			{
				permissions: {
					contents: "read",
					metadata: "read",
					administration: "read",
				},
			},
		],
		[
			"write instead of read",
			{ permissions: { contents: "write", metadata: "read" } },
		],
		[
			"a second repository",
			{ repositories: [{ id: base + 200 }, { id: base + 202 }] },
		],
		["no repository list", { repositories: undefined }],
		[
			"all repositories",
			{ repositories: undefined, repository_selection: "all" },
		],
	])("revokes and withholds a token with %s", async (_name, scope) => {
		const binding = await connected();
		github.state.widen = (granted) => ({ ...granted, ...scope });
		const response = await service("/leases", lease(binding));
		expect(response.status).toBe(503);
		expect(github.state.revoked).toHaveLength(1);
	});
	it("refuses another customer, tenant, repository or version", async () => {
		const binding = await connected();
		for (const change of [
			{ identity: identity(mallory) },
			{ identity: { issuer: ORIGIN, subject: alice.subject } },
			{ tenantId: mallory.tenantId },
			{ repositoryId: `github_${base + 203}` },
			{ version: 2 },
		]) {
			const response = await service(
				"/leases",
				lease({ ...binding, ...change }),
			);
			expect(response.status).toBe(403);
		}
		expect(github.state.minted).toHaveLength(0);
		const list = async (customer: Customer) =>
			await (
				await service("/grants/list", {
					tenantId: customer.tenantId,
					identity: identity(customer),
				})
			).json();
		expect(await list(alice)).toHaveLength(1);
		expect(await list(mallory)).toEqual([]);
	});
	it("refuses the default branch GitHub reports now", async () => {
		const binding = await connected();
		expect(
			(await service("/leases", lease(binding, "push", { branch: "main" })))
				.status,
		).toBe(403);
	});
	it("lists branches with a read-only token that is revoked again", async () => {
		const { redisClient } = await import("@meetploy/cache");
		const limiter = vi.spyOn(redisClient, "eval").mockResolvedValue(1 as never);
		const binding = await connected();
		const response = await service("/grants/refs", {
			...binding,
			kind: "branches",
		});
		limiter.mockRestore();
		expect(response.status).toBe(200);
		expect(github.state.minted[0]).toMatchObject({
			issuer: APP_ID,
			body: {
				permissions: {
					contents: "read",
					metadata: "read",
					pull_requests: "read",
				},
			},
		});
		expect(github.state.tokens.size).toBe(0);
	});
	it("lets the service cancel a customer's task", async () => {
		const binding = await connected();
		const input = lease(binding);
		await service("/leases", input);
		const response = await service("/leases/revoke-task", {
			tenantId: alice.tenantId,
			identity: identity(alice),
			taskId: input.taskId,
		});
		expect(await response.json()).toMatchObject({
			revoked: true,
			pending: false,
		});
		expect(github.state.tokens.size).toBe(0);
	});
});

describe("ended access", () => {
	it("stops with the installation gone, and leaves no credential in doubt", async () => {
		const binding = await connected();
		github.state.installations.delete(github.aliceInstallation);
		const input = lease(binding);
		expect((await service("/leases", input)).status).toBe(403);
		expect((await service("/grants/authorize", binding)).status).toBe(403);
		expect(
			await (
				await service("/leases/revoke-task", {
					tenantId: alice.tenantId,
					identity: identity(alice),
					taskId: input.taskId,
				})
			).json(),
		).toMatchObject({ revoked: true, pending: false });
	});
	it("stops when the repository is taken out of the installation or it is suspended", async () => {
		const binding = await connected();
		const installation = github.state.installations.get(
			github.aliceInstallation,
		)!;
		installation.suspended = true;
		expect((await service("/leases", lease(binding))).status).toBe(503);
		installation.suspended = false;
		github.state.repositories[0].installation = github.malloryInstallation;
		expect((await service("/leases", lease(binding))).status).toBe(503);
		expect(github.state.tokens.size).toBe(0);
	});
	it("stops when the GitHub user lost access although the App stays installed", async () => {
		const binding = await connected();
		github.state.repositories[0].access = {};
		expect((await service("/leases", lease(binding))).status).toBe(403);
		expect(github.state.revoked).toHaveLength(1);
		expect((await service("/grants/authorize", binding)).status).toBe(403);
	});
	it("refuses to publish when the user can only read by now", async () => {
		const binding = await connected();
		github.state.repositories[0].access = { [alice.github]: "read" };
		expect((await service("/leases", lease(binding, "push"))).status).toBe(403);
	});
	it.each([
		[
			"github_app_authorization",
			() => ({ action: "revoked", sender: { id: alice.github } }),
		],
		[
			"installation",
			() => ({
				action: "deleted",
				installation: { id: github.aliceInstallation },
			}),
		],
		[
			"installation_repositories",
			() => ({
				action: "removed",
				installation: { id: github.aliceInstallation },
				repositories_removed: [{ id: base + 200 }],
			}),
		],
	])("ends grants on a signed %s webhook only", async (event, payload) => {
		const binding = await connected();
		const other = await connected(mallory, base + 203);
		await service("/leases", lease(binding));
		expect((await webhook(event, payload(), "wrong")).status).toBe(401);
		expect((await service("/grants/authorize", binding)).status).toBe(200);
		expect((await webhook(event, payload())).status).toBe(200);
		expect((await service("/grants/authorize", binding)).status).toBe(403);
		expect((await service("/grants/authorize", other)).status).toBe(200);
		await cleanupRepositoryLeases();
		expect(github.state.tokens.size).toBe(0);
	});
});

describe("configuration", () => {
	const available = async (confirmUrl: string | undefined = CONFIRM_URL) =>
		await (
			await service("/customer-access", { issuer: ISSUER, confirmUrl })
		).json();
	it("is available with a complete App of the project", async () => {
		expect(await available()).toEqual({ available: true });
	});
	it.each([
		["no Apps", undefined],
		["invalid JSON", "{"],
		["another project's App", [{ ...appConfig, projectId: otherProjectId }]],
		["two Apps for the project", [appConfig, { ...appConfig }]],
		["the platform's App ID", [{ ...appConfig, appId: PLATFORM_APP_ID }]],
		["the platform's App name", [{ ...appConfig, slug: "platform-app" }]],
		["Ploy as the customer issuer", [{ ...appConfig, issuer: ORIGIN }]],
		["no confirmation page", [{ ...appConfig, confirmUrl: undefined }]],
		[
			"a confirmation page on another origin",
			[{ ...appConfig, confirmUrl: "https://evil.example/confirm" }],
		],
		[
			"a confirmation page with a query",
			[{ ...appConfig, confirmUrl: `${CONFIRM_URL}?next=1` }],
		],
		[
			"a missing secret",
			[{ ...appConfig, clientSecretEnv: "REPOSITORY_BROKER_APP_MISSING" }],
		],
		[
			"a reference to a platform secret",
			[{ ...appConfig, privateKeyEnv: "GITHUB_APP_PRIVATE_KEY" }],
		],
		[
			"a secret instead of a reference",
			[{ ...appConfig, clientSecret: "value" }],
		],
	])("is off with %s", async (_name, config) => {
		const binding = await connected();
		vi.stubEnv(
			"REPOSITORY_BROKER_CUSTOMER_APPS",
			typeof config === "string" ? config : config && JSON.stringify(config),
		);
		expect(await available()).toEqual({ available: false });
		expect(
			(await service("/customer-consents", consentRequest(alice))).status,
		).toBe(503);
		expect((await service("/leases", lease(binding))).status).toBe(403);
		expect(github.state.minted).toHaveLength(0);
	});
});
