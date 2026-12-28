import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { EmailAccessStatus, EmailDomainStatus } from "@meetploy/db";
import {
	listSignInRecordsForAdmin,
	PLOY_AUTH_TABLES,
} from "@meetploy/tools/auth";
import { authEmailSender } from "@meetploy/tools/auth-email-sender";

import { authRoutes, databaseStore } from "./index.js";

import type { AuthRuntime } from "@meetploy/tools/auth";

const {
	sqlite,
	findDeployment,
	findBinding,
	sendEmail,
	cookieDomainError,
	getAuthBlockedEmailDomains,
	isAbusiveIp,
	isDisposableEmailDomain,
} = vi.hoisted(() => ({
	sqlite: { db: null as DatabaseSync | null },
	findDeployment: vi.fn(),
	findBinding: vi.fn(),
	sendEmail: vi.fn(),
	cookieDomainError: vi.fn(),
	getAuthBlockedEmailDomains: vi.fn(() => Promise.resolve(["duck.com"])),
	isAbusiveIp: vi.fn((_ip: string) => Promise.resolve(false)),
	isDisposableEmailDomain: vi.fn((_domain: string) => Promise.resolve(false)),
}));

vi.mock("@meetploy/tools/signup-screening", () => ({
	cachedBlockedEmailDomains: () => getAuthBlockedEmailDomains(),
	isAbusiveIp,
	isDisposableEmailDomainOrMailHost: isDisposableEmailDomain,
	turnstileChallenge: () => null,
}));

vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<object>()),
	projectCookieDomainError: cookieDomainError,
}));

vi.mock("@meetploy/email", () => ({
	sendEmail,
	EmailError: class EmailError extends Error {},
}));

vi.mock("@/services/db.js", () => ({
	dbService: {
		query: (_id: string, sql: string, params: unknown[] = []) =>
			Promise.resolve(
				sqlite.db!.prepare(sql).all(...(params as SQLInputValue[])),
			),
		execute: (_id: string, sql: string, params: unknown[] = []) => {
			sqlite.db!.prepare(sql).run(...(params as SQLInputValue[]));
			return Promise.resolve();
		},
		exec: (_id: string, sql: string) => {
			sqlite.db!.exec(sql);
			return Promise.resolve();
		},
	},
}));

vi.mock("@/redis.js", () => ({
	redisClient: {
		multi: () => ({
			set() {
				return this;
			},
			incr() {
				return this;
			},
			ttl() {
				return this;
			},
			exec: () =>
				Promise.resolve([
					[null, "OK"],
					[null, 1],
					[null, 300],
				]),
		}),
	},
}));

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal<object>();
	return {
		...actual,
		getAuthBlockedEmailDomains,
		db: {
			query: {
				deployment: { findFirst: findDeployment },
				projectAuthBinding: { findFirst: findBinding },
			},
		},
	};
});

const app = new OpenAPIHono();
app.route("/runtime/:projectId/:deploymentId/auth", authRoutes);

function binding(overrides: Record<string, unknown> = {}) {
	return {
		databaseId: "db_1",
		schemaReady: true,
		jwtSecret: "secret",
		passwordEnabled: true,
		passkeyEnabled: false,
		magicLinkEnabled: false,
		emailCodeEnabled: false,
		emailTemplates: null,
		allowSignups: true,
		requireName: false,
		sessionExpiry: 3600,
		requireEmailVerification: false,
		emailFromLocalPart: "noreply",
		emailFromName: null,
		emailDomain: null,
		providers: [
			{
				provider: "github",
				enabled: true,
				clientId: "gh-id",
				clientSecret: "gh-secret",
				teamId: null,
				keyId: null,
			},
			{
				provider: "google",
				enabled: false,
				clientId: "g-id",
				clientSecret: "g-secret",
				teamId: null,
				keyId: null,
			},
		],
		...overrides,
	};
}

describe("deployment auth runtime", () => {
	beforeEach(() => {
		sqlite.db = new DatabaseSync(":memory:");
		findDeployment.mockReset();
		findBinding.mockReset();
		sendEmail.mockReset();
		sendEmail.mockResolvedValue({ id: "m1", providerMessageId: "p1" });
		findDeployment.mockResolvedValue({
			id: "dep_1",
			branch: "main",
			project: {
				organizationId: "org_1",
				name: "Shop",
				repository: { defaultBranch: "main" },
				organization: { id: "org_1", emailAccess: null, emailDomains: [] },
			},
		});
		findBinding.mockResolvedValue(
			binding({ databaseId: `db_${Math.random().toString(36).slice(2)}` }),
		);
	});

	it.each([
		["feature", "main"],
		["main", "release"],
		["main", undefined],
		[undefined, "main"],
	])(
		"rejects direct auth for branch %s (default %s) before reading credentials",
		async (branch, defaultBranch) => {
			findDeployment.mockResolvedValue({
				id: "dep_1",
				branch,
				project: {
					organizationId: "org_1",
					name: "Shop",
					repository: defaultBranch ? { defaultBranch } : null,
				},
			});

			for (const endpoint of ["config", "oauth/github", "signup"]) {
				const res = await app.request(
					`/runtime/proj_1/dep_1/auth/${endpoint}`,
					{
						method: endpoint === "signup" ? "POST" : "GET",
						headers: {
							"Content-Type": "application/json",
							"X-Ploy-Public-Origin": "https://production.example.com",
						},
						...(endpoint === "signup"
							? {
									body: JSON.stringify({
										email: "a@example.com",
										password: "password123",
									}),
								}
							: {}),
					},
				);
				expect(res.status).toBe(404);
				expect(res.headers.get("Set-Cookie")).toBeNull();
			}
			expect(findBinding).not.toHaveBeenCalled();
			expect(sendEmail).not.toHaveBeenCalled();
			expect(
				sqlite
					.db!.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
					.all(),
			).toEqual([]);
		},
	);

	it("rejects pending production auth without creating tables or sessions", async () => {
		findBinding.mockResolvedValue(binding({ schemaReady: false }));

		for (const endpoint of ["config", "oauth/github", "signup"]) {
			const res = await app.request(`/runtime/proj_1/dep_1/auth/${endpoint}`, {
				method: endpoint === "signup" ? "POST" : "GET",
				headers: { "Content-Type": "application/json" },
				...(endpoint === "signup"
					? {
							body: JSON.stringify({
								email: "a@example.com",
								password: "password123",
							}),
						}
					: {}),
			});
			expect(res.status).toBe(404);
			expect(res.headers.get("Set-Cookie")).toBeNull();
		}
		expect(sendEmail).not.toHaveBeenCalled();
		expect(
			sqlite
				.db!.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
				.all(),
		).toEqual([]);
	});

	it("allows ready production auth on a non-main default branch", async () => {
		findDeployment.mockResolvedValue({
			id: "dep_1",
			branch: "release",
			project: {
				organizationId: "org_1",
				name: "Shop",
				repository: { defaultBranch: "release" },
			},
		});

		const res = await app.request("/runtime/proj_1/dep_1/auth/config");

		expect(res.status).toBe(200);
	});

	it("serves only the enabled methods for the project", async () => {
		const res = await app.request("/runtime/proj_1/dep_1/auth/config");
		expect(await res.json()).toEqual({
			password: true,
			passkey: false,
			allowSignups: true,
			requireName: false,
			emailVerificationRequired: false,
			passwordResetEnabled: false,
			magicLink: false,
			emailCode: false,
			providers: [{ id: "github", name: "GitHub" }],
			turnstileSiteKey: null,
		});
		expect(findBinding).toHaveBeenCalledWith(
			expect.objectContaining({ where: { projectId: "proj_1" } }),
		);
	});

	it("starts OAuth on the public origin the handler forwarded", async () => {
		const res = await app.request("/runtime/proj_1/dep_1/auth/oauth/github", {
			headers: { "X-Ploy-Public-Origin": "https://shop.example.com" },
		});
		expect(res.status).toBe(302);
		const location = new URL(res.headers.get("Location")!);
		expect(location.searchParams.get("redirect_uri")).toBe(
			"https://shop.example.com/_ploy/auth/callback/github",
		);
		expect(res.headers.get("Set-Cookie")).toContain("Secure");
	});

	it("creates users in the bound database with the configured session lifetime", async () => {
		const res = await app.request("/runtime/proj_1/dep_1/auth/signup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "a@example.com", password: "password123" }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Set-Cookie")).toContain("Max-Age=3600");
		expect(sqlite.db!.prepare("SELECT email FROM ploy_users").all()).toEqual([
			{ email: "a@example.com" },
		]);
	});

	it("rejects password sign-in when the project disabled it", async () => {
		findBinding.mockResolvedValue(binding({ passwordEnabled: false }));
		const res = await app.request("/runtime/proj_1/dep_1/auth/signin", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "a@example.com", password: "password123" }),
		});
		expect(res.status).toBe(403);
	});

	function approveEmail() {
		findDeployment.mockResolvedValue({
			id: "dep_1",
			branch: "main",
			project: {
				organizationId: "org_1",
				name: "Shop",
				repository: { defaultBranch: "main" },
				organization: {
					id: "org_1",
					emailAccess: { status: EmailAccessStatus.APPROVED },
					emailDomains: [{ domain: "shop.ploy.email" }],
				},
			},
		});
	}

	it("sends auth emails through Ploy Email once the organization is approved", async () => {
		approveEmail();
		findBinding.mockResolvedValue(
			binding({
				databaseId: `db_${Math.random().toString(36).slice(2)}`,
				requireEmailVerification: true,
				magicLinkEnabled: true,
				emailCodeEnabled: true,
				emailTemplates: {
					verify_email: { subject: "Welcome to {{app_name}}" },
				},
			}),
		);
		const config = await app.request("/runtime/proj_1/dep_1/auth/config");
		expect(await config.json()).toMatchObject({
			emailVerificationRequired: true,
			passwordResetEnabled: true,
			magicLink: true,
			emailCode: true,
		});
		const res = await app.request("/runtime/proj_1/dep_1/auth/signup", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Public-Origin": "https://shop.example.com",
			},
			body: JSON.stringify({ email: "a@example.com", password: "password123" }),
		});
		expect(await res.json()).toMatchObject({ emailVerificationRequired: true });
		expect(sendEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId: "org_1",
				projectId: "proj_1",
				purpose: "auth",
				from: "Shop <noreply@shop.ploy.email>",
				to: "a@example.com",
				subject: expect.stringMatching(/^Welcome to /),
			}),
		);
	});

	it.each([true, false])(
		"applies the stored same-browser setting to verification links (%s)",
		async (sameBrowser) => {
			approveEmail();
			findBinding.mockResolvedValue(
				binding({
					databaseId: `db_${Math.random().toString(36).slice(2)}`,
					requireEmailVerification: true,
					verificationLinkSameBrowser: sameBrowser,
				}),
			);
			const origin = { "X-Ploy-Public-Origin": "https://shop.example.com" };
			await app.request("/runtime/proj_1/dep_1/auth/signup", {
				method: "POST",
				headers: { "Content-Type": "application/json", ...origin },
				body: JSON.stringify({
					email: "a@example.com",
					password: "password123",
				}),
			});
			const { text } = sendEmail.mock.lastCall?.[0] as { text: string };
			const query = /email\/verify(\?\S+)/.exec(text)?.[1];

			const opened = await app.request(
				`/runtime/proj_1/dep_1/auth/email/verify${query}`,
				{ headers: origin },
			);
			expect(opened.status).toBe(sameBrowser ? 200 : 302);
			expect(
				sqlite.db!.prepare("SELECT email_verified FROM ploy_users").get(),
			).toEqual({ email_verified: sameBrowser ? 0 : 1 });
		},
	);
});

describe("shared session domain", () => {
	function signup(origin: string) {
		return app.request("/runtime/proj_1/dep_1/auth/signup", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Public-Origin": origin,
			},
			body: JSON.stringify({ email: "a@example.com", password: "password123" }),
		});
	}

	function domainCookies(res: Response): string[] {
		return res.headers
			.getSetCookie()
			.filter((cookie) => cookie.includes("Domain="));
	}

	beforeEach(() => {
		sqlite.db = new DatabaseSync(":memory:");
		cookieDomainError.mockReset();
		cookieDomainError.mockResolvedValue(null);
		findDeployment.mockResolvedValue({
			id: "dep_1",
			branch: "main",
			project: {
				organizationId: "org_1",
				name: "Shop",
				repository: { defaultBranch: "main" },
				organization: { id: "org_1", emailAccess: null, emailDomains: [] },
			},
		});
		findBinding.mockResolvedValue(
			binding({
				databaseId: `db_${Math.random().toString(36).slice(2)}`,
				cookieDomain: "example.com",
			}),
		);
	});

	it("scopes cookies to the domain after re-validating it", async () => {
		const res = await signup("https://app.example.com");
		expect(domainCookies(res)).toEqual([
			expect.stringMatching(/^ploy_session=[^;]+;.*Domain=example[.]com/),
			expect.stringMatching(/^ploy_session_fresh=1;.*Domain=example[.]com/),
		]);
		expect(cookieDomainError).toHaveBeenCalledWith({
			domain: "example.com",
			projectId: "proj_1",
			organizationId: "org_1",
		});
	});

	it("falls back to host-only cookies once the domain is no longer valid", async () => {
		cookieDomainError.mockResolvedValue("not verified");
		const res = await signup("https://app.example.com");
		expect(res.status).toBe(200);
		expect(domainCookies(res)).toEqual([]);
	});

	it("ignores the domain on hosts outside it", async () => {
		const res = await signup("https://shop.ploy.app");
		expect(domainCookies(res)).toEqual([]);
		expect(cookieDomainError).toHaveBeenCalled();
	});

	it("trusts sibling origins under the domain and nothing broader", async () => {
		const preflight = (origin: string) =>
			app.request("/runtime/proj_1/dep_1/auth/signin", {
				method: "OPTIONS",
				headers: {
					Origin: origin,
					"X-Ploy-Public-Origin": "https://auth.example.com",
				},
			});
		const sibling = await preflight("https://app.example.com");
		expect(sibling.headers.get("Access-Control-Allow-Origin")).toBe(
			"https://app.example.com",
		);
		for (const origin of [
			"http://app.example.com",
			"https://example.com.evil.com",
			"https://evil.com",
		]) {
			const res = await preflight(origin);
			expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
		}
	});
});

describe("auth email sender", () => {
	const base = {
		organizationId: "org_1",
		projectId: "proj_1",
		projectName: "Shop",
		emailAccessStatus: EmailAccessStatus.APPROVED,
		platformDomain: "shop.ploy.email",
		binding: {
			emailFromLocalPart: "hello",
			emailFromName: "Shop Team",
			emailDomain: null,
		},
	};
	const message = { to: "a@example.com", subject: "s", html: "h", text: "t" };

	beforeEach(() => {
		sendEmail.mockReset();
	});

	it("is off until email access is approved", () => {
		expect(
			authEmailSender({
				...base,
				emailAccessStatus: EmailAccessStatus.REQUESTED,
			}),
		).toBeNull();
		expect(authEmailSender({ ...base, emailAccessStatus: null })).toBeNull();
		expect(authEmailSender({ ...base, platformDomain: null })).toBeNull();
	});

	it("uses a verified custom domain of the same organization", async () => {
		await authEmailSender({
			...base,
			binding: {
				...base.binding,
				emailDomain: {
					organizationId: "org_1",
					domain: "mail.shop.com",
					status: EmailDomainStatus.VERIFIED,
				},
			},
		})?.send(message);
		expect(sendEmail).toHaveBeenCalledWith(
			expect.objectContaining({ from: "Shop Team <hello@mail.shop.com>" }),
		);
	});

	it("falls back to the platform domain for unverified or foreign domains", async () => {
		for (const emailDomain of [
			{
				organizationId: "org_1",
				domain: "mail.shop.com",
				status: EmailDomainStatus.PENDING,
			},
			{
				organizationId: "org_2",
				domain: "other.com",
				status: EmailDomainStatus.VERIFIED,
			},
		]) {
			await authEmailSender({
				...base,
				binding: { ...base.binding, emailDomain },
			})?.send(message);
		}
		expect(sendEmail.mock.calls.map(([input]) => input.from)).toEqual([
			"Shop Team <hello@shop.ploy.email>",
			"Shop Team <hello@shop.ploy.email>",
		]);
	});
});
describe("shared production auth in trusted previews", () => {
	it.each([
		[true, true, 200],
		[true, false, 404],
		[false, true, 404],
	])(
		"verified=%s previewsEnabled=%s returns %s",
		async (sourceVerified, previewsEnabled, status) => {
			sqlite.db = new DatabaseSync(":memory:");
			findDeployment.mockReset();
			findBinding.mockReset();
			findDeployment.mockResolvedValue({
				id: "preview",
				branch: "feature",
				sourceVerified,
				project: {
					organizationId: "org_1",
					name: "Shop",
					repository: { defaultBranch: "main" },
				},
			});
			findBinding.mockResolvedValue(binding({ previewsEnabled }));
			const response = await app.request("/runtime/proj_1/preview/auth/config");
			expect(response.status).toBe(status);
			sqlite.db.close();
		},
	);
});
it("keeps sign-in records only once the project turned them on", async () => {
	sqlite.db = new DatabaseSync(":memory:");
	const table = () =>
		sqlite
			.db!.prepare(
				"SELECT name FROM sqlite_master WHERE name LIKE '%sign_in_records%'",
			)
			.all();
	findDeployment.mockReset();
	findDeployment.mockResolvedValue({
		id: "dep_1",
		branch: "main",
		project: {
			organizationId: "org_1",
			name: "Shop",
			repository: { defaultBranch: "main" },
		},
	});
	const projectId = `proj_${Math.random().toString(36).slice(2)}`;
	const off = binding({
		databaseId: `records-${Math.random()}`,
		signInRecordsSince: null,
	});
	findBinding.mockReset();
	findBinding.mockResolvedValue(off);
	const send = (path: string, headers: Record<string, string> = {}) =>
		app.request(`/runtime/${projectId}/dep_1/auth/${path}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"User-Agent":
					"Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
				"X-Ploy-Client-Ip": "203.0.113.9",
				...headers,
			},
			body: JSON.stringify({
				email: "ada@example.com",
				password: "password123",
			}),
		});
	expect((await send("signup")).status).toBe(200);
	expect((await send("signin")).status).toBe(200);
	await new Promise((resolve) => setTimeout(resolve, 200));
	expect(table()).toEqual([]);

	findBinding.mockResolvedValue({ ...off, signInRecordsSince: new Date() });
	const list = async (count: number) =>
		await vi.waitFor(async () => {
			const { records } = await listSignInRecordsForAdmin(
				{
					scope: projectId,
					secret: "secret",
					tables: PLOY_AUTH_TABLES,
					store: databaseStore("db_1"),
				} as AuthRuntime,
				{ keptFrom: new Date(0), limit: 10, offset: 0 },
			);
			expect(records).toHaveLength(count);
			return records;
		});
	const server = await send("signin");
	expect(server.status).toBe(200);
	// The user agent of the project's own server says nothing about the visitor.
	expect(await list(1)).toMatchObject([
		{ address: "203.0.113.9", browser: null, result: "success" },
	]);
	await send("signin", { "X-Ploy-Auth-Transport": "browser" });
	expect((await list(2)).map(({ browser }) => browser)).toContain(
		"Firefox on Linux",
	);
	sqlite.db.close();
});

it("a verified preview signs into the production account without changing its settings", async () => {
	sqlite.db = new DatabaseSync(":memory:");
	findDeployment.mockReset();
	findBinding.mockReset();
	const project = {
		organizationId: "org_1",
		name: "Shop",
		repository: { defaultBranch: "main" },
	};
	findDeployment
		.mockResolvedValueOnce({ id: "production", branch: "main", project })
		.mockResolvedValue({
			id: "preview",
			branch: "feature",
			sourceVerified: true,
			project,
		});
	const sharedBinding = binding({
		databaseId: `shared-preview-${Math.random()}`,
		previewsEnabled: true,
	});
	findBinding.mockResolvedValue(sharedBinding);
	const credentials = {
		email: "preview-account@example.com",
		password: "password123",
	};
	const signup = await app.request("/runtime/proj_1/production/auth/signup", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(credentials),
	});
	expect(signup.status).toBe(200);
	const account = (await signup.json()) as { user: { id: string } };
	const signin = await app.request("/runtime/proj_1/preview/auth/signin", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(credentials),
	});
	expect(signin.status).toBe(200);
	expect(((await signin.json()) as { user: { id: string } }).user.id).toBe(
		account.user.id,
	);
	expect(signin.headers.get("Set-Cookie")).toContain("ploy_session=");
	findBinding.mockResolvedValue({ ...sharedBinding, previewsEnabled: false });
	const disabled = await app.request("/runtime/proj_1/preview/auth/config");
	expect(disabled.status).toBe(404);
	sqlite.db.close();
});
describe("shared domain trust after removal", () => {
	it.each(["not verified", "belongs to another organization"])(
		"rejects shared cookie and binding bearer replay when %s",
		async (reason) => {
			sqlite.db = new DatabaseSync(":memory:");
			cookieDomainError.mockReset();
			cookieDomainError.mockResolvedValue(null);
			findDeployment.mockResolvedValue({
				id: "dep_1",
				branch: "main",
				project: {
					organizationId: "org_1",
					name: "Shop",
					repository: { defaultBranch: "main" },
				},
			});
			findBinding.mockResolvedValue(
				binding({
					databaseId: `db_${Math.random()}`,
					cookieDomain: "example.com",
				}),
			);
			const signup = await app.request("/runtime/proj_1/dep_1/auth/signup", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Public-Origin": "https://app.example.com",
				},
				body: JSON.stringify({
					email: "a@example.com",
					password: "password123",
				}),
			});
			const cookie = signup.headers
				.getSetCookie()
				.find(
					(value) =>
						value.startsWith("ploy_session=") && !value.includes("Max-Age=0"),
				)!
				.split(";")[0];
			const token = cookie.slice("ploy_session=".length);
			const me = (headers: Record<string, string>) =>
				app.request("/runtime/proj_1/dep_1/auth/me", { headers });
			expect((await me({ Authorization: `Bearer ${token}` })).status).toBe(200);
			cookieDomainError.mockResolvedValue(reason);
			const rejected = await me({
				Cookie: cookie,
				"X-Ploy-Public-Origin": "https://app.example.com",
			});
			expect(rejected.status).toBe(401);
			expect(
				rejected.headers
					.getSetCookie()
					.some(
						(value) =>
							value.startsWith("ploy_session=;") &&
							value.includes("Domain=example.com") &&
							value.includes("Max-Age=0"),
					),
			).toBe(true);
			for (const headers of [
				{ Authorization: `Bearer ${token}`, "X-Ploy-Public-Origin": "" },
				{
					Authorization: `Bearer ${token}`,
					"X-Ploy-Public-Origin": "https://other.ploy.app",
				},
			]) {
				expect((await me(headers)).status).toBe(401);
			}
		},
	);
});

describe("deployment auth sign-up email restrictions", () => {
	const credential = ["runtime", "signup", "2026"].join("-");

	beforeEach(() => {
		sqlite.db = new DatabaseSync(":memory:");
		findDeployment.mockReset();
		findBinding.mockReset();
		findDeployment.mockResolvedValue({
			id: "dep_1",
			branch: "main",
			project: {
				organizationId: "org_1",
				name: "Shop",
				repository: { defaultBranch: "main" },
				organization: { id: "org_1", emailAccess: null, emailDomains: [] },
			},
		});
	});

	const signup = (email: string) =>
		app.request("/runtime/proj_1/dep_1/auth/signup", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Client-Ip": "203.0.113.9",
			},
			body: JSON.stringify({ email, password: credential }),
		});

	it("applies the binding's defaults with the platform's blocked domains", async () => {
		findBinding.mockResolvedValue(
			binding({
				databaseId: `db_${Math.random().toString(36).slice(2)}`,
				allowPlusAddresses: false,
				blockDisposableEmails: true,
			}),
		);
		const plus = await signup("a+1@gmail.com");
		expect(plus.status).toBe(400);
		expect(await plus.json()).toMatchObject({
			code: "plus_address_not_allowed",
		});
		const disposable = await signup("me@duck.com");
		expect(disposable.status).toBe(400);
		expect(await disposable.json()).toMatchObject({
			code: "email_domain_blocked",
		});
		expect((await signup("me@example.com")).status).toBe(200);
		expect(getAuthBlockedEmailDomains).toHaveBeenCalled();
	});

	it("accepts both once the project turns them off", async () => {
		findBinding.mockResolvedValue(
			binding({
				databaseId: `db_${Math.random().toString(36).slice(2)}`,
				allowPlusAddresses: true,
				blockDisposableEmails: false,
			}),
		);
		expect((await signup("a+1@gmail.com")).status).toBe(200);
		expect((await signup("me@duck.com")).status).toBe(200);
	});

	it("refuses the project's own blocked domains with their subdomains", async () => {
		findBinding.mockResolvedValue(
			binding({
				databaseId: `db_${Math.random().toString(36).slice(2)}`,
				blockDisposableEmails: false,
				blockedEmailDomains: ["competitor.example"],
			}),
		);
		for (const email of ["a@competitor.example", "a@eu.competitor.example"]) {
			const refused = await signup(email);
			expect(refused.status).toBe(400);
			expect(await refused.json()).toMatchObject({
				code: "email_domain_blocked",
			});
		}
		expect((await signup("a@example.com")).status).toBe(200);
	});

	it("refuses domains whose mail servers are disposable", async () => {
		isDisposableEmailDomain.mockImplementation((domain) =>
			Promise.resolve(domain === "fresh-inbox.test"),
		);
		findBinding.mockResolvedValue(
			binding({
				databaseId: `db_${Math.random().toString(36).slice(2)}`,
				blockDisposableEmails: true,
			}),
		);
		const refused = await signup("a@fresh-inbox.test");
		expect(refused.status).toBe(400);
		expect(await refused.json()).toMatchObject({
			code: "email_domain_blocked",
		});
		expect(isDisposableEmailDomain).toHaveBeenCalledWith("fresh-inbox.test", [
			"duck.com",
		]);
		isDisposableEmailDomain.mockResolvedValue(false);
	});

	it("refuses sign-ups from abusive IPs unless the project allows them", async () => {
		isAbusiveIp.mockResolvedValue(true);
		findBinding.mockResolvedValue(
			binding({
				databaseId: `db_${Math.random().toString(36).slice(2)}`,
				blockAbusiveIps: true,
			}),
		);
		const refused = await signup("a@example.com");
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({
			code: "ip_blocked",
			message: expect.stringContaining("different connection") as string,
		});
		expect(isAbusiveIp).toHaveBeenCalledWith("203.0.113.9");

		findBinding.mockResolvedValue(
			binding({
				databaseId: `db_${Math.random().toString(36).slice(2)}`,
				blockAbusiveIps: false,
			}),
		);
		expect((await signup("b@example.com")).status).toBe(200);
		isAbusiveIp.mockResolvedValue(false);
	});

	it("lets the project's allowed sign-up emails through", async () => {
		isAbusiveIp.mockResolvedValue(true);
		findBinding.mockResolvedValue(
			binding({
				databaseId: `db_${Math.random().toString(36).slice(2)}`,
				blockAbusiveIps: true,
				allowedSignupEmails: ["@example.com"],
			}),
		);
		expect((await signup("a@example.com")).status).toBe(200);
		expect((await signup("a@example.org")).status).toBe(403);
		isAbusiveIp.mockResolvedValue(false);
	});
});

describe("deployment auth calls from the app's binding", () => {
	const origin = "https://shop.example.com";
	const run = Math.random().toString(36).slice(2);
	let project = 0;

	beforeEach(() => {
		project++;
		sqlite.db = new DatabaseSync(":memory:");
		sendEmail.mockReset();
		sendEmail.mockResolvedValue({ id: "m1", providerMessageId: "p1" });
		findDeployment.mockReset();
		findDeployment.mockResolvedValue({
			id: "dep_1",
			branch: "main",
			project: {
				organizationId: "org_1",
				name: "Shop",
				repository: { defaultBranch: "main" },
				organization: {
					id: "org_1",
					emailAccess: { status: EmailAccessStatus.APPROVED },
					emailDomains: [{ domain: "shop.ploy.email" }],
				},
			},
		});
		findBinding.mockReset();
		findBinding.mockResolvedValue(
			binding({ databaseId: `db_${run}_${project}`, emailCodeEnabled: true }),
		);
	});

	const post = (
		path: string,
		body: Record<string, unknown>,
		headers: Record<string, string> = { "X-Ploy-Public-Origin": origin },
	) =>
		app.request(`/runtime/proj_${run}_${project}/dep_1/auth${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body),
		});

	it("counts each visitor apart and links to the app's origin", async () => {
		const password = ["runtime", "binding", "2026"].join("-");
		const signup = (n: number, clientIp: string) =>
			post("/signup", { email: `v${n}@example.com`, password, clientIp });
		for (let i = 0; i < 3; i++) {
			expect((await signup(i, "198.51.100.1")).status).toBe(200);
		}
		expect((await signup(3, "198.51.100.1")).status).toBe(429);
		expect((await signup(4, "198.51.100.2")).status).toBe(200);
		expect(sendEmail).toHaveBeenCalledTimes(4);
		expect(sendEmail).toHaveBeenLastCalledWith(
			expect.objectContaining({
				text: expect.stringContaining(
					`${origin}/_ploy/auth/email/verify?token=`,
				) as unknown,
			}),
		);
	});

	it("keeps the ingress address of a public request that names another", async () => {
		const request = (n: number) =>
			post(
				"/email-code",
				{ email: `v${n}@example.com`, clientIp: `198.51.100.${n + 1}` },
				{
					"X-Ploy-Public-Origin": origin,
					"X-Ploy-Auth-Transport": "browser",
					"X-Ploy-Client-Ip": "192.0.2.1",
				},
			);
		for (let i = 0; i < 3; i++) {
			expect((await request(i)).status).toBe(200);
		}
		expect((await request(3)).status).toBe(429);
	});
});
