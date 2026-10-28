import { auth } from "@meetploy/nextjs/auth";

export const dynamic = "force-dynamic";

export async function GET() {
	// Reads the ploy_session cookie (or an Authorization: Bearer header) and
	// verifies it with the PLOY_AUTH binding.
	const { user } = await auth();
	if (!user) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	return Response.json({
		message: "This is protected data!",
		user: {
			id: user.id,
			email: user.email,
		},
		timestamp: new Date().toISOString(),
	});
}
