import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db, eq, tables } from "@meetploy/db";

import { apiAuth } from "./config.js";
import { checkNewPasskey, checkNewSession } from "./session-check.js";

import type { GenericEndpointContext } from "better-auth";

const userId = `session-check-${crypto.randomUUID()}`;

async function createSession() {
	const [session] = await db
		.insert(tables.session)
		.values({
			userId,
			token: crypto.randomUUID(),
			expiresAt: new Date(Date.now() + 60_000),
		})
		.returning();
	return session;
}

async function addPasskey() {
	const credentialID = crypto.randomUUID();
	await db.insert(tables.passkey).values({
		userId,
		publicKey: "key",
		credentialID,
		counter: 0,
	});
	return credentialID;
}

async function context(
	path: string,
	request: {
		body?: object;
		params?: object;
		returned?: object;
		token?: string;
	},
): Promise<GenericEndpointContext> {
	const { authCookies, password, secret } = await apiAuth.$context;
	return {
		path,
		body: request.body,
		params: request.params,
		getSignedCookie: () => Promise.resolve(request.token ?? null),
		context: { authCookies, password, secret, returned: request.returned },
	} as unknown as GenericEndpointContext;
}

const ended = { status: "UNAUTHORIZED" };

describe("sessions and the sign-in method behind them", () => {
	beforeAll(async () => {
		await db.insert(tables.user).values({
			id: userId,
			name: "Session",
			email: `${userId}@example.com`,
		});
	});

	afterAll(async () => {
		await db.delete(tables.user).where(eq(tables.user.id, userId));
	});

	async function expectSession(ctx: GenericEndpointContext, kept: boolean) {
		const session = await createSession();
		const check = checkNewSession(ctx, session);
		if (kept) {
			await check;
		} else {
			await expect(check).rejects.toMatchObject(ended);
		}
		expect(
			!!(await db.query.session.findFirst({ where: { id: session.id } })),
		).toBe(kept);
	}

	it("keeps a passkey session while the passkey exists", async () => {
		const id = await addPasskey();
		const ctx = await context("/passkey/verify-authentication", {
			body: { response: { id } },
		});

		await expectSession(ctx, true);
		await db.delete(tables.passkey).where(eq(tables.passkey.credentialID, id));
		await expectSession(ctx, false);
	});

	it("keeps a provider session while the provider is linked", async () => {
		const ctx = await context("/callback/:id", { params: { id: "github" } });
		await db
			.insert(tables.account)
			.values({ userId, accountId: userId, providerId: "github" });

		await expectSession(ctx, true);
		await db.delete(tables.account).where(eq(tables.account.userId, userId));
		await expectSession(ctx, false);
	});

	it("keeps a password session while the password is current", async () => {
		const { password } = await apiAuth.$context;
		await db.insert(tables.account).values({
			userId,
			accountId: userId,
			providerId: "credential",
			password: await password.hash("Password123!"),
		});
		const signIn = async (value: string) =>
			await context("/sign-in/email", { body: { password: value } });

		await expectSession(await signIn("Password123!"), true);
		await expectSession(await signIn("Password456!"), false);
	});

	it("keeps a new passkey while the session that added it exists", async () => {
		const session = await createSession();
		const credentialID = await addPasskey();
		const ctx = await context("/passkey/verify-registration", {
			returned: { credentialID },
			token: session.token,
		});
		const passkey = async () =>
			await db.query.passkey.findFirst({ where: { credentialID } });

		await checkNewPasskey(ctx);
		expect(await passkey()).toBeDefined();

		await db.delete(tables.session).where(eq(tables.session.id, session.id));
		await expect(checkNewPasskey(ctx)).rejects.toMatchObject(ended);
		expect(await passkey()).toBeUndefined();
	});

	it("checks a new passkey after its registration", async () => {
		const credentialID = await addPasskey();
		const after = apiAuth.options.hooks.after(
			await context("/passkey/verify-registration", {
				returned: { credentialID },
			}),
		);

		await expect(after).rejects.toMatchObject(ended);
		expect(
			await db.query.passkey.findFirst({ where: { credentialID } }),
		).toBeUndefined();
	});
});
