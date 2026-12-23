import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { apiAuth } from "@/auth/config.js";
import {
	requestEmailChange,
	verifyEmailChange,
} from "@/services/email-change.js";

import {
	db,
	eq,
	exchangeDeploymentAccessCode,
	issueDeploymentAccessCode,
	OrganizationRole,
	ProjectKind,
	sql,
	tables,
	verifyDeploymentAccessSession,
} from "@meetploy/db";

const mail = vi.hoisted(() => {
	process.env.GITHUB_CLIENT_ID = "client-id";
	process.env.GITHUB_CLIENT_SECRET = "client-secret";
	return { tokens: [] as string[], texts: [] as string[] };
});
vi.mock("@/utils/email.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	sendPasswordReset: ({ token }: { token: string }) => {
		mail.tokens.push(token);
		return Promise.resolve();
	},
	sendEmail: ({ text }: { text: string }) => {
		mail.texts.push(text);
		return Promise.resolve(true);
	},
}));

const password = "Password123!";
const newPassword = "NewPassword123!";
const emails: string[] = [];
const organizationIds: string[] = [];

function gate() {
	let open: () => void = () => undefined;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { open, opened };
}

function cookiesOf(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");
}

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
		cookie: cookiesOf(response),
	};
}

async function requestReset(email: string): Promise<string> {
	const sent = mail.tokens.length;
	await auth("POST", "/request-password-reset", { body: { email } });
	await vi.waitFor(() => expect(mail.tokens.length).toBe(sent + 1));
	return mail.tokens[sent];
}

async function resetPassword(email: string): Promise<void> {
	const token = await requestReset(email);
	const response = await auth("POST", "/reset-password", {
		body: { token, newPassword },
	});
	expect(response.status).toBe(200);
}

async function sessionsOf(userId: string) {
	return await db.query.session.findMany({
		where: { userId },
		columns: { id: true },
	});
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
		mail.texts.length = 0;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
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

		const session = async (cookie: string) =>
			await apiAuth.api.getSession({
				headers: new Headers({ Cookie: cookie }),
			});
		expect(await session(user.cookie)).toBeNull();
		expect((await session(other.cookie))?.user.id).toBe(other.id);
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

	it("ends an email change that was not confirmed", async () => {
		const user = await createUser(false);
		await requestEmailChange(user, `new-${user.email}`);
		const token = /token=([a-f0-9]{64})/.exec(mail.texts[0])?.[1] ?? "";
		expect(token).not.toBe("");

		await resetPassword(user.email);

		await expect(verifyEmailChange(user.id, token)).rejects.toMatchObject({
			status: 400,
		});
		expect(
			await db.query.user.findFirst({
				where: { id: user.id },
				columns: { email: true },
			}),
		).toEqual({ email: user.email });
	});

	it("signs the user out of protected deployments", async () => {
		const user = await createUser(true);
		const other = await createUser(true);
		const organizationId = `org-${user.id}`;
		const projectId = `project-${user.id}`;
		organizationIds.push(organizationId);
		await db
			.insert(tables.organization)
			.values({ id: organizationId, name: "Reset" });
		await db.insert(tables.userOrganization).values(
			[user, other].map(({ id }) => ({
				userId: id,
				organizationId,
				role: OrganizationRole.OWNER,
			})),
		);
		await db.insert(tables.project).values({
			id: projectId,
			organizationId,
			name: "Reset",
			kind: ProjectKind.DYNAMIC,
			deploymentUrl: projectId.toLowerCase(),
		});
		const scope = { projectId, host: "reset.example.com" };
		const signIn = async (userId: string) => {
			const access = await exchangeDeploymentAccessCode(
				await issueDeploymentAccessCode(userId, scope),
				scope,
			);
			return access?.token ?? "";
		};
		const token = await signIn(user.id);
		const otherToken = await signIn(other.id);
		const code = await issueDeploymentAccessCode(user.id, scope);
		expect(await verifyDeploymentAccessSession(token, scope)).not.toBeNull();

		await resetPassword(user.email);

		expect(await verifyDeploymentAccessSession(token, scope)).toBeNull();
		expect(await exchangeDeploymentAccessCode(code, scope)).toBeNull();
		expect(
			await verifyDeploymentAccessSession(otherToken, scope),
		).toMatchObject({ userId: other.id });
	});

	it("applies the new password to a sign-in that is still running", async () => {
		const user = await createUser(true);
		const { password: hasher } = await apiAuth.$context;
		const verify = hasher.verify;
		const checked = gate();
		const resume = gate();
		vi.spyOn(hasher, "verify").mockImplementationOnce(async (input) => {
			const valid = await verify(input);
			checked.open();
			await resume.opened;
			return valid;
		});
		const signIn = auth("POST", "/sign-in/email", {
			body: { email: user.email, password },
		});
		await checked.opened;

		await resetPassword(user.email);
		resume.open();

		expect((await signIn).status).toBe(401);
		expect(await sessionsOf(user.id)).toEqual([]);
	});

	it.each([
		{ name: "links a provider while the session is active", reset: false },
		{ name: "drops a link whose session ended", reset: true },
	])("$name", async ({ reset }) => {
		const user = await createUser(true);
		await db
			.delete(tables.account)
			.where(eq(tables.account.accountId, `github-${user.id}`));
		const started = await auth("POST", "/link-social", {
			cookie: user.cookie,
			body: {
				provider: "github",
				callbackURL: "http://localhost:3002/dashboard",
			},
		});
		const { url } = (await started.json()) as { url: string };
		const state = new URL(url).searchParams.get("state") ?? "";
		const exchanging = gate();
		const resume = gate();
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const target = new URL(input instanceof Request ? input.url : input);
			if (target.pathname === "/login/oauth/access_token") {
				exchanging.open();
				await resume.opened;
				return Response.json({ access_token: "token", token_type: "bearer" });
			}
			const email = `github-${user.email}`;
			return target.pathname === "/user/emails"
				? Response.json([{ email, primary: true, verified: true }])
				: Response.json({ id: user.id, login: "reset", name: "Reset", email });
		});
		const callback = auth(
			"GET",
			`/callback/github?code=code&state=${encodeURIComponent(state)}`,
			{ cookie: `${user.cookie}; ${cookiesOf(started)}` },
		);
		await exchanging.opened;

		if (reset) {
			await resetPassword(user.email);
		}
		resume.open();

		expect((await callback).headers.get("location")).toBe(
			"http://localhost:3002/dashboard",
		);
		expect((await signInMethods(user.id)).providers).toEqual(
			reset ? ["credential"] : ["credential", "github"],
		);
	});

	it("ends the session of a code exchange that is still running", async () => {
		const user = await createUser(true);
		const expiresAt = new Date(Date.now() + 60_000);
		const [code] = await db
			.insert(tables.oauthAuthorizationCode)
			.values({
				userId: user.id,
				code: crypto.randomUUID(),
				clientId: "cli",
				redirectUri: "http://localhost:9999/callback",
				expiresAt,
			})
			.returning();
		const exchanging = gate();
		const resume = gate();
		const exchange = db.transaction(async (tx) => {
			await tx
				.update(tables.oauthAuthorizationCode)
				.set({ used: true })
				.where(eq(tables.oauthAuthorizationCode.id, code.id));
			await tx
				.insert(tables.session)
				.values({ userId: user.id, token: crypto.randomUUID(), expiresAt });
			exchanging.open();
			await resume.opened;
		});
		await exchanging.opened;

		const reset = resetPassword(user.email);
		await vi.waitFor(
			async () => {
				const { rows } = await db.execute(
					sql`SELECT 1 FROM pg_locks WHERE NOT granted AND transactionid IS NOT NULL`,
				);
				expect(rows.length).toBeGreaterThan(0);
			},
			{ timeout: 5000 },
		);
		resume.open();
		await Promise.all([exchange, reset]);

		expect(await sessionsOf(user.id)).toEqual([]);
	});

	it("ends sessions before the new password applies", async () => {
		const user = await createUser(true);
		const token = await requestReset(user.email);
		vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("unavailable"));

		const response = await auth("POST", "/reset-password", {
			body: { token, newPassword },
		});

		expect(response.status).toBe(500);
		expect(await sessionsOf(user.id)).toEqual([]);
	});
});
