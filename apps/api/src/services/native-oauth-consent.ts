import { db, sql, tables } from "@meetploy/db";

import {
	nativeTokenHash,
	newNativeToken,
	NATIVE_CODE_TTL_SECONDS,
	parseNativeScope,
	isNativeRedirectAllowed,
} from "./native-oauth-policy.js";
import {
	nativeClientUserAllowed,
	resolveNativeClient,
} from "./native-oauth-registry.js";
import { issueNativeCode } from "./native-oauth.js";

export interface NativeConsentInput {
	userId: string;
	clientId: string;
	redirectUri: string;
	codeChallenge: string;
	scope: string;
	state: string;
}

export async function createNativeConsent(
	input: NativeConsentInput,
): Promise<string | null> {
	const client = await resolveNativeClient(input.clientId);
	if (
		!client?.revision ||
		!isNativeRedirectAllowed(client, input.redirectUri) ||
		parseNativeScope(client, input.scope) !== input.scope ||
		!(await nativeClientUserAllowed(client, input.userId))
	) {
		return null;
	}
	const ticket = newNativeToken("code");
	await db.insert(tables.nativeOauthConsent).values({
		...input,
		tokenHash: nativeTokenHash(ticket),
		registrationRevision: client.revision,
		expiresAt: new Date(Date.now() + NATIVE_CODE_TTL_SECONDS * 1000),
	});
	return ticket;
}

export async function consumeNativeConsent(
	userId: string,
	ticket: string,
	approve: boolean,
): Promise<{ redirectUri: string; state: string; code?: string } | null> {
	return await db.transaction(async (tx) => {
		const tokenHash = nativeTokenHash(ticket);
		const candidate = await tx.query.nativeOauthConsent.findFirst({
			where: { tokenHash, userId, expiresAt: { gt: new Date() } },
		});
		if (!candidate) {
			return null;
		}
		// Registry mutations lock the client before its tickets; use the same order.
		const locked = await tx.execute<{ client_id: string }>(
			sql`SELECT client_id FROM ${tables.nativeOauthClient} WHERE client_id = ${candidate.clientId} AND deleted_at IS NULL FOR SHARE`,
		);
		if (!locked.rows[0]) {
			return null;
		}
		const [consent] = await tx
			.delete(tables.nativeOauthConsent)
			.where(
				sql`
				${tables.nativeOauthConsent.tokenHash} = ${tokenHash}
				AND ${tables.nativeOauthConsent.userId} = ${userId}
				AND ${tables.nativeOauthConsent.clientId} = ${candidate.clientId}
				AND ${tables.nativeOauthConsent.registrationRevision} = ${candidate.registrationRevision}
				AND ${tables.nativeOauthConsent.redirectUri} = ${candidate.redirectUri}
				AND ${tables.nativeOauthConsent.codeChallenge} = ${candidate.codeChallenge}
				AND ${tables.nativeOauthConsent.scope} = ${candidate.scope}
				AND ${tables.nativeOauthConsent.state} = ${candidate.state}
				AND ${tables.nativeOauthConsent.expiresAt} > ${new Date().toISOString()}
			`,
			)
			.returning();
		if (!consent || consent.expiresAt.getTime() <= Date.now()) {
			return null;
		}
		const client = await resolveNativeClient(consent.clientId, tx);
		if (
			!client ||
			client.revision !== consent.registrationRevision ||
			!(await nativeClientUserAllowed(client, userId, tx)) ||
			!isNativeRedirectAllowed(client, consent.redirectUri) ||
			parseNativeScope(client, consent.scope) !== consent.scope
		) {
			return null;
		}
		if (consent.expiresAt.getTime() <= Date.now()) {
			return null;
		}
		const code = approve
			? await issueNativeCode(
					{
						userId,
						clientId: consent.clientId,
						redirectUri: consent.redirectUri,
						codeChallenge: consent.codeChallenge,
						scope: consent.scope,
					},
					tx,
				)
			: undefined;
		return { redirectUri: consent.redirectUri, state: consent.state, code };
	});
}

function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(character) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				character
			]!,
	);
}

export function nativeConsentHtml(input: {
	ticket: string;
	name: string;
	organization: string;
	clientId: string;
	scope: string;
	redirectUri: string;
}): string {
	const safe = Object.fromEntries(
		Object.entries(input).map(([key, value]) => [key, escapeHtml(value)]),
	);
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize application — Ploy</title></head><body><main><h1>Authorize ${safe.name}?</h1><p>Registered by ${safe.organization}</p><p>Client: <code>${safe.clientId}</code></p><p>This application will receive your Ploy identity with these scopes:</p><p><code>${safe.scope}</code></p><p>Identity scopes: openid = user identifier; profile = name and picture; email = email and verification status. Other scopes are application-defined, not Ploy platform permissions.</p><p>Return address: <code>${safe.redirectUri}</code></p><p>Approval does not grant organization membership, platform access, or access to another application's resources.</p><form method="post" action="/oauth/native/authorize"><input type="hidden" name="consent" value="${safe.ticket}"><button type="submit" name="action" value="approve">Allow identity access</button><button type="submit" name="action" value="deny">Deny</button></form></main></body></html>`;
}
