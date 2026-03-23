export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/api/hello") {
			return Response.json({
				message: "hello from worker",
				pathname: url.pathname,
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
