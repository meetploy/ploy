import { APIError, getOAuthState } from "better-auth/api";
import { HTTPException } from "hono/http-exception";

import { and, db, eq, gte, ne, tables } from "@meetploy/db";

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

async function sessionToken(ctx: GenericEndpointContext) {
	return await ctx.getSignedCookie(
		ctx.context.authCookies.sessionToken.name,
		ctx.context.secret,
	);
}

async function hasSession(
	ctx: GenericEndpointContext,
	userId?: string,
): Promise<boolean> {
	const token = await sessionToken(ctx);
	return token
		? await sessionExists(
				and(
					eq(tables.session.token, token),
					userId ? eq(tables.session.userId, userId) : undefined,
				),
			)
		: false;
}

const usedSignInMethods = new WeakMap<object, string>();

/** Remembers the row of the provider that a callback signs in with. */
export function rememberAccount(
	account: { id: string } | null,
	ctx: GenericEndpointContext | null,
): void {
	if (ctx?.path === "/callback/:id" && account) {
		usedSignInMethods.set(ctx.context, account.id);
	}
}

/** Remembers the row of the passkey that a request signs in with. */
export async function rememberPasskey(
	ctx: GenericEndpointContext,
): Promise<void> {
	const { response } = (ctx.body ?? {}) as { response?: { id?: unknown } };
	if (
		ctx.path !== "/passkey/verify-authentication" ||
		typeof response?.id !== "string"
	) {
		return;
	}
	const passkey = await db.query.passkey.findFirst({
		where: { credentialID: { eq: response.id } },
		columns: { id: true },
	});
	if (passkey) {
		usedSignInMethods.set(ctx.context, passkey.id);
	}
}

const CLOCK_TOLERANCE_MS = 10_000;

/**
 * Call after removing a sign-in method that should not have been added: a
 * sign-in may have used it while it was there.
 */
async function endSessionsSince(userId: string, addedAt: Date): Promise<void> {
	await db
		.delete(tables.session)
		.where(
			and(
				eq(tables.session.userId, userId),
				gte(
					tables.session.createdAt,
					new Date(addedAt.getTime() - CLOCK_TOLERANCE_MS),
				),
			),
		);
}

/** A provider stays linked only while the session that linked it is active. */
export async function checkLinkedAccount(
	account: { id: string; userId: string; createdAt: Date },
	ctx: GenericEndpointContext | null,
): Promise<void> {
	if (ctx?.path !== "/callback/:id" || !(await getOAuthState())?.link) {
		return;
	}
	if (!(await hasSession(ctx, account.userId))) {
		await db.delete(tables.account).where(eq(tables.account.id, account.id));
		await endSessionsSince(account.userId, account.createdAt);
		throw signInAgain();
	}
}

const endsOtherSessions = new WeakSet<object>();

/**
 * Better Auth ends all sessions, the current one included, before it stores the
 * new password. The other sessions end in `checkPasswordChange` instead, once
 * the password is stored.
 */
export function keepCurrentSession(ctx: GenericEndpointContext) {
	const body = ctx.body as { revokeOtherSessions?: unknown } | undefined;
	if (ctx.path !== "/change-password" || body?.revokeOtherSessions !== true) {
		return;
	}
	endsOtherSessions.add(ctx.context);
	return { context: { body: { ...body, revokeOtherSessions: false } } };
}

/** A password change counts only while the session that asked is active. */
export async function checkPasswordChange(
	ctx: GenericEndpointContext | null,
	changed?: { id: string; userId: string } | null,
): Promise<void> {
	if (ctx?.path !== "/change-password") {
		return;
	}
	if (!(await hasSession(ctx))) {
		if (changed) {
			await db
				.update(tables.account)
				.set({ password: null })
				.where(eq(tables.account.id, changed.id));
		}
		throw signInAgain();
	}
	const token = await sessionToken(ctx);
	if (changed && token && endsOtherSessions.has(ctx.context)) {
		await db
			.delete(tables.session)
			.where(
				and(
					eq(tables.session.userId, changed.userId),
					ne(tables.session.token, token),
				),
			);
	}
}

/** A new passkey stays only while the session that added it is active. */
export async function checkNewPasskey(
	ctx: GenericEndpointContext,
): Promise<void> {
	const { returned: added } = ctx.context as {
		returned?: { id?: string; userId: string; createdAt: Date };
	};
	if (
		ctx.path !== "/passkey/verify-registration" ||
		!added?.id ||
		(await hasSession(ctx))
	) {
		return;
	}
	await db.delete(tables.passkey).where(eq(tables.passkey.id, added.id));
	await endSessionsSince(added.userId, added.createdAt);
	throw signInAgain();
}

async function signInMethodExists(
	ctx: GenericEndpointContext,
	userId: string,
): Promise<boolean> {
	const id = usedSignInMethods.get(ctx.context) ?? "";
	switch (ctx.path) {
		case "/sign-in/email": {
			const { password } = ctx.body as { password: string };
			const account = await db.query.account.findFirst({
				where: { userId: { eq: userId }, providerId: { eq: "credential" } },
				columns: { password: true },
			});
			return (
				!!account?.password &&
				(await ctx.context.password.verify({
					hash: account.password,
					password,
				}))
			);
		}
		case "/callback/:id":
			return !!(await db.query.account.findFirst({
				where: { id: { eq: id }, userId: { eq: userId } },
				columns: { id: true },
			}));
		case "/passkey/verify-authentication":
			return !!(await db.query.passkey.findFirst({
				where: { id: { eq: id }, userId: { eq: userId } },
				columns: { id: true },
			}));
		default:
			return true;
	}
}

/**
 * Ends a new session again when the password was replaced, or the provider or
 * passkey behind it was removed, while the sign-in was running. The same
 * provider or passkey added again does not count.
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
