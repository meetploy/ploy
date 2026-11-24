import { NextResponse } from "next/server";

import { createServerApiClient } from "@/lib/server-api";

// A protected deployment sends visitors without an access session here. A
// member of the project's organization goes straight back with a single-use
// code; anyone else signs in first or is told they have no access.
export async function GET(request: Request) {
	const uiUrl = (process.env.UI_URL || "http://localhost:3002").replace(
		/\/$/,
		"",
	);
	const params = new URL(request.url).searchParams;
	const projectId = params.get("project");
	const origin = params.get("origin");
	const path = params.get("path") ?? "/";

	const denied = (reason: "not-found" | "forbidden") => {
		const url = new URL("/deployment-access/denied", uiUrl);
		url.searchParams.set("reason", reason);
		if (origin) {
			url.searchParams.set("origin", origin);
		}
		return NextResponse.redirect(url, 303);
	};

	if (!projectId || !origin) {
		return denied("not-found");
	}

	const client = await createServerApiClient();
	const { data, response } = await client.POST("/deployment-access/grant", {
		body: { projectId, origin, path },
	});

	if (response.status === 401) {
		const self = new URL("/deployment-access", uiUrl);
		self.search = params.toString();
		const login = new URL("/login", uiUrl);
		login.searchParams.set("callbackUrl", `${self.pathname}${self.search}`);
		return NextResponse.redirect(login, 303);
	}

	if (response.status === 403) {
		return denied("forbidden");
	}

	if (!data?.redirectUrl) {
		return denied("not-found");
	}

	return NextResponse.redirect(data.redirectUrl, 303);
}

export const dynamic = "force-dynamic";
