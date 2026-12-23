import { describe, expect, test } from "vitest";

import { validatePloyConfig, type PloyConfig } from "./ploy-config.js";

describe("auth seed settings", () => {
	test.each([true, false])(
		"preserves explicit signup and verification seed settings %s",
		(required) => {
			const auth = {
				binding: "AUTH_DB",
				allow_signups: true,
				require_email_verification: required,
				verification_link_same_browser: required,
			};
			expect(validatePloyConfig({ kind: "worker", auth }).auth).toEqual(auth);
		},
	);

	test.each([
		"allow_signups",
		"require_email_verification",
		"verification_link_same_browser",
	])("rejects non-boolean %s", (key) => {
		for (const value of ["false", 0, null, [], {}]) {
			expect(() =>
				validatePloyConfig({
					kind: "worker",
					auth: { binding: "AUTH_DB", [key]: value },
				} as PloyConfig),
			).toThrow(`'auth.${key}' in ploy.yaml must be true or false`);
		}
	});
});
