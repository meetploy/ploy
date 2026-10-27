function sessionToken(request: Request): string | null {
	const cookie = request.headers
		.get("Cookie")
		?.match(/(?:^|;\s*)ploy_session=([^;]+)/)?.[1];
	if (cookie) {
		return cookie;
	}
	const authorization = request.headers.get("Authorization");
	return authorization?.startsWith("Bearer ") ? authorization.slice(7) : null;
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		if (url.pathname === "/api/profile") {
			const token = sessionToken(request);
			const user = token ? await env.PLOY_AUTH.getUser(token) : null;
			if (!user) {
				return Response.json({ error: "Unauthorized" }, { status: 401 });
			}
			return Response.json({
				message: `Hello ${user.email}, this came from the worker.`,
				userId: user.id,
			});
		}

		// Everything outside run_worker_first is served from static assets.
		return Response.json({ error: "Not found" }, { status: 404 });
	},
} satisfies Ploy;
