interface WorkerEnv {
	ASSETS?: {
		fetch: (
			input: Request | URL | string,
			init?: RequestInit,
		) => Promise<Response>;
	};
}

export default {
	async fetch(request: Request, env: WorkerEnv): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/api/hello") {
			return Response.json({
				message: "hello from worker",
				pathname: url.pathname,
			});
		}

		if (url.pathname === "/api/docs-via-assets") {
			if (!env.ASSETS) {
				return Response.json(
					{
						error: "ASSETS binding not available",
					},
					{
						status: 500,
					},
				);
			}

			const assetResponse = await env.ASSETS.fetch(
				new URL("/docs/", request.url),
			);
			return new Response(await assetResponse.text(), {
				status: assetResponse.status,
				headers: {
					"Content-Type":
						assetResponse.headers.get("Content-Type") ?? "text/html",
				},
			});
		}

		return Response.json(
			{
				error: "Not Found",
				pathname: url.pathname,
			},
			{
				status: 404,
			},
		);
	},
};
