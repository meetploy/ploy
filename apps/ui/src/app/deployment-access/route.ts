import { createServerApiClient } from "@/lib/server-api";

// Relative on purpose: behind a proxy the standalone server only knows the
// address it listens on (`0.0.0.0:3002`), which a browser cannot open.
function redirectTo(location: string): Response {
	return new Response(null, { status: 303, headers: { Location: location } });
}

// A protected deployment sends visitors without an access session here. A
// member of the project's organization goes straight back with a single-use
// code; anyone else signs in first or is told they have no access.
export async function GET(request: Request) {
	const params = new URL(request.url).searchParams;
	const projectId = params.get("project");
	const origin = params.get("origin");
	const path = params.get("path") ?? "/";

	const denied = (reason: "not-found" | "forbidden") => {
		const query = new URLSearchParams({ reason });
		if (origin) {
			query.set("origin", origin);
		}
		return redirectTo(`/deployment-access/denied?${query.toString()}`);
	};

	if (!projectId || !origin) {
		return denied("not-found");
	}

	const client = await createServerApiClient();
	const { data, response } = await client.POST("/deployment-access/grant", {
		body: { projectId, origin, path },
	});

	if (response.status === 401) {
		const query = new URLSearchParams({
			callbackUrl: `/deployment-access?${params.toString()}`,
		});
		return redirectTo(`/login?${query.toString()}`);
	}

	if (response.status === 403) {
		return denied("forbidden");
	}

	if (!data?.redirectUrl) {
		return denied("not-found");
	}

	return redirectTo(data.redirectUrl);
}

export const dynamic = "force-dynamic";
