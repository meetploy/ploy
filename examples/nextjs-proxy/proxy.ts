import { createHash } from "node:crypto";

import { NextResponse } from "next/server";

import type { NextRequest } from "next/server";

/**
 * Next.js 16 `proxy.ts` always runs on the Node.js runtime. `node:crypto`
 * proves the deployed worker really runs it as Node.js middleware.
 */
export default function proxy(request: NextRequest) {
	if (
		request.headers.get("host") === "api.example.test" &&
		request.nextUrl.pathname === "/cached"
	) {
		return new NextResponse("Not Found", { status: 404 });
	}
	if (request.cookies.get("deny")?.value === "1") {
		return NextResponse.redirect(new URL("/", request.nextUrl));
	}
	if (request.nextUrl.searchParams.has("redirect")) {
		return NextResponse.redirect(new URL("/", request.nextUrl));
	}
	const hash = createHash("sha256")
		.update(request.nextUrl.pathname)
		.digest("hex")
		.slice(0, 16);
	const response =
		request.nextUrl.pathname === "/old"
			? NextResponse.rewrite(new URL("/", request.nextUrl))
			: NextResponse.next();
	response.headers.set("x-proxy-hash", hash);
	return response;
}

export const config = {
	matcher: [
		"/",
		"/old",
		"/cached",
		"/opengraph-image",
		"/eager/opengraph-image",
		"/docs-og/:path*",
	],
};
