import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { apiAuth } from "@/auth/config.js";
import { deploymentAccess } from "@/routes/deployment-access.js";
import {
	requestEmailChange,
	verifyEmailChange,
} from "@/services/email-change.js";

import {
	and,
	db,
	DeploymentProtection,
	eq,
	exchangeDeploymentAccessCode,
	issueDeploymentAccessCode,
	OrganizationRole,
	sql,
	tables,
	verifyDeploymentAccessSession,
} from "@meetploy/db";
import { getPlatformDomain } from "@meetploy/shared";

import { endSessionsAfterPasswordReset } from "./password-reset.js";

import type { ServerTypes } from "@/vars.js";

const mail = vi.hoisted(() => {
	process.env.GITHUB_CLIENT_ID = "client-id";
	process.env.GITHUB_CLIENT_SECRET = "client-secret";
	return { tokens: [] as string[], texts: [] as string[] };
});
vi.mock("@/utils/email.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	sendEmail: ({ text }: { text: string }) => {
		mail.texts.push(text);
		return Promise.resolve(true);
	},
	sendPasswordReset: ({ token }: { token: string }) => {
		mail.tokens.push(token);
		return Promise.resolve();
	},
}));

const password = "Password123!";
const newPassword = "NewPassword123!";
const emails: string[] = [];
const organizationIds: string[] = [];

async function auth(
	method: "GET" | "POST",
	path: string,
	{ body, cookie = "" }: { body?: object; cookie?: string } = {},
): Promise<Response> {
	return await apiAuth.handler(
		new Request(`http://localhost:4002/auth${path}`, {
			method,
			headers: {
				"Content-Type": "application/json",
				Origin: "http://localhost:3002",
				Cookie: cookie,
				"CF-Connecting-IP": `10.${crypto
					.getRandomValues(new Uint8Array(3))
					.join(".")}`,
			},
			body: body && JSON.stringify(body),
		}),
	);
}

async function createUser(emailVerified: boolean) {
	const email = `reset-${crypto.randomUUID()}@example.com`;
	emails.push(email);
	const [user] = await db
		.insert(tables.user)
		.values({ name: "Reset", email })
		.returning();
	const { password: hasher } = await apiAuth.$context;
	await db.insert(tables.account).values([
		{
			accountId: user.id,
			providerId: "credential",
			userId: user.id,
			password: await hasher.hash(password),
		},
		{
			accountId: `github-${user.id}`,
			providerId: "github",
			userId: user.id,
		},
	]);
	await db.insert(tables.passkey).values({
		userId: user.id,
		publicKey: "key",
		credentialID: `passkey-${user.id}`,
		counter: 0,
	});
	const response = await auth("POST", "/sign-in/email", {
		body: { email, password },
	});
	expect(response.status).toBe(200);
	await db
		.update(tables.user)
		.set({ emailVerified })
		.where(eq(tables.user.id, user.id));
	return {
		id: user.id,
		email,
		cookie: response.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; "),
	};
}

async function createProject(userId: string) {
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: "Reset" })
		.returning();
	organizationIds.push(organization.id);
	await db.insert(tables.userOrganization).values({
		userId,
		organizationId: organization.id,
		role: OrganizationRole.OWNER,
	});
	const deploymentUrl = `reset-${organization.id.toLowerCase()}`;
	const [project] = await db
		.insert(tables.project)
		.values({
			name: deploymentUrl,
			organizationId: organization.id,
			deploymentUrl,
		})
		.returning();
	return {
		projectId: project.id,
		host: `${deploymentUrl}.${getPlatformDomain(process.env)}`,
	};
}

async function requestReset(email: string): Promise<string> {
	const sent = mail.tokens.length;
	await auth("POST", "/request-password-reset", { body: { email } });
	await vi.waitFor(() => expect(mail.tokens.length).toBe(sent + 1));
	return mail.tokens[sent];
}

async function submitReset(token: string): Promise<number> {
	const response = await auth("POST", "/reset-password", {
		body: { token, newPassword },
	});
	return response.status;
}

async function resetPassword(email: string): Promise<void> {
	expect(await submitReset(await requestReset(email))).toBe(200);
}

const changedPassword = "ChangedPassword123!";

async function changePassword(cookie: string, body: object = {}) {
	return await auth("POST", "/change-password", {
		cookie,
		body: {
			currentPassword: password,
			newPassword: changedPassword,
			...body,
		},
	});
}

async function signIn(email: string, value: string): Promise<number> {
	return (
		await auth("POST", "/sign-in/email", { body: { email, password: value } })
	).status;
}

/** Resolves once a query on the table waits for another transaction. */
async function waitForLock(table: string): Promise<void> {
	await vi.waitFor(
		async () => {
			const { rows } = await db.execute(
				sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like ${`%"${table}"%`}`,
			);
			expect(rows.length).toBeGreaterThan(0);
		},
		{ timeout: 5000, interval: 20 },
	);
}

/** Finishes a GitHub sign-in or link that `start` began. */
async function githubCallback(
	start: Response,
	options: {
		accountId: string;
		email: string;
		cookie?: string;
		during?: () => Promise<void>;
	},
): Promise<Response> {
	const { url } = (await start.json()) as { url: string };
	const state = new URL(url).searchParams.get("state") ?? "";
	const cookies = start.headers
		.getSetCookie()
		.map((value) => value.split(";")[0]);
	vi.stubGlobal("fetch", async (input: string | URL | Request) => {
		const target = input instanceof Request ? input.url : String(input);
		if (target.includes("access_token")) {
			return Response.json({ access_token: "token", token_type: "bearer" });
		}
		if (target.includes("emails")) {
			return Response.json([
				{ email: options.email, primary: true, verified: true },
			]);
		}
		await options.during?.();
		return Response.json({
			id: options.accountId,
			login: "octocat",
			email: options.email,
		});
	});
	try {
		return await auth("GET", `/callback/github?code=code&state=${state}`, {
			cookie: [options.cookie ?? "", ...cookies].join("; "),
		});
	} finally {
		vi.unstubAllGlobals();
	}
}

async function signInWithGitHub(user: { id: string; email: string }) {
	return await githubCallback(
		await auth("POST", "/sign-in/social", {
			body: {
				provider: "github",
				callbackURL: "http://localhost:3002/dashboard",
			},
		}),
		{ accountId: `github-${user.id}`, email: user.email },
	);
}

async function sessionId(userId: string): Promise<string> {
	const session = await db.query.session.findFirst({
		where: { userId: { eq: userId } },
		columns: { id: true },
	});
	return session?.id ?? "";
}

async function sessionCount(userId: string): Promise<number> {
	return (
		await db.query.session.findMany({
			where: { userId: { eq: userId } },
			columns: { id: true },
		})
	).length;
}

async function currentUserId(cookie: string): Promise<string | undefined> {
	const session = await apiAuth.api.getSession({
		headers: new Headers({ Cookie: cookie }),
	});
	return session?.user.id;
}

async function signInMethods(userId: string) {
	const accounts = await db.query.account.findMany({
		where: { userId: { eq: userId } },
		columns: { providerId: true },
	});
	const passkeys = await db.query.passkey.findMany({
		where: { userId: { eq: userId } },
		columns: { id: true },
	});
	return {
		providers: accounts.map(({ providerId }) => providerId).sort(),
		passkeys: passkeys.length,
	};
}

describe("password reset", () => {
	beforeEach(() => {
		mail.tokens.length = 0;
	});

	afterAll(async () => {
		for (const email of emails) {
			await db.delete(tables.user).where(eq(tables.user.email, email));
		}
		for (const id of organizationIds) {
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, id));
		}
	});

	it("signs the user out everywhere and accepts the new password", async () => {
		const user = await createUser(true);
		const other = await createUser(true);
		const expiresAt = new Date(Date.now() + 60_000);
		const [grant] = await db
			.insert(tables.nativeOauthGrant)
			.values({ userId: user.id, clientId: "app", scope: "openid", expiresAt })
			.returning();
		await db.insert(tables.oauthAuthorizationCode).values({
			userId: user.id,
			code: crypto.randomUUID(),
			clientId: "cli",
			redirectUri: "http://localhost:9999/callback",
			expiresAt,
		});

		await resetPassword(user.email);

		expect(await currentUserId(user.cookie)).toBeUndefined();
		expect(await currentUserId(other.cookie)).toBe(other.id);
		expect(
			await db.query.nativeOauthGrant.findFirst({
				where: { id: { eq: grant.id } },
			}),
		).toMatchObject({ revokedAt: expect.any(Date) as Date });
		expect(
			await db.query.oauthAuthorizationCode.findMany({
				where: { userId: { eq: user.id } },
			}),
		).toEqual([]);

		const signIn = async (value: string) =>
			(
				await auth("POST", "/sign-in/email", {
					body: { email: user.email, password: value },
				})
			).status;
		expect(await signIn(password)).toBe(401);
		expect(await signIn(newPassword)).toBe(200);
	});

	it("keeps the providers and passkeys of a verified address", async () => {
		const user = await createUser(true);

		await resetPassword(user.email);

		expect(await signInMethods(user.id)).toEqual({
			providers: ["credential", "github"],
			passkeys: 1,
		});
	});

	it("leaves only the password on an address that was not verified", async () => {
		const user = await createUser(false);

		await resetPassword(user.email);

		expect(await signInMethods(user.id)).toEqual({
			providers: ["credential"],
			passkeys: 0,
		});
	});

	it("ends an email change that was in progress", async () => {
		const user = await createUser(true);
		await requestEmailChange(
			user,
			`new-${user.email}`,
			await sessionId(user.id),
		);
		const token = /token=(\w+)/.exec(mail.texts.at(-1) ?? "")?.[1] ?? "";

		await resetPassword(user.email);

		await expect(verifyEmailChange(user.id, token)).rejects.toMatchObject({
			status: 400,
		});
		expect(
			await db.query.user.findFirst({ where: { id: { eq: user.id } } }),
		).toMatchObject({ email: user.email });
	});

	it("signs the user out of protected deployments", async () => {
		const user = await createUser(true);
		const scope = await createProject(user.id);
		const signIn = async () =>
			await exchangeDeploymentAccessCode(
				await issueDeploymentAccessCode(user.id, scope),
				scope,
			);
		const session = (await signIn())?.token ?? "";
		const code = await issueDeploymentAccessCode(user.id, scope);
		expect(await verifyDeploymentAccessSession(session, scope)).toMatchObject({
			userId: user.id,
		});

		await resetPassword(user.email);

		expect(await verifyDeploymentAccessSession(session, scope)).toBeNull();
		expect(await exchangeDeploymentAccessCode(code, scope)).toBeNull();

		for (let round = 0; round < 10; round++) {
			const pending = await issueDeploymentAccessCode(user.id, scope);
			const [exchanged] = await Promise.all([
				exchangeDeploymentAccessCode(pending, scope),
				endSessionsAfterPasswordReset(user.id),
			]);
			expect(
				await verifyDeploymentAccessSession(exchanged?.token ?? "", scope),
			).toBeNull();
		}
	});

	it("ends sessions even when the rest of the clean-up fails", async () => {
		const user = await createUser(false);
		const token = await requestReset(user.email);
		const transaction = vi
			.spyOn(db, "transaction")
			.mockRejectedValue(new Error("database unavailable"));

		expect(await submitReset(token)).toBe(500);
		transaction.mockRestore();
		expect(await currentUserId(user.cookie)).toBeUndefined();

		await resetPassword(user.email);
		expect(await signInMethods(user.id)).toEqual({
			providers: ["credential"],
			passkeys: 0,
		});
	});

	it("ends account links that were in progress", async () => {
		const user = await createUser(false);
		const link = async () =>
			await auth("POST", "/link-social", {
				cookie: user.cookie,
				body: {
					provider: "github",
					callbackURL: "http://localhost:3002/dashboard",
				},
			});
		const pending = async () =>
			(await db.query.verification.findMany()).filter(({ value }) =>
				value.includes(user.id),
			).length;
		expect((await link()).status).toBe(200);
		expect(await pending()).toBeGreaterThan(0);

		await resetPassword(user.email);

		expect(await pending()).toBe(0);
		expect((await link()).status).toBe(401);
		expect(
			(
				await auth("GET", "/passkey/generate-register-options", {
					cookie: user.cookie,
				})
			).status,
		).toBe(401);
	});

	it("ends a sign-in with the old password that was still running", async () => {
		const user = await createUser(true);
		const old = [password, newPassword];
		for (let round = 0; round < 6; round++) {
			const token = await requestReset(user.email);
			const [, , status] = await Promise.all([
				...[0, 1].map(
					async () =>
						await auth("POST", "/sign-in/email", {
							body: { email: user.email, password: old[round % 2] },
						}),
				),
				auth("POST", "/reset-password", {
					body: { token, newPassword: old[(round + 1) % 2] },
				}).then((response) => response.status),
			]);

			expect(status).toBe(200);
			expect(await sessionCount(user.id)).toBe(0);
		}
	});

	it("drops a password change that was still running", async () => {
		const user = await createUser(true);
		const token = await requestReset(user.email);

		await Promise.all([
			...[0, 1, 2].map(async () => await changePassword(user.cookie)),
			submitReset(token),
		]);

		expect(await sessionCount(user.id)).toBe(0);
		expect(await signIn(user.email, changedPassword)).toBe(401);
	});

	it("drops a password that is stored after the session ended", async () => {
		const user = await createUser(true);
		let change: Promise<Response> | undefined;

		await db.transaction(async (tx) => {
			await tx
				.select()
				.from(tables.account)
				.where(eq(tables.account.userId, user.id))
				.for("update");
			change = changePassword(user.cookie);
			await waitForLock("account");
			await tx.delete(tables.session).where(eq(tables.session.userId, user.id));
		});

		expect((await change)?.status).toBe(401);
		expect(await signIn(user.email, password)).toBe(401);
		expect(await signIn(user.email, changedPassword)).toBe(401);
	});

	it.each([true, false])(
		"changes the password and keeps the session (other sessions end: %s)",
		async (revokeOtherSessions) => {
			const user = await createUser(true);
			const other = await createUser(true);
			expect(await signIn(user.email, password)).toBe(200);

			const response = await changePassword(user.cookie, {
				revokeOtherSessions,
			});

			expect(response.status).toBe(200);
			expect(await currentUserId(user.cookie)).toBe(user.id);
			expect(await sessionCount(user.id)).toBe(revokeOtherSessions ? 1 : 2);
			expect(await sessionCount(other.id)).toBe(1);
			expect(await signIn(user.email, password)).toBe(401);
			expect(await signIn(user.email, changedPassword)).toBe(200);
		},
	);

	it.each([{ currentPassword: "WrongPassword123!" }, { newPassword: "short" }])(
		"keeps the sessions when the password is not changed",
		async (body) => {
			const user = await createUser(true);
			expect(await signIn(user.email, password)).toBe(200);
			await db
				.update(tables.session)
				.set({ expiresAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000) })
				.where(eq(tables.session.userId, user.id));

			const response = await changePassword(user.cookie, {
				revokeOtherSessions: true,
				...body,
			});

			expect(response.status).toBe(400);
			expect(await currentUserId(user.cookie)).toBe(user.id);
			expect(await sessionCount(user.id)).toBe(2);
		},
	);

	it("finishes the clean-up when the database resolves a deadlock", async () => {
		const user = await createUser(false);
		const token = await requestReset(user.email);
		let reset: Promise<number> | undefined;

		await db.transaction(async (tx) => {
			await tx
				.select()
				.from(tables.passkey)
				.where(eq(tables.passkey.userId, user.id))
				.for("update");
			reset = submitReset(token);
			await waitForLock("passkey");
			await tx
				.select()
				.from(tables.user)
				.where(eq(tables.user.id, user.id))
				.for("share");
		});

		expect(await reset).toBe(200);
		expect(await signInMethods(user.id)).toEqual({
			providers: ["credential"],
			passkeys: 0,
		});
	});

	it("ends a provider sign-in whose provider was removed meanwhile", async () => {
		const user = await createUser(true);
		const sessions = await sessionCount(user.id);
		let callback: Promise<Response> | undefined;

		await db.transaction(async (tx) => {
			await tx
				.delete(tables.account)
				.where(
					and(
						eq(tables.account.userId, user.id),
						eq(tables.account.providerId, "github"),
					),
				);
			callback = signInWithGitHub(user);
			await waitForLock("account");
		});

		const response = await callback;
		expect(response?.status).toBe(302);
		expect(response?.headers.get("location")).toContain("/auth/error?");
		expect(response?.headers.get("set-cookie")).not.toContain("session_token");
		expect(await sessionCount(user.id)).toBe(sessions);
	});

	it("ends a provider sign-in whose provider was linked again meanwhile", async () => {
		const user = await createUser(false);
		const sessions = await sessionCount(user.id);
		let callback: Promise<Response> | undefined;

		await db.transaction(async (tx) => {
			await tx
				.select()
				.from(tables.user)
				.where(eq(tables.user.id, user.id))
				.for("update");
			callback = signInWithGitHub({
				id: user.id,
				email: "octocat@example.com",
			});
			await waitForLock("session");
			await tx
				.delete(tables.account)
				.where(
					and(
						eq(tables.account.userId, user.id),
						eq(tables.account.providerId, "github"),
					),
				);
			await tx.insert(tables.account).values({
				accountId: `github-${user.id}`,
				providerId: "github",
				userId: user.id,
			});
		});

		await callback;
		expect(await sessionCount(user.id)).toBe(sessions);
	});

	it("ends a provider sign-in that used a link which was not kept", async () => {
		const user = await createUser(false);
		await db
			.delete(tables.account)
			.where(eq(tables.account.accountId, `github-${user.id}`));
		const start = await auth("POST", "/link-social", {
			cookie: user.cookie,
			body: {
				provider: "github",
				callbackURL: "http://localhost:3002/dashboard",
			},
		});
		// Better Auth refuses a link for a session that already ended, so the
		// reset lands after that check, just before the provider is stored.
		const create = db.insert.bind(db);
		const insert = vi.spyOn(db, "insert").mockImplementation((table) => {
			const query = create(table);
			if ((table as unknown) !== tables.account) {
				return query;
			}
			const values = query.values.bind(query);
			query.values = ((...args: Parameters<typeof values>) => {
				const statement = values(...args);
				const execute = statement.execute.bind(statement);
				statement.execute = (async (...input: Parameters<typeof execute>) => {
					await resetPassword(user.email);
					return await execute(...input);
				}) as typeof execute;
				return statement;
			}) as typeof values;
			return query;
		});
		const remove = db.delete.bind(db);
		let signedIn = false;
		const spy = vi.spyOn(db, "delete").mockImplementation((table) => {
			const query = remove(table);
			if ((table as unknown) !== tables.account || signedIn) {
				return query;
			}
			signedIn = true;
			return {
				where: async (condition: Parameters<typeof query.where>[0]) => {
					await signInWithGitHub(user);
					expect(await sessionCount(user.id)).toBe(1);
					await query.where(condition);
				},
			} as unknown as typeof query;
		});

		await githubCallback(start, {
			accountId: `github-${user.id}`,
			email: user.email,
			cookie: user.cookie,
		});
		insert.mockRestore();
		spy.mockRestore();

		expect(signedIn).toBe(true);
		expect(await sessionCount(user.id)).toBe(0);
		expect((await signInMethods(user.id)).providers).toEqual(["credential"]);
	});

	it("does not link a provider for a session that ended meanwhile", async () => {
		const user = await createUser(true);
		await db
			.delete(tables.account)
			.where(
				and(
					eq(tables.account.userId, user.id),
					eq(tables.account.providerId, "github"),
				),
			);
		const callback = async (during: () => Promise<void>) => {
			const start = await auth("POST", "/link-social", {
				cookie: user.cookie,
				body: {
					provider: "github",
					callbackURL: "http://localhost:3002/dashboard",
				},
			});
			return await githubCallback(start, {
				accountId: user.id,
				email: "octocat@example.com",
				cookie: user.cookie,
				during,
			});
		};

		await callback(async () => {
			await resetPassword(user.email);
		});
		expect((await signInMethods(user.id)).providers).toEqual(["credential"]);

		const signIn = await auth("POST", "/sign-in/email", {
			body: { email: user.email, password: newPassword },
		});
		user.cookie = signIn.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		await callback(() => Promise.resolve());
		expect((await signInMethods(user.id)).providers).toEqual([
			"credential",
			"github",
		]);
	});

	it("hands out nothing for a session that ended meanwhile", async () => {
		const user = await createUser(true);
		const scope = await createProject(user.id);
		await db
			.update(tables.project)
			.set({ deploymentProtection: DeploymentProtection.ALL })
			.where(eq(tables.project.id, scope.projectId));
		const session = await db.query.session.findFirst({
			where: { userId: { eq: user.id } },
		});
		const app = new OpenAPIHono<ServerTypes>();
		app.use("*", async (c, next) => {
			c.set("user", { id: user.id } as ServerTypes["Variables"]["user"]);
			c.set("session", session as ServerTypes["Variables"]["session"]);
			await next();
		});
		app.route("/deployment-access", deploymentAccess);
		const grant = async () =>
			(
				await app.request("/deployment-access/grant", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						projectId: scope.projectId,
						origin: `https://${scope.host}`,
					}),
				})
			).status;
		const changeEmail = async () => {
			await requestEmailChange(user, `new-${user.email}`, session?.id ?? "");
		};
		expect(await grant()).toBe(200);
		await changeEmail();
		const sent = mail.texts.length;

		await resetPassword(user.email);

		expect(await grant()).toBe(401);
		await expect(changeEmail()).rejects.toMatchObject({ status: 401 });
		expect(mail.texts.length).toBe(sent);
	});
});
