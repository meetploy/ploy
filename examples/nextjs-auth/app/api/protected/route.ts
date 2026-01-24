import { getPloyContext } from "@meetploy/nextjs";

export const dynamic = "force-dynamic";

/**
 * Helper to extract token from cookies header.
 */
function getTokenFromCookies(request: Request): string | null {
	const cookieHeader = request.headers.get("Cookie");
	if (!cookieHeader) return null;

	const cookies = cookieHeader.split(";").map((c) => c.trim());
	const tokenCookie = cookies.find((c) => c.startsWith("ploy_access_token="));
	if (!tokenCookie) return null;

	return tokenCookie.split("=")[1] || null;
}

export async function GET(request: Request) {
	// Try cookie first, then fall back to Authorization header
	let token = getTokenFromCookies(request);

	if (!token) {
		const authHeader = request.headers.get("Authorization");
		if (authHeader?.startsWith("Bearer ")) {
			token = authHeader.replace("Bearer ", "");
		}
	}

	if (!token) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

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
