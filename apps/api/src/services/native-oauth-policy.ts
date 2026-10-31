import { createHash, randomBytes } from "node:crypto";

import { z } from "zod";

export const nativeClientRegistrationSchema = z
	.object({
		clientId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
		redirectUris: z.array(z.string().url()).min(1),
		scopes: z
			.array(
				z
					.string()
					.min(1)
					.max(128)
					.regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/),
			)
			.min(1),
	})
	.strict()
	.refine(
		(client) =>
			client.scopes.includes("openid") &&
			client.redirectUris.every(validRegisteredRedirect),
		{ message: "Invalid native redirect or missing openid scope" },
	);

export type NativeClient = z.infer<typeof nativeClientRegistrationSchema>;

function validRegisteredRedirect(uri: string): boolean {
	const url = new URL(uri);
	return (
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash &&
		url.href === uri &&
		(url.protocol === "https:" ||
			(url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.port))
	);
}

export function parseNativeClients(
	value = process.env.NATIVE_OAUTH_CLIENTS,
): NativeClient[] {
	if (!value) {
		return [];
	}
	const clients = z
		.array(nativeClientRegistrationSchema)
		.parse(JSON.parse(value));
	if (
		new Set(clients.map((client) => client.clientId)).size !== clients.length ||
		clients.some(
			(client) =>
				!client.scopes.includes("openid") ||
				!client.redirectUris.every(validRegisteredRedirect),
		)
	) {
		throw new Error("Invalid NATIVE_OAUTH_CLIENTS registration");
	}
	return clients;
}

export function isNativeRedirectAllowed(
	client: NativeClient,
	uri: string,
): boolean {
	return client.redirectUris.some((registered) => {
		if (registered.startsWith("https://")) {
			return registered === uri;
		}
		const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})(\/[^?#]*)$/.exec(
			uri,
		);
		if (!match || Number(match[1]) > 65535) {
			return false;
		}
		const url = new URL(uri);
		return (
			`http://127.0.0.1${match[2]}` === registered && url.pathname === match[2]
		);
	});
}

export function parseNativeScope(
	client: NativeClient,
	value: string,
): string | null {
	const scopes = [...new Set(value.split(/\s+/).filter(Boolean))];
	return scopes.includes("openid") &&
		scopes.every((scope) => client.scopes.includes(scope))
		? scopes.join(" ")
		: null;
}

export function pkceChallenge(verifier: string): string | null {
	return /^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
		? createHash("sha256").update(verifier).digest("base64url")
		: null;
}

export function nativeTokenHash(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export function newNativeToken(kind: "code" | "access" | "refresh"): string {
	const prefixes = {
		code: "ploy_nc_",
		access: "ploy_na_",
		refresh: "ploy_nr_",
	};
	return prefixes[kind] + randomBytes(32).toString("base64url");
}

export const NATIVE_CODE_TTL_SECONDS = 120;
export const NATIVE_ACCESS_TTL_SECONDS = 600;
export const NATIVE_REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
