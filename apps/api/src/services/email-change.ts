import { createHash, randomBytes } from "node:crypto";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertSessionActive } from "@/auth/session-check.js";
import { sendEmail } from "@/utils/email.js";

import { and, db, eq, gt, tables } from "@meetploy/db";

const emailChangeSchema = z.object({
	currentEmail: z.string(),
	newEmail: z.string().email(),
});

function tokenId(token: string) {
	return `email-change:${createHash("sha256").update(token).digest("hex")}`;
}

export async function requestEmailChange(
	user: { id: string; email: string },
	newEmail: string,
	sessionId: string,
) {
	const canonicalEmail = newEmail.trim().toLowerCase();
	const existingUser = await db.query.user.findFirst({
		where: { email: canonicalEmail },
		columns: { id: true },
	});
	if (existingUser) {
		throw new HTTPException(409, { message: "Email address is unavailable" });
	}

	const token = randomBytes(32).toString("hex");
	const id = tokenId(token);
	const identifier = `email-change:${user.id}`;
	await db.transaction(async (tx) => {
		await tx
			.delete(tables.verification)
			.where(eq(tables.verification.identifier, identifier));
		await tx.insert(tables.verification).values({
			id,
			identifier,
			value: JSON.stringify({
				currentEmail: user.email,
				newEmail: canonicalEmail,
			}),
			expiresAt: new Date(Date.now() + 60 * 60 * 1000),
		});
	});

	await assertSessionActive(sessionId);

	const url = new URL(
		"/user/me/email/verify",
		process.env.API_URL ?? "http://localhost:4002",
	);
	url.searchParams.set("token", token);
	const sent = await sendEmail({
		to: canonicalEmail,
		subject: "Confirm your new Ploy email address",
		html: `<p>Confirm this email address for your Ploy account. Open this link in the browser where you are signed in.</p><p><a href="${url.toString()}">Confirm email address</a></p><p>This link expires in one hour. If you did not request this change, ignore this email.</p>`,
		text: `Confirm this email address for your Ploy account. Open this link in the browser where you are signed in:\n\n${url.toString()}\n\nThis link expires in one hour. If you did not request this change, ignore this email.`,
	});
	if (!sent) {
		await db.delete(tables.verification).where(eq(tables.verification.id, id));
		throw new HTTPException(503, {
			message: "Unable to send verification email. Please try again later.",
		});
	}
}

export async function verifyEmailChange(userId: string, token: string) {
	try {
		await db.transaction(async (tx) => {
			const [verification] = await tx
				.delete(tables.verification)
				.where(
					and(
						eq(tables.verification.id, tokenId(token)),
						eq(tables.verification.identifier, `email-change:${userId}`),
						gt(tables.verification.expiresAt, new Date()),
					),
				)
				.returning();
			if (!verification) {
				throw new HTTPException(400, {
					message: "Invalid or expired email change link",
				});
			}
			const { currentEmail, newEmail } = emailChangeSchema.parse(
				JSON.parse(verification.value),
			);
			const [updatedUser] = await tx
				.update(tables.user)
				.set({ email: newEmail, emailVerified: true })
				.where(
					and(eq(tables.user.id, userId), eq(tables.user.email, currentEmail)),
				)
				.returning({ id: tables.user.id });
			if (!updatedUser) {
				throw new HTTPException(400, {
					message: "Email has changed. Request a new verification link.",
				});
			}
			await tx
				.delete(tables.verification)
				.where(eq(tables.verification.identifier, `email-change:${userId}`));
		});
	} catch (error) {
		const cause = error instanceof Error && error.cause ? error.cause : error;
		if (
			cause &&
			typeof cause === "object" &&
			"code" in cause &&
			cause.code === "23505"
		) {
			throw new HTTPException(409, { message: "Email address is unavailable" });
		}
		throw error;
	}
}
