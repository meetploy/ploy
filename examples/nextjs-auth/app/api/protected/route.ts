import { getPloyContext } from "@meetploy/nextjs";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	const authHeader = request.headers.get("Authorization");

	if (!authHeader?.startsWith("Bearer ")) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const token = authHeader.replace("Bearer ", "");

	try {
		const { env } = getPloyContext();

		// Use the PLOY_AUTH binding to verify the token and get user
		const user = await env.PLOY_AUTH.getUser(token);

		if (!user) {
			return Response.json({ error: "Invalid token" }, { status: 401 });
		}

		return Response.json({
			message: "This is protected data!",
			user: {
				id: user.id,
				email: user.email,
			},
			timestamp: new Date().toISOString(),
		});
	} catch (error) {
		console.error("Auth error:", error);
		return Response.json({ error: "Authentication failed" }, { status: 401 });
	}
}
