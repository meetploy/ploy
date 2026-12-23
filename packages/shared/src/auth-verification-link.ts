/**
 * Where opening the email verification link also signs the user in.
 *
 * - `any_browser`: wherever the link verifies the address.
 * - `same_browser`: only in the browser that signed up. Elsewhere the link asks
 *   for a click before it verifies the address, and the user signs in normally.
 */
export const AUTH_VERIFICATION_LINK_SIGN_IN_MODES = [
	"any_browser",
	"same_browser",
] as const;

export type AuthVerificationLinkSignIn =
	(typeof AUTH_VERIFICATION_LINK_SIGN_IN_MODES)[number];
