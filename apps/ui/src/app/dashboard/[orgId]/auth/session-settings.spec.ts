import { describe, expect, it } from "vitest";

import {
	sessionDraft,
	sessionFields,
	sessionDraftError as sessionSettingsError,
} from "./session-settings.js";

describe("session settings form", () => {
	it("accepts valid API settings shorter than a day or an hour", () => {
		const fields = {
			sessionExpiry: 300,
			sessionUpdateAge: 150,
			sessionMaxLifetime: 3600,
			sessionCookieCacheMaxAge: 60,
		};
		const draft = sessionDraft(fields);
		expect(sessionFields(draft)).toEqual(fields);
		expect(sessionSettingsError(draft)).toBeNull();
	});
	it("rejects an interval that reaches the session expiry", () => {
		expect(
			sessionSettingsError(
				sessionDraft({
					sessionExpiry: 86400,
					sessionUpdateAge: 86400,
					sessionMaxLifetime: null,
					sessionCookieCacheMaxAge: 0,
				}),
			),
		).toBe(
			"Session refresh interval must be shorter than the session lifetime.",
		);
	});
});

it.each([
	[300, 150],
	[86400, 43200],
	[604800, 86400],
])(
	"uses a valid default interval when enabling renewal for %is fixed sessions",
	(expiry, interval) => {
		const draft = sessionDraft({
			sessionExpiry: expiry,
			sessionUpdateAge: 0,
			sessionMaxLifetime: null,
			sessionCookieCacheMaxAge: 0,
		});
		draft.refresh = true;
		expect(sessionFields(draft).sessionUpdateAge).toBe(interval);
		expect(sessionSettingsError(draft)).toBeNull();
	},
);
