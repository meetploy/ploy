import { getAssetContentType } from "./asset-content-type.js";
import { applyStaticHeaders } from "./static-rules.js";

import type { StaticSiteRules } from "./static-rules.js";

export interface StaticSiteOptions extends StaticSiteRules {
	notFoundHandling?: "none" | "404-page" | "single-page-application";
}

type ReadAsset = (path: string, status: number) => Promise<Response | null>;

// A document can contain dots (e.g. /users/john.doe). A missing subresource
// must not turn into HTML, even when opened directly in the browser.
function isFile(path: string): boolean {
	const type = getAssetContentType(path);
	return type === "application/octet-stream"
		? /\.(?:cjs|svgz|tiff?)$/i.test(path)
		: !type.startsWith("text/html");
}

function isPage(request: Request, path: string): boolean {
	const last = path.slice(path.lastIndexOf("/") + 1);
	if (isFile(last)) {
		return false;
	}
	const accept = request.headers.get("Accept")?.toLowerCase();
	const destination = request.headers.get("Sec-Fetch-Dest");
	if (
		destination === "document" ||
		destination === "iframe" ||
		accept?.includes("text/html") ||
		request.headers.get("Sec-Fetch-Mode") === "navigate"
	) {
		return true;
	}
	if (
		(destination && destination !== "empty") ||
		(accept && (accept.includes("json") || !accept.includes("*/*")))
	) {
		return false;
	}
	return !last.startsWith(".");
}

async function nearestNotFound(
	path: string,
	read: ReadAsset,
	indexed: boolean,
): Promise<Response | null> {
	// Older deployments probe storage. Bound the number of lookups even on
	// adversarially deep URLs, and always try the root error page.
	let directory = path.slice(0, path.lastIndexOf("/"));
	for (let depth = 0; directory && (indexed || depth < 8); depth++) {
		const page = await read(`${directory}/404.html`, 404);
		if (page) {
			return page;
		}
		directory = directory.slice(0, directory.lastIndexOf("/"));
	}
	return await read("/404.html", 404);
}

/** Resolve a decoded static path without ever falling through to a worker. */
export async function serveStaticSite(
	request: Request,
	path: string,
	options: StaticSiteOptions,
	read: ReadAsset,
	indexed = false,
): Promise<Response> {
	const head = request.method === "HEAD";
	if (request.method !== "GET" && !head) {
		return new Response("Method Not Allowed", {
			status: 405,
			headers: { Allow: "GET, HEAD" },
		});
	}
	const redirect = options.redirects?.find((rule) => rule.from === path);
	const response = redirect
		? new Response(null, {
				status: redirect.status ?? 308,
				headers: {
					Location: encodeURI(redirect.to) + new URL(request.url).search,
				},
			})
		: await resolvePage(request, path, options, read, indexed);
	return applyStaticHeaders(response, path, options);
}

async function resolvePage(
	request: Request,
	path: string,
	options: StaticSiteOptions,
	read: ReadAsset,
	indexed: boolean,
): Promise<Response> {
	const head = request.method === "HEAD";
	const missing = () =>
		new Response(head ? null : "Not Found", { status: 404 });
	const directory = path.endsWith("/");
	const pageRequest = isPage(request, path);
	if (directory && path !== "/" && !pageRequest) {
		return missing();
	}
	if (!directory) {
		const exact = await read(path, 200);
		if (exact) {
			return exact;
		}
		if (!pageRequest) {
			return missing();
		}
		const flat = await read(`${path}.html`, 200);
		if (flat) {
			return flat;
		}
	}
	const index = await read(
		directory ? `${path}index.html` : `${path}/index.html`,
		200,
	);
	if (index) {
		// A failed storage probe does not establish that the directory exists.
		if (index.status >= 500) {
			return index;
		}
		// Never redirect into an explicit rule: it may point back here.
		if (
			directory ||
			options.redirects?.some((rule) => rule.from === `${path}/`)
		) {
			return index;
		}
		// Relative links in directory indexes resolve against the trailing slash.
		await index.body?.cancel();
		const url = new URL(request.url);
		return new Response(null, {
			status: 308,
			headers: {
				Location: `${url.pathname.replace(/^\/+/, "/")}/${url.search}`,
			},
		});
	}
	if (directory && path !== "/") {
		const flat = await read(`${path.slice(0, -1)}.html`, 200);
		if (flat) {
			return flat;
		}
	}
	const mode = options.notFoundHandling;
	if (mode === "none" || !pageRequest) {
		return missing();
	}
	if (mode !== "single-page-application") {
		const page = await nearestNotFound(path, read, indexed);
		if (page || mode === "404-page") {
			return page ?? missing();
		}
	}
	return (path !== "/" && (await read("/index.html", 200))) || missing();
}
