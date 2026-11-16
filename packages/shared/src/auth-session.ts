/** Bounds of the Ploy Auth session settings, in seconds. */
export const AUTH_SESSION_LIMITS = {
	/** Session lifetime: 5 minutes to 90 days. */
	expiry: { min: 300, max: 7_776_000 },
	/** Refresh interval; 0 keeps the expiry fixed at sign-in. */
	updateAge: { min: 0, max: 7_776_000 },
	/** Absolute cap after sign-in: 1 hour to 400 days, the cookie maximum. */
	maxLifetime: { min: 3600, max: 34_560_000 },
	/** Session cookie cache; 0 disables it. */
	cookieCacheMaxAge: { min: 0, max: 600 },
	/** Native access token lifetime: 5 minutes to 1 day. */
	accessTokenTtl: { min: 300, max: 86_400 },
} as const;

export const AUTH_SESSION_DEFAULTS = {
	expiry: 604_800,
	updateAge: 86_400,
	cookieCacheMaxAge: 0,
	accessTokenTtl: 3600,
} as const;

export interface AuthSessionSettings {
	sessionExpiry: number;
	sessionUpdateAge: number;
	sessionMaxLifetime: number | null;
	sessionCookieCacheMaxAge?: number;
	accessTokenTtl?: number;
}

function outside(value: number, limit: { min: number; max: number }): boolean {
	return !(Number.isInteger(value) && value >= limit.min && value <= limit.max);
}

/** Why the session settings are invalid, or null when they are valid. */
export function authSessionSettingsError(
	settings: AuthSessionSettings,
): string | null {
	const limits = AUTH_SESSION_LIMITS;
	if (
		outside(settings.sessionExpiry, limits.expiry) ||
		outside(settings.sessionUpdateAge, limits.updateAge) ||
		(settings.sessionMaxLifetime !== null &&
			outside(settings.sessionMaxLifetime, limits.maxLifetime)) ||
		(settings.sessionCookieCacheMaxAge !== undefined &&
			outside(settings.sessionCookieCacheMaxAge, limits.cookieCacheMaxAge)) ||
		(settings.accessTokenTtl !== undefined &&
			outside(settings.accessTokenTtl, limits.accessTokenTtl))
	) {
		return "Session settings are out of range";
	}
	if (settings.sessionUpdateAge >= settings.sessionExpiry) {
		return "Session refresh interval must be shorter than the session lifetime";
	}
	if (
		settings.sessionMaxLifetime !== null &&
		settings.sessionMaxLifetime < settings.sessionExpiry
	) {
		return "Maximum session age must be at least the session lifetime";
	}
	return null;
}
/** Normalize legacy/default refresh intervals that would never run before expiry. */
export function authSessionUpdateAge(settings: {
	sessionExpiry: number;
	sessionUpdateAge?: number;
}): number {
	const updateAge = Math.max(
		0,
		settings.sessionUpdateAge ?? AUTH_SESSION_DEFAULTS.updateAge,
	);
	return updateAge >= settings.sessionExpiry
		? Math.min(
				AUTH_SESSION_DEFAULTS.updateAge,
				Math.floor(settings.sessionExpiry / 2),
			)
		: updateAge;
}
