import type { ContentfulStatusCode } from "hono/utils/http-status";

export class AuthHttpError extends Error {
	public constructor(
		public readonly status: ContentfulStatusCode,
		message: string,
		public readonly code: string,
		public readonly headers: Record<string, string> = {},
	) {
		super(message);
		this.name = "AuthHttpError";
	}
}

export function invalidCredentialsError(): AuthHttpError {
	return new AuthHttpError(401, "Invalid credentials", "invalid_credentials");
}

/** The account started over while a request was still using it. */
export function accountChangedError(): AuthHttpError {
	return new AuthHttpError(
		401,
		"Your account changed while you were signing in. Sign in again.",
		"unauthorized",
	);
}
