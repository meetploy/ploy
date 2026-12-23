import { APIError, getOAuthState } from "better-auth/api";
import { HTTPException } from "hono/http-exception";

import { and, db, eq, tables } from "@meetploy/db";

import type { GenericEndpointContext } from "better-auth";

const signInAgain = () =>
	new APIError("UNAUTHORIZED", {
		message: "Your session has ended. Sign in again.",
	});

/** Waits for a sign-out in progress, so its result counts. */
async function sessionExists(
	where: ReturnType<typeof eq> | ReturnType<typeof and>,
): Promise<boolean> {
	const sessions = await db
		.select({ id: tables.session.id })
		.from(tables.session)
		.where(where)
		.for("share");
	return sessions.length > 0;
}

/**
 * Call after storing something that acts for the user later (a sign-in code,
 * an email change) and before handing it out: the session may have ended while
 * the request was running.
 */
export async function assertSessionActive(sessionId: string): Promise<void> {
	if (!(await sessionExists(eq(tables.session.id, sessionId)))) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
}

async function hasSession(
	ctx: GenericEndpointContext,
	userId?: string,
): Promise<boolean> {
	const token = await ctx.getSignedCookie(
		ctx.context.authCookies.sessionToken.name,
		ctx.context.secret,
	);
	return token
		? await sessionExists(
				and(
					eq(tables.session.token, token),
					userId ? eq(tables.session.userId, userId) : undefined,
				),
			)
		: false;
}

/** A provider stays linked only while the session that linked it is active. */
export async function checkLinkedAccount(
	account: { id: string; userId: string },
	ctx: GenericEndpointContext | null,
): Promise<void> {
	if (ctx?.path !== "/callback/:id" || !(await getOAuthState())?.link) {
		return;
	}
	if (!(await hasSession(ctx, account.userId))) {
		await db.delete(tables.account).where(eq(tables.account.id, account.id));
		throw signInAgain();
	}
}

/** A password change counts only while the session that asked is active. */
export async function checkPasswordChange(
	ctx: GenericEndpointContext | null,
	changedAccountId?: string,
): Promise<void> {
	if (ctx?.path !== "/change-password" || (await hasSession(ctx))) {
		return;
	}
	if (changedAccountId) {
		await db
			.update(tables.account)
			.set({ password: null })
			.where(eq(tables.account.id, changedAccountId));
	}
	throw signInAgain();
}

/** A new passkey stays only while the session that added it is active. */
export async function checkNewPasskey(
	ctx: GenericEndpointContext,
): Promise<void> {
	const { returned: added } = ctx.context as {
		returned?: { credentialID?: string };
	};
	if (
		ctx.path !== "/passkey/verify-registration" ||
		!added?.credentialID ||
		(await hasSession(ctx))
	) {
		return;
	}
	await db
		.delete(tables.passkey)
		.where(eq(tables.passkey.credentialID, added.credentialID));
	throw signInAgain();
}

async function signInMethodExists(
	ctx: GenericEndpointContext,
	userId: string,
): Promise<boolean> {
	switch (ctx.path) {
		case "/sign-in/email":
		case "/change-password": {
			const body = ctx.body as { password?: string; newPassword?: string };
			const account = await db.query.account.findFirst({
				where: { userId: { eq: userId }, providerId: { eq: "credential" } },
				columns: { password: true },
			});
			return (
				!!account?.password &&
				(await ctx.context.password.verify({
					hash: account.password,
					password: body.newPassword ?? body.password ?? "",
				}))
			);
		}
		case "/callback/:id":
			return !!(await db.query.account.findFirst({
				where: {
					userId: { eq: userId },
					providerId: { eq: (ctx.params as { id: string }).id },
				},
				columns: { id: true },
			}));
		case "/passkey/verify-authentication":
			return !!(await db.query.passkey.findFirst({
				where: {
					userId: { eq: userId },
					credentialID: {
						eq: (ctx.body as { response: { id: string } }).response.id,
					},
				},
				columns: { id: true },
			}));
		default:
			return true;
	}
}

/**
 * Ends a new session again when the password, provider or passkey behind it was
 * replaced while the sign-in was running.
 */
export async function checkNewSession(
	ctx: GenericEndpointContext,
	session: { token: string; userId: string },
): Promise<void> {
	if (!(await signInMethodExists(ctx, session.userId))) {
		await db
			.delete(tables.session)
			.where(eq(tables.session.token, session.token));
		throw signInAgain();
	}
}
