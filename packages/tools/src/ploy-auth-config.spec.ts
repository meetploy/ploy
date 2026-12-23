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
			};
			expect(validatePloyConfig({ kind: "worker", auth }).auth).toEqual(auth);
		},
	);

	test.each(["allow_signups", "require_email_verification"])(
		"rejects non-boolean %s",
		(key) => {
			for (const value of ["false", 0, null, [], {}]) {
				expect(() =>
					validatePloyConfig({
						kind: "worker",
						auth: { binding: "AUTH_DB", [key]: value },
					} as PloyConfig),
				).toThrow(`'auth.${key}' in ploy.yaml must be true or false`);
			}
		},
	);

	test("accepts only known verification link modes", () => {
		const auth = (mode: unknown) =>
			({
				kind: "worker",
				auth: { binding: "AUTH_DB", verification_link_sign_in: mode },
			}) as PloyConfig;
		for (const mode of ["any_browser", "same_browser"]) {
			expect(validatePloyConfig(auth(mode)).auth).toEqual(auth(mode).auth);
		}
		for (const mode of ["everywhere", "", true, null]) {
			expect(() => validatePloyConfig(auth(mode))).toThrow(
				"'auth.verification_link_sign_in' in ploy.yaml must be one of: any_browser, same_browser",
			);
		}
	});
});
