/**
 * The server side of a native app's sign-in: the app posts the ID token from
 * Sign in with Apple or Google Sign-In, and gets a Ploy Auth token pair back.
 */

function json(body: unknown, status = 200): Response {
	return Response.json(body, {
		status,
		headers: { "Cache-Control": "no-store" },
	});
}

function failure(error: unknown): Response {
	const { status, code, message } = error as {
		status?: number;
		code?: string;
		message?: string;
	};
	return json({ code, message }, status ?? 500);
}

function bearer(request: Request): string | null {
	const header = request.headers.get("Authorization");
	return header?.startsWith("Bearer ") ? header.slice(7) : null;
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const ip = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();

		try {
			// POST /sign-in/google { idToken, nonce? }
			const signIn = /^\/sign-in\/(apple|google)$/.exec(url.pathname);
			if (signIn && request.method === "POST") {
				const body = (await request.json()) as {
					idToken: string;
					nonce?: string;
					authorizationCode?: string;
					name?: string;
				};
				const result = await env.PLOY_AUTH.signInWithIdToken(
					{ provider: signIn[1] as "apple" | "google", ...body },
					{ ip },
				);
				return json(result);
			}

			// POST /refresh { refreshToken }
			if (url.pathname === "/refresh" && request.method === "POST") {
				const { refreshToken } = (await request.json()) as {
					refreshToken: string;
				};
				return json({
					session: await env.PLOY_AUTH.refreshSession(refreshToken, { ip }),
				});
			}

			// POST /sign-out with the access or refresh token as bearer
			if (url.pathname === "/sign-out" && request.method === "POST") {
				const token = bearer(request);
				if (token) {
					await env.PLOY_AUTH.revokeSession(token);
				}
				return json({ success: true });
			}

			// GET /me with the access token as bearer
			if (url.pathname === "/me") {
				const token = bearer(request);
				const user = token ? await env.PLOY_AUTH.getUser(token) : null;
				return user ? json({ user }) : json({ code: "unauthorized" }, 401);
			}
		} catch (error) {
			return failure(error);
		}

		return new Response(
			"Native sign-in example\n\nPOST /sign-in/:provider\nPOST /refresh\nPOST /sign-out\nGET /me\n",
		);
	},
} satisfies Ploy;
