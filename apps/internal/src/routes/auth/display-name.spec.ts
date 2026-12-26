import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { EmailAccessStatus } from "@meetploy/db";

import { authRoutes } from "./index.js";

interface SentEmail {
	from: string;
	to: string;
	subject: string;
	html: string;
	text: string;
}

const { sqlite, findDeployment, findBinding, sendEmail } = vi.hoisted(() => ({
	sqlite: { db: null as DatabaseSync | null },
	findDeployment: vi.fn(),
	findBinding: vi.fn(),
	sendEmail: vi.fn((_email: SentEmail) => Promise.resolve({ id: "m1" })),
}));

vi.mock("@meetploy/tools/signup-screening", () => ({
	cachedBlockedEmailDomains: () => Promise.resolve([]),
	isAbusiveIp: () => Promise.resolve(false),
	isDisposableEmailDomainOrMailHost: () => Promise.resolve(false),
	turnstileChallenge: () => null,
}));

vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<object>()),
	authRateLimiter: () => ({
		hit: () => Promise.resolve({ allowed: true, retryAfter: 0 }),
	}),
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

vi.mock("@meetploy/db", async (importOriginal) => ({
	...(await importOriginal<object>()),
	db: {
		query: {
			deployment: { findFirst: findDeployment },
			projectAuthBinding: { findFirst: findBinding },
		},
	},
}));

const app = new OpenAPIHono();
app.route("/runtime/:projectId/:deploymentId/auth", authRoutes);

const ORIGIN = "https://shop.example.com";
const PROJECT = "acme-production";
const EMAIL = "ada@example.com";
const PASSWORD = "password123";

let databaseId: string;

function configure(overrides: Record<string, unknown> = {}) {
	findBinding.mockResolvedValue({
		databaseId,
		schemaReady: true,
		jwtSecret: "secret",
		passwordEnabled: true,
		passkeyEnabled: true,
		magicLinkEnabled: true,
		emailCodeEnabled: false,
		emailTemplates: null,
		allowSignups: true,
		requireName: false,
		sessionExpiry: 3600,
		requireEmailVerification: false,
		emailFromLocalPart: "noreply",
		emailFromName: null,
		emailDomain: null,
		providers: [],
		...overrides,
	});
}

function request(path: string, body?: unknown, headers = {}) {
	return app.request(`/runtime/proj_1/dep_1/auth${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Ploy-Public-Origin": ORIGIN,
			Origin: ORIGIN,
			...headers,
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

const PAGES = {
	"/sign-in": ["Sign in", "to continue to"],
	"/sign-up": ["Sign up", "for"],
	"/forgot-password": ["Forgot password", "for"],
	"/reset-password?token=x": ["Reset password", "for"],
	"/magic-link/verify?token=x": ["Sign in", "to continue to"],
} as const;

/** The title and the line under the heading of every hosted page. */
async function pageNames(): Promise<Record<string, unknown>> {
	const names: Record<string, unknown> = {};
	for (const path of Object.keys(PAGES)) {
		const html = await (await request(path)).text();
		names[path] = {
			title: /<title>(.*?)<\/title>/s.exec(html)?.[1],
			subtitle: /<p class="subtitle">(.*?)<\/p>/s.exec(html)?.[1],
		};
	}
	return names;
}

function expectedPageNames(name: string): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(PAGES).map(([path, [title, subtitle]]) => [
			path,
			{ title: `${title} · ${name}`, subtitle: `${subtitle} ${name}` },
		]),
	);
}

/** Triggers every auth email; links and codes are replaced in the result. */
async function sendAll(settings: Record<string, unknown>) {
	configure(settings);
	const signup = await request("/signup", { email: EMAIL, password: PASSWORD });
	expect(signup.status).toBe(200);
	const cookie = signup.headers
		.getSetCookie()
		.map((header) => header.split(";")[0])
		.join("; ");
	await request("/magic-link", { email: EMAIL });
	await request("/password/forgot", { email: EMAIL });
	configure({ ...settings, magicLinkEnabled: false, emailCodeEnabled: true });
	await request("/email-code", { email: EMAIL });
	const changed = await request(
		"/password/change",
		{ currentPassword: PASSWORD, newPassword: "password456" },
		{ Cookie: cookie },
	);
	expect(changed.status).toBe(200);
	const sent = sendEmail.mock.calls.map(([email]) => email);
	expect(sent).toHaveLength(5);
	return sent.map((email) => ({
		...email,
		subject: email.subject.replace(/\d{6}/, "CODE"),
		text: email.text.replace(/https:\S+/g, "LINK").replace(/\d{6}/, "CODE"),
	}));
}

const subjects = (name: string) => [
	`Verify your email for ${name}`,
	`Your sign-in link for ${name}`,
	`Reset your ${name} password`,
	`CODE is your ${name} sign-in code`,
	`Your ${name} password was changed`,
];

const texts = (name: string) => [
	`Verify your email address

Confirm that ${EMAIL} is your email address to finish setting up your ${name} account.

Verify email: LINK

This link expires in 24 hours. If you did not create an account, you can ignore this email.

— ${name}`,
	`Sign in to ${name}

Use the link below to sign in to ${name} as ${EMAIL}.

Sign in: LINK

This link expires in 15 minutes and works once. If you did not request this, you can ignore this email.

— ${name}`,
	`Reset your password

Someone asked to reset the password for ${EMAIL}. Choose a new password with the link below.

Reset password: LINK

This link expires in 1 hour and works once. If you did not ask for a reset, ignore this email; your password stays the same.

— ${name}`,
	`Sign in to ${name}

Enter this code to sign in to ${name} as ${EMAIL}.

Your code: CODE

This code expires in 10 minutes and can be used once. Never share it with anyone. If you did not request this, you can ignore this email.

— ${name}`,
	`Your password was changed

The password for ${EMAIL} was just changed. Every other device was signed out.

If this was not you, reset your password right away and review your account.

— ${name}`,
];

const FROM = `${PROJECT} <noreply@acme.ploy.email>`;

describe("auth display name", () => {
	beforeEach(() => {
		sqlite.db = new DatabaseSync(":memory:");
		databaseId = `db_${crypto.randomUUID()}`;
		sendEmail.mockClear();
		findDeployment.mockResolvedValue({
			id: "dep_1",
			branch: "main",
			project: {
				requestLogs: "full",
				organizationId: "org_1",
				name: PROJECT,
				repository: { defaultBranch: "main" },
				organization: {
					id: "org_1",
					emailAccess: { status: EmailAccessStatus.APPROVED },
					emailDomains: [{ domain: "acme.ploy.email" }],
				},
			},
		});
	});

	it.each([undefined, null])(
		"keeps the project name everywhere while it is %s",
		async (displayName) => {
			const sent = await sendAll({ displayName });
			expect(await pageNames()).toEqual(expectedPageNames(PROJECT));
			expect(sent.map((email) => email.subject)).toEqual(subjects(PROJECT));
			expect(sent.map((email) => email.text)).toEqual(texts(PROJECT));
			expect(sent.map((email) => email.from)).toEqual(Array(5).fill(FROM));
		},
	);

	it("is shown on every page and in every email, not in the sender", async () => {
		const sent = await sendAll({ displayName: "Acme & Co" });
		expect(await pageNames()).toEqual(expectedPageNames("Acme &amp; Co"));
		expect(sent.map((email) => email.subject)).toEqual(subjects("Acme & Co"));
		expect(sent.map((email) => email.text)).toEqual(texts("Acme & Co"));
		for (const email of sent) {
			expect(email.from).toBe(FROM);
			expect(email.html).toContain("Acme &amp; Co</p>");
			expect(email.html).not.toContain(PROJECT);
		}
	});

	it("fills {{app_name}} in custom templates", async () => {
		const template = {
			subject: "News from {{app_name}}",
			heading: "Hi from {{app_name}}",
			body: "This is {{ app_name }}.",
		};
		const sent = await sendAll({
			displayName: "Acme",
			emailTemplates: {
				verify_email: template,
				magic_link: template,
				reset_password: template,
				email_code: template,
				password_changed: template,
			},
		});
		for (const email of sent) {
			expect(email.subject).toBe("News from Acme");
			expect(email.text).toContain("Hi from Acme\n\nThis is Acme.\n");
			expect(email.html).toContain("Hi from Acme</h1>");
		}
	});

	it("shows on the next request after a change", async () => {
		configure({ displayName: "Acme" });
		expect(await (await request("/sign-in")).text()).toContain("to Acme<");
		configure({ displayName: "Acme Two" });
		const page = await request("/sign-in");
		expect(page.headers.get("Cache-Control")).toBe("no-store");
		expect(await page.text()).toContain("to Acme Two<");
	});

	it.each([
		'<img src=x onerror="1">',
		"Acme\nBcc: x",
		"{{link}}",
		"https://acme.example/x",
		"=?utf-8?q?Acme?=",
		"Acme \\ Shop",
		"Ａｃｍｅ．ｃｏｍ",
		"acme。com",
		"０３０／１２３４５６７",
	])("falls back to the project name for stored %j", async (displayName) => {
		const sent = await sendAll({ displayName });
		expect(await pageNames()).toEqual(expectedPageNames(PROJECT));
		expect(sent.map((email) => email.subject)).toEqual(subjects(PROJECT));
		expect(sent.map((email) => email.text)).toEqual(texts(PROJECT));
		expect(sent.map((email) => email.from)).toEqual(Array(5).fill(FROM));
	});

	it.each(["Hotel:Nord", "Profile:One", "Season 2025/2026", "Ａｃｍｅ"])(
		"shows stored %j as typed on pages and in subjects, not in the sender",
		async (displayName) => {
			const sent = await sendAll({ displayName });
			expect(await pageNames()).toEqual(expectedPageNames(displayName));
			expect(sent.map((email) => email.subject)).toEqual(subjects(displayName));
			expect(sent.map((email) => email.text)).toEqual(texts(displayName));
			expect(sent.map((email) => email.from)).toEqual(Array(5).fill(FROM));
		},
	);

	it("changes the passkey prompt's name, never its relying party", async () => {
		const options = async (displayName: string | null) => {
			configure({ displayName });
			const res = await request("/passkey/register/options", {
				email: "grace@example.com",
			});
			expect(res.status).toBe(200);
			return ((await res.json()) as { options: { rp: unknown } }).options.rp;
		};
		expect(await options(null)).toEqual({
			name: PROJECT,
			id: "shop.example.com",
		});
		expect(await options("Acme")).toEqual({
			name: "Acme",
			id: "shop.example.com",
		});
	});
});
