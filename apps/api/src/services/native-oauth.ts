import { db, sql, tables } from "@meetploy/db";

import {
	isNativeRedirectAllowed,
	nativeTokenHash,
	newNativeToken,
	NATIVE_ACCESS_TTL_SECONDS,
	NATIVE_CODE_TTL_SECONDS,
	NATIVE_REFRESH_TTL_SECONDS,
	parseNativeScope,
	pkceChallenge,
} from "./native-oauth-policy.js";
import {
	nativeClientUserAllowed,
	resolveNativeClient,
} from "./native-oauth-registry.js";

import type {
	NativeClientPolicy,
	NativePolicyReader,
} from "./native-oauth-registry.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface NativeTokenResponse {
	access_token: string;
	token_type: "Bearer";
	expires_in: number;
	refresh_token: string;
	scope: string;
}

export interface NativePrincipal {
	sub: string;
	aud: string;
	client_id: string;
	scope: string;
	name?: string | null;
	picture?: string | null;
	email?: string;
	email_verified?: boolean;
}

async function activeClient(
	clientId: string,
	scope: string,
	userId: string,
	revision: number | null,
	reader: NativePolicyReader = db,
): Promise<NativeClientPolicy | undefined> {
	const client = await resolveNativeClient(clientId, reader);
	return client &&
		(client.revision ?? null) === revision &&
		parseNativeScope(client, scope) === scope &&
		(await nativeClientUserAllowed(client, userId, reader))
		? client
		: undefined;
}

export async function issueNativeCode(
	input: {
		userId: string;
		clientId: string;
		redirectUri: string;
		codeChallenge: string;
		scope: string;
	},
	writer: Pick<typeof db, "query" | "insert"> = db,
): Promise<string> {
	const client = await resolveNativeClient(input.clientId, writer);
	const allowed =
		client &&
		parseNativeScope(client, input.scope) === input.scope &&
		(await nativeClientUserAllowed(client, input.userId, writer));
	if (
		!client ||
		!allowed ||
		!isNativeRedirectAllowed(client, input.redirectUri) ||
		!/^[A-Za-z0-9_-]{43}$/.test(input.codeChallenge)
	) {
		throw new Error("Invalid native authorization binding");
	}
	const code = newNativeToken("code");
	await writer.insert(tables.nativeOauthCode).values({
		...input,
		codeHash: nativeTokenHash(code),
		registrationRevision: client.revision ?? null,
		expiresAt: new Date(Date.now() + NATIVE_CODE_TTL_SECONDS * 1000),
	});
	return code;
}

async function issueCredential(
	tx: Transaction,
	grant: typeof tables.nativeOauthGrant.$inferSelect,
): Promise<NativeTokenResponse | null> {
	const access = newNativeToken("access");
	const refresh = newNativeToken("refresh");
	const now = Date.now();
	const expiresIn = Math.min(
		NATIVE_ACCESS_TTL_SECONDS,
		Math.floor((grant.expiresAt.getTime() - now) / 1000),
	);
	if (expiresIn <= 0) {
		return null;
	}
	await tx.insert(tables.nativeOauthCredential).values({
		grantId: grant.id,
		accessHash: nativeTokenHash(access),
		refreshHash: nativeTokenHash(refresh),
		accessExpiresAt: new Date(now + expiresIn * 1000),
	});
	return {
		access_token: access,
		token_type: "Bearer",
		expires_in: expiresIn,
		refresh_token: refresh,
		scope: grant.scope,
	};
}

export async function exchangeNativeCode(input: {
	clientId: string;
	code: string;
	redirectUri: string;
	codeVerifier: string;
}): Promise<NativeTokenResponse | null> {
	const challenge = pkceChallenge(input.codeVerifier);
	const client = await resolveNativeClient(input.clientId);
	if (
		!challenge ||
		!client ||
		!isNativeRedirectAllowed(client, input.redirectUri)
	) {
		return null;
	}
	return await db.transaction(async (tx) => {
		// DELETE RETURNING is the one-use boundary; rollback restores the code if issuance fails.
		const [code] = await tx
			.delete(tables.nativeOauthCode)
			.where(
				sql`
			${tables.nativeOauthCode.codeHash} = ${nativeTokenHash(input.code)}
			AND ${tables.nativeOauthCode.clientId} = ${input.clientId}
			AND ${tables.nativeOauthCode.redirectUri} = ${input.redirectUri}
			AND ${tables.nativeOauthCode.codeChallenge} = ${challenge}
			AND ${tables.nativeOauthCode.expiresAt} > ${new Date().toISOString()}
		`,
			)
			.returning();
		if (
			!code ||
			code.expiresAt.getTime() <= Date.now() ||
			!(await activeClient(
				code.clientId,
				code.scope,
				code.userId,
				code.registrationRevision,
				tx,
			))
		) {
			return null;
		}
		const [grant] = await tx
			.insert(tables.nativeOauthGrant)
			.values({
				userId: code.userId,
				clientId: code.clientId,
				scope: code.scope,
				registrationRevision: code.registrationRevision,
				expiresAt: new Date(Date.now() + NATIVE_REFRESH_TTL_SECONDS * 1000),
			})
			.returning();
		return await issueCredential(tx, grant);
	});
}

async function lockGrant(tx: Transaction, grantId: string): Promise<void> {
	await tx.execute(
		sql`SELECT id FROM ${tables.nativeOauthGrant} WHERE id = ${grantId} FOR UPDATE`,
	);
}

export async function refreshNativeToken(
	clientId: string,
	token: string,
): Promise<NativeTokenResponse | null> {
	const hash = nativeTokenHash(token);
	return await db.transaction(async (tx) => {
		const initial = await tx.query.nativeOauthCredential.findFirst({
			where: { refreshHash: hash },
		});
		if (!initial) {
			return null;
		}
		// Serialize refresh and revocation across every credential in this grant.
		await lockGrant(tx, initial.grantId);
		const grant = await tx.query.nativeOauthGrant.findFirst({
			where: { id: initial.grantId, clientId },
		});
		if (
			!grant ||
			grant.revokedAt ||
			grant.expiresAt.getTime() <= Date.now() ||
			!(await activeClient(
				clientId,
				grant.scope,
				grant.userId,
				grant.registrationRevision,
				tx,
			))
		) {
			return null;
		}
		const credential = await tx.query.nativeOauthCredential.findFirst({
			where: { id: initial.id },
		});
		if (!credential || credential.usedAt) {
			await tx
				.update(tables.nativeOauthGrant)
				.set({ revokedAt: new Date() })
				.where(sql`${tables.nativeOauthGrant.id} = ${grant.id}`);
			// Return, do not throw: replay revocation must commit.
			return null;
		}
		await tx
			.update(tables.nativeOauthCredential)
			.set({ usedAt: new Date() })
			.where(sql`${tables.nativeOauthCredential.id} = ${credential.id}`);
		return await issueCredential(tx, grant);
	});
}

export async function revokeNativeToken(
	clientId: string,
	token: string,
): Promise<void> {
	const hash = nativeTokenHash(token);
	await db.transaction(async (tx) => {
		const credential = await tx.query.nativeOauthCredential.findFirst({
			where: { OR: [{ accessHash: hash }, { refreshHash: hash }] },
		});
		if (!credential) {
			return;
		}
		await lockGrant(tx, credential.grantId);
		await tx.update(tables.nativeOauthGrant).set({ revokedAt: new Date() })
			.where(sql`
			${tables.nativeOauthGrant.id} = ${credential.grantId} AND ${tables.nativeOauthGrant.clientId} = ${clientId}
		`);
	});
}

export async function nativeUserinfo(
	token: string,
	expectedClientId?: string,
	requiredScopes: string[] = [],
): Promise<NativePrincipal | null> {
	const credential = await db.query.nativeOauthCredential.findFirst({
		where: {
			accessHash: nativeTokenHash(token),
			usedAt: { isNull: true },
			accessExpiresAt: { gt: new Date() },
		},
	});
	if (!credential) {
		return null;
	}
	const grant = await db.query.nativeOauthGrant.findFirst({
		where: {
			id: credential.grantId,
			revokedAt: { isNull: true },
			expiresAt: { gt: new Date() },
		},
	});
	if (
		!grant ||
		(expectedClientId && grant.clientId !== expectedClientId) ||
		!(await activeClient(
			grant.clientId,
			grant.scope,
			grant.userId,
			grant.registrationRevision,
		))
	) {
		return null;
	}
	const scopes = grant.scope.split(" ");
	if (!requiredScopes.every((scope) => scopes.includes(scope))) {
		return null;
	}
	const user = await db.query.user.findFirst({ where: { id: grant.userId } });
	if (!user) {
		return null;
	}
	return {
		sub: user.id,
		aud: grant.clientId,
		client_id: grant.clientId,
		scope: grant.scope,
		...(scopes.includes("profile")
			? { name: user.name, picture: user.image }
			: {}),
		...(scopes.includes("email")
			? { email: user.email, email_verified: user.emailVerified }
			: {}),
	};
}
