import { createHash } from "node:crypto";

import { NextResponse } from "next/server";

import type { NextRequest } from "next/server";

/**
 * Next.js 16 `proxy.ts` always runs on the Node.js runtime. `node:crypto`
 * proves the deployed worker really runs it as Node.js middleware.
 */
export default function proxy(request: NextRequest) {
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
	matcher: ["/", "/old", "/opengraph-image", "/docs-og/:path*"],
};
