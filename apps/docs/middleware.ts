import { isMarkdownPreferred, rewritePath } from "fumadocs-core/negotiation";
import { NextResponse } from "next/server";

import type { NextRequest } from "next/server";

export const runtime = "experimental-edge";

const rewritePathResult = rewritePath("/{/*path}", "/llms.mdx/{/*path}");
const rewriteLLM = rewritePathResult.rewrite.bind(rewritePathResult);

export function middleware(request: NextRequest) {
	// Files that are already agent-readable (llms.txt, page.md, the agent skills
	// index) pass through; rewriting them to /llms.mdx would 404.
	if (/\.(md|txt|json)$/.test(request.nextUrl.pathname)) {
		return NextResponse.next();
	}

	if (isMarkdownPreferred(request)) {
		if (request.nextUrl.pathname === "/") {
			return NextResponse.rewrite(new URL("/llms.mdx/index", request.nextUrl));
		}

		if (
			request.nextUrl.pathname === "/llms.mdx" ||
			request.nextUrl.pathname === "/llms.mdx/"
		) {
			return NextResponse.redirect(new URL("/llms.mdx/index", request.nextUrl));
		}

		// Avoid rewriting already-rewritten markdown routes
		if (request.nextUrl.pathname.startsWith("/llms.mdx/")) {
			return NextResponse.next();
		}

		const result = rewriteLLM(request.nextUrl.pathname);

		if (result) {
			return NextResponse.rewrite(new URL(result, request.nextUrl));
		}
	}

	return NextResponse.next();
}
