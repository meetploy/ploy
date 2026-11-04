import { describe, expect, it } from "vitest";

import {
	authSessionSettingsError,
	AUTH_SESSION_DEFAULTS,
} from "./auth-session.js";

describe("auth session settings", () => {
	it("requires a positive refresh interval to be shorter than the idle lifetime", () => {
		const base = { sessionExpiry: 86400, sessionMaxLifetime: null };
		expect(authSessionSettingsError({ ...base, sessionUpdateAge: 86400 })).toBe(
			"Session refresh interval must be shorter than the session lifetime",
		);
		expect(
			authSessionSettingsError({ ...base, sessionUpdateAge: 86399 }),
		).toBeNull();
		expect(
			authSessionSettingsError({ ...base, sessionUpdateAge: 0 }),
		).toBeNull();
	});
	it("accepts the default settings", () => {
		expect(
			authSessionSettingsError({
				sessionExpiry: AUTH_SESSION_DEFAULTS.expiry,
				sessionUpdateAge: AUTH_SESSION_DEFAULTS.updateAge,
				sessionMaxLifetime: null,
			}),
		).toBeNull();
	});
});
