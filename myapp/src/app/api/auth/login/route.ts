import { redirect } from "next/navigation";

import { getLoginUrl } from "@/lib/ploy-auth";

import type { NextRequest } from "next/server";

export async function GET(request: NextRequest) {
	const state = request.nextUrl.searchParams.get("state");

	if (!state) {
		return new Response("Missing state parameter", { status: 400 });
	}

	const loginUrl = getLoginUrl(state);
	redirect(loginUrl);
}
