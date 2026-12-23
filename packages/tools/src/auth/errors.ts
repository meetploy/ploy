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
