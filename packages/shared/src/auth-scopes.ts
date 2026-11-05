/** Scopes Ploy Auth always requests so it can read the user's identity. */
export const AUTH_PROVIDER_IDENTITY_SCOPES = {
	google: ["openid", "email", "profile"],
	apple: ["name", "email"],
	github: ["read:user", "user:email"],
} as const satisfies Record<string, readonly string[]>;

export type AuthScopeProviderId = keyof typeof AUTH_PROVIDER_IDENTITY_SCOPES;

/** Providers that accept extra scopes; Apple only offers name and email. */
export const AUTH_PROVIDERS_WITH_CUSTOM_SCOPES = ["google", "github"] as const;

export const AUTH_SCOPE_LIMITS = { count: 50, length: 256 } as const;

/** An RFC 6749 scope token, without the comma used as a list separator. */
const SCOPE_TOKEN = /^[\x21\x23-\x2B\x2D-\x5B\x5D-\x7E]+$/;

export function supportsCustomAuthScopes(provider: string): boolean {
	return (AUTH_PROVIDERS_WITH_CUSTOM_SCOPES as readonly string[]).includes(
		provider,
	);
}

export function isValidAuthScope(scope: string): boolean {
	return scope.length <= AUTH_SCOPE_LIMITS.length && SCOPE_TOKEN.test(scope);
}

/** Splits a space-, comma- or newline-separated scope list, without duplicates. */
export function parseAuthScopes(value: string): string[] {
	return [...new Set(value.split(/[\s,]+/).filter(Boolean))];
}

/** The identity scopes followed by the custom ones, without duplicates. */
export function mergeAuthScopes(
	provider: AuthScopeProviderId,
	custom: readonly string[] | null | undefined,
): string[] {
	const extra = supportsCustomAuthScopes(provider) ? (custom ?? []) : [];
	return [...new Set([...AUTH_PROVIDER_IDENTITY_SCOPES[provider], ...extra])];
}
