import {
	cspAllowsWebAnalytics,
	isWebAnalyticsSiteToken,
	WEB_ANALYTICS_EVENT_PATH,
	WEB_ANALYTICS_MAX_BODY_BYTES,
	WEB_ANALYTICS_SCRIPT,
	WEB_ANALYTICS_SCRIPT_PATH,
	webAnalyticsSnippet,
} from "@meetploy/shared";

export interface WebAnalyticsConfig {
	siteToken: string;
	autoInject: boolean;
}

interface InternalFetcher {
	fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

export interface WebAnalyticsRequestContext {
	config: WebAnalyticsConfig | undefined;
	trustedInternal: boolean;
	publicOrigin: string;
	host: string;
	/** From the edge ingress (`cf.clientIp`), never a client header. */
	clientIp: string | undefined;
	projectId: string;
	deploymentId: string;
	internal: InternalFetcher;
}

/** How far into a document the injector looks for `</head>` or `<body>`. */
const MAX_SCAN_BYTES = 64 * 1024;
/**
 * Scans per document. Each scan re-reads the buffered prefix, so the count is
 * capped: a body streamed in tiny chunks is passed through untouched rather
 * than costing quadratic CPU.
 */
const MAX_SCANS = 64;
/** Without a new `>` byte, rescan only after this many buffered bytes. */
const RESCAN_BYTES = 1024;

function empty(status: number, extra?: Record<string, string>): Response {
	return new Response(null, {
		status,
		headers: { "Cache-Control": "no-store", ...extra },
	});
}

async function readBoundedBody(
	request: Request,
	maxBytes: number,
): Promise<Uint8Array | null> {
	const declared = request.headers.get("Content-Length");
	if (declared !== null && !(Number(declared) <= maxBytes)) {
		return null;
	}
	if (!request.body) {
		return new Uint8Array();
	}
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/**
 * Serve the first-party tracker and accept its beacons. Responses never echo
 * whether an event was counted, filtered or deduplicated.
 */
export async function handleWebAnalyticsRequest(
	request: Request,
	pathname: string,
	context: WebAnalyticsRequestContext,
): Promise<Response> {
	const { config } = context;
	if (pathname === WEB_ANALYTICS_SCRIPT_PATH) {
		if (request.method !== "GET" && request.method !== "HEAD") {
			return empty(405, { Allow: "GET, HEAD" });
		}
		if (!config) {
			return empty(404);
		}
		return new Response(
			request.method === "HEAD" ? null : WEB_ANALYTICS_SCRIPT,
			{
				headers: {
					"Content-Type": "application/javascript; charset=utf-8",
					"Cache-Control": "public, max-age=3600",
					"X-Content-Type-Options": "nosniff",
					"Cross-Origin-Resource-Policy": "same-origin",
				},
			},
		);
	}
	if (pathname !== WEB_ANALYTICS_EVENT_PATH) {
		return empty(404);
	}
	if (request.method !== "POST") {
		return empty(405, { Allow: "POST" });
	}
	if (!config) {
		return empty(404);
	}
	// Beacons come straight from browsers on the site's own origin: service
	// bindings and asset fetches carry no visitor and are refused.
	const fetchSite = request.headers.get("Sec-Fetch-Site");
	if (
		context.trustedInternal ||
		request.headers.get("Origin") !== context.publicOrigin ||
		(fetchSite !== null && fetchSite !== "same-origin")
	) {
		return empty(403);
	}
	const body = await readBoundedBody(request, WEB_ANALYTICS_MAX_BODY_BYTES);
	if (!body) {
		return empty(413);
	}
	let beacon: unknown;
	try {
		beacon = JSON.parse(new TextDecoder().decode(body));
	} catch {
		return empty(400);
	}
	if (
		typeof beacon !== "object" ||
		beacon === null ||
		(beacon as { site?: unknown }).site !== config.siteToken
	) {
		return empty(403);
	}
	const { clientIp } = context;
	if (!clientIp) {
		return empty(204);
	}
	let response: Response;
	try {
		response = await context.internal.fetch(
			"http://internal/web-analytics/events",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectId: context.projectId,
					deploymentId: context.deploymentId,
					host: context.host.toLowerCase(),
					clientIp,
					userAgent: (request.headers.get("User-Agent") ?? "").slice(0, 1024),
					beacon,
				}),
			},
		);
	} catch {
		return empty(503);
	}
	await response.body?.cancel().catch(() => undefined);
	if (response.status >= 500) {
		return empty(503);
	}
	return empty(response.status === 400 ? 400 : 204);
}

function latin1(bytes: Uint8Array): string {
	let text = "";
	for (let i = 0; i < bytes.length; i += 8192) {
		text += String.fromCharCode(...bytes.subarray(i, i + 8192));
	}
	return text;
}

function decodeEntities(value: string): string {
	return value
		.replace(/&quot;/gi, '"')
		.replace(/&#0*39;|&apos;/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&amp;/gi, "&");
}

function parseAttributes(tag: string): Map<string, string> {
	const attributes = new Map<string, string>();
	const pattern =
		/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
	const start = tag.search(/[\s/]/);
	if (start === -1) {
		return attributes;
	}
	for (const match of tag.slice(start).matchAll(pattern)) {
		const name = match[1].toLowerCase();
		if (!attributes.has(name)) {
			attributes.set(
				name,
				decodeEntities(match[2] ?? match[3] ?? match[4] ?? ""),
			);
		}
	}
	return attributes;
}

/** Index of the `>` closing the tag that starts at `start`, honoring quotes. */
function findTagEnd(text: string, start: number): number {
	let quote: string | null = null;
	for (let i = start + 1; i < text.length; i++) {
		const char = text[i];
		if (quote) {
			if (char === quote) {
				quote = null;
			}
		} else if (char === '"' || char === "'") {
			quote = char;
		} else if (char === ">") {
			return i;
		}
	}
	return -1;
}

function findEndTag(text: string, name: string, from: number): number {
	let index = text.indexOf(`</${name}`, from);
	while (index !== -1) {
		const after = text[index + name.length + 2];
		if (after === undefined || /[\s/>]/.test(after)) {
			return index;
		}
		index = text.indexOf(`</${name}`, index + 1);
	}
	return -1;
}

/**
 * Encodings in which the ASCII bytes of markup mean what they look like and
 * no byte sequence changes state. Anything else (ISO-2022-*, UTF-16, unknown
 * labels) is served untouched.
 */
const ASCII_COMPATIBLE_CHARSETS = new Set([
	"utf-8",
	"utf8",
	"unicode-1-1-utf-8",
	"unicode11utf8",
	"unicode20utf8",
	"x-unicode20utf8",
	"us-ascii",
	"ascii",
	"ansi_x3.4-1968",
	"iso-8859-1",
	"iso8859-1",
	"iso_8859-1",
	"iso88591",
	"latin1",
	"l1",
	"cp819",
	"ibm819",
	"csisolatin1",
	"iso-ir-100",
	"windows-1252",
	"cp1252",
	"x-cp1252",
	"iso-8859-15",
	"iso8859-15",
	"iso_8859-15",
	"latin9",
]);

function declaredCharset(attributes: Map<string, string>): string | null {
	const charset = attributes.get("charset");
	if (charset !== undefined) {
		return charset.trim().toLowerCase();
	}
	if (attributes.get("http-equiv")?.trim().toLowerCase() === "content-type") {
		const match = /charset\s*=\s*["']?([^"';\s]+)/i.exec(
			attributes.get("content") ?? "",
		);
		return match ? match[1].toLowerCase() : null;
	}
	return null;
}

const RAW_TEXT_ELEMENTS = new Set([
	"script",
	"style",
	"textarea",
	"title",
	"noscript",
	"template",
	"xmp",
	"iframe",
	"noembed",
	"noframes",
]);

export type InjectionDecision =
	| { action: "inject"; at: number }
	| { action: "skip"; reason: string }
	| { action: "more" };

/**
 * Find where the tracker tag goes: before `</head>`, or before `<body>` when
 * the head end tag is omitted. Comments and raw-text elements (scripts,
 * styles, templates) are skipped so a `</head>` inside them never matches.
 * Pages carrying the tracker already, or a meta Content-Security-Policy that
 * would block it, are left alone.
 */
export function findInjectionPoint(
	bytes: Uint8Array,
	origin: string,
): InjectionDecision {
	// An escape byte can switch a stateful encoding such as ISO-2022-JP,
	// whether declared or detected by the browser.
	if (bytes.includes(0x1b)) {
		return { action: "skip", reason: "charset" };
	}
	const text = latin1(bytes).toLowerCase();
	const metaPolicies: string[] = [];
	let i = 0;
	while (i < text.length) {
		const lt = text.indexOf("<", i);
		if (lt === -1) {
			return { action: "more" };
		}
		if (text.startsWith("<!--", lt)) {
			const end = text.indexOf("-->", lt + 4);
			if (end === -1) {
				return { action: "more" };
			}
			i = end + 3;
			continue;
		}
		const match = /^<(\/?)([a-z][a-z0-9-]*)/.exec(text.slice(lt, lt + 32));
		if (!match) {
			i = lt + 1;
			continue;
		}
		const closing = match[1] === "/";
		const name = match[2];
		const tagEnd = findTagEnd(text, lt);
		if (tagEnd === -1) {
			return { action: "more" };
		}
		if (!closing && name === "plaintext") {
			return { action: "skip", reason: "plaintext" };
		}
		if ((closing && name === "head") || (!closing && name === "body")) {
			if (
				metaPolicies.length > 0 &&
				!cspAllowsWebAnalytics(metaPolicies, origin)
			) {
				return { action: "skip", reason: "csp" };
			}
			return { action: "inject", at: lt };
		}
		if (!closing) {
			const tag = latin1(bytes.subarray(lt, tagEnd + 1));
			if (name === "meta") {
				const attributes = parseAttributes(tag);
				const charset = declaredCharset(attributes);
				if (charset !== null && !ASCII_COMPATIBLE_CHARSETS.has(charset)) {
					return { action: "skip", reason: "charset" };
				}
				if (
					attributes.get("http-equiv")?.trim().toLowerCase() ===
					"content-security-policy"
				) {
					metaPolicies.push(attributes.get("content") ?? "");
				}
			}
			if (name === "script") {
				const attributes = parseAttributes(tag);
				const src = attributes.get("src")?.trim();
				if (
					attributes.has("data-ploy-site") ||
					src === WEB_ANALYTICS_SCRIPT_PATH ||
					src === `${origin}${WEB_ANALYTICS_SCRIPT_PATH}`
				) {
					return { action: "skip", reason: "present" };
				}
			}
			// Raw-text elements end only at their own end tag; a trailing "/>"
			// does not self-close them in HTML.
			if (RAW_TEXT_ELEMENTS.has(name)) {
				const close = findEndTag(text, name, tagEnd + 1);
				if (close === -1) {
					return { action: "more" };
				}
				// "<!--" inside a script enters the escaped tokenizer states,
				// where an inner "<script" can hide the real end tag. Rather
				// than emulate them, leave such pages to the manual snippet.
				if (
					name === "script" &&
					text.slice(tagEnd + 1, close).includes("<!--")
				) {
					return { action: "skip", reason: "script-escape" };
				}
				i = close;
				continue;
			}
		}
		i = tagEnd + 1;
	}
	return { action: "more" };
}

function injectionStream(
	snippet: Uint8Array,
	origin: string,
): TransformStream<Uint8Array, Uint8Array> {
	// One preallocated buffer: appending a chunk copies only that chunk.
	const buffer = new Uint8Array(MAX_SCAN_BYTES);
	let length = 0;
	let settled = false;
	let scans = 0;
	let scannedLength = 0;
	const settle = (
		controller: TransformStreamDefaultController<Uint8Array>,
		decision: InjectionDecision | null,
	) => {
		const pending = buffer.slice(0, length);
		if (decision?.action === "inject") {
			controller.enqueue(pending.subarray(0, decision.at));
			controller.enqueue(snippet);
			controller.enqueue(pending.subarray(decision.at));
		} else if (pending.length > 0) {
			controller.enqueue(pending);
		}
		settled = true;
		length = 0;
	};
	return new TransformStream({
		transform(chunk, controller) {
			if (settled) {
				controller.enqueue(chunk);
				return;
			}
			// Only the first MAX_SCAN_BYTES of the document are ever scanned;
			// the rest of an oversized chunk passes through untouched.
			const head = chunk.subarray(0, MAX_SCAN_BYTES - length);
			buffer.set(head, length);
			length += head.length;
			const remainder = chunk.subarray(head.length);
			const full = length >= MAX_SCAN_BYTES;
			if (
				full ||
				head.includes(0x3e) ||
				length - scannedLength >= RESCAN_BYTES
			) {
				scans++;
				scannedLength = length;
				const decision = findInjectionPoint(buffer.subarray(0, length), origin);
				if (decision.action !== "more" || full || scans >= MAX_SCANS) {
					settle(controller, decision);
				}
			}
			if (remainder.length > 0) {
				if (!settled) {
					settle(controller, null);
				}
				controller.enqueue(remainder);
			}
		},
		flush(controller) {
			if (!settled) {
				settle(
					controller,
					scannedLength < length && scans < MAX_SCANS
						? findInjectionPoint(buffer.subarray(0, length), origin)
						: null,
				);
			}
		},
	});
}

function isGzip(bytes: Uint8Array): boolean {
	return bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function isZlib(bytes: Uint8Array): boolean {
	const [first, second] = bytes;
	return (
		first !== undefined &&
		second !== undefined &&
		(first & 0x0f) === 8 &&
		((first << 8) | second) % 31 === 0
	);
}

function looksLikeText(bytes: Uint8Array): boolean {
	let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
	while (
		i < bytes.length &&
		[0x09, 0x0a, 0x0c, 0x0d, 0x20].includes(bytes[i])
	) {
		i++;
	}
	return i < bytes.length && bytes[i] === 0x3c;
}

/** Whether an Accept header explicitly asks for HTML (`text/html`, q > 0). */
function acceptsHtml(accept: string | null): boolean {
	return (accept ?? "").split(",").some((range) => {
		const [type, ...params] = range.split(";").map((part) => part.trim());
		if (type?.toLowerCase() !== "text/html") {
			return false;
		}
		const quality = params.find((param) => /^q\s*=/i.test(param));
		return quality === undefined || Number(quality.split("=")[1]?.trim()) > 0;
	});
}

/**
 * Only page loads are candidates: browsers mark them with Sec-Fetch-Dest;
 * clients without fetch metadata must explicitly accept HTML. API calls and
 * other fetches keep their validators untouched.
 */
function eligibleRequest(
	request: Request,
	pathname: string,
	trustedInternal: boolean,
): boolean {
	const fetchDest = request.headers.get("Sec-Fetch-Dest");
	return (
		!trustedInternal &&
		request.method === "GET" &&
		!pathname.startsWith("/_ploy/") &&
		(fetchDest === null
			? acceptsHtml(request.headers.get("Accept"))
			: ["document", "iframe", "frame"].includes(fetchDest))
	);
}

function eligible(response: Response): boolean {
	const mediaType = response.headers
		.get("Content-Type")
		?.split(";", 1)[0]
		?.trim()
		.toLowerCase();
	return (
		response.status === 200 &&
		response.body !== null &&
		mediaType === "text/html" &&
		!response.headers.has("Content-Range") &&
		!/attachment/i.test(response.headers.get("Content-Disposition") ?? "") &&
		!(response.headers.get("Cache-Control") ?? "")
			.split(",")
			.some((directive) => directive.trim().toLowerCase() === "no-transform")
	);
}

const ENTITY_TAG_MARKER = "-ploy-wa-";

/** Identifies the snippet's site token inside validators; the token is public. */
function siteKey(siteToken: string): string {
	return siteToken.slice(3, 15);
}

/**
 * The validator of an injected page: the origin's tag, marked with the site
 * token, so a cached page is revalidated against both the origin content and
 * the current web analytics settings.
 */
export function injectedEntityTag(
	entityTag: string,
	siteToken: string,
): string | null {
	const match = /^(W\/)?"([^"]*)"$/.exec(entityTag.trim());
	if (!match) {
		return null;
	}
	return `W/"${match[2]}${ENTITY_TAG_MARKER}${siteKey(siteToken)}${match[1] ? "w" : "s"}"`;
}

function originEntityTag(tag: string, siteToken: string): string | null {
	const match = /^W\/"(.*)-ploy-wa-([A-Za-z0-9_-]{12})([ws])"$/.exec(tag);
	if (!match || match[2] !== siteKey(siteToken)) {
		return null;
	}
	return match[3] === "w" ? `W/"${match[1]}"` : `"${match[1]}"`;
}

/**
 * Rewrite a page request's validators before it reaches the origin. A cached
 * copy is only reusable if it was injected for the current site token: its
 * marked tag is translated back to the origin's, while plain tags (pages
 * cached before web analytics was enabled), tags of an older token and
 * If-Modified-Since are dropped so the origin sends a full page to inject.
 * Returns whether the response may be injected.
 */
export function prepareWebAnalyticsRequest(
	request: Request,
	options: {
		config: WebAnalyticsConfig | undefined;
		pathname: string;
		trustedInternal: boolean;
	},
): boolean {
	const { config } = options;
	if (
		!config?.autoInject ||
		!isWebAnalyticsSiteToken(config.siteToken) ||
		!eligibleRequest(request, options.pathname, options.trustedInternal)
	) {
		return false;
	}
	request.headers.delete("If-Modified-Since");
	const ifNoneMatch = request.headers.get("If-None-Match");
	if (ifNoneMatch !== null) {
		const tags = [...ifNoneMatch.matchAll(/(?:W\/)?"[^"]*"/g)]
			.map((match) => originEntityTag(match[0], config.siteToken))
			.filter((tag): tag is string => tag !== null);
		if (tags.length > 0) {
			request.headers.set("If-None-Match", tags.join(", "));
		} else {
			request.headers.delete("If-None-Match");
		}
	}
	return true;
}

/**
 * Add the tracker to an HTML document, streaming. The page's own
 * Content-Security-Policy is never changed: when it would block a same-origin
 * script or beacon the page is served untouched and the dashboard offers the
 * manual snippet instead. Compressed bodies (gzip/deflate) are decoded and
 * left for the handler's compressor; other encodings are never touched.
 */
export async function injectWebAnalytics(
	request: Request,
	response: Response,
	options: {
		config: WebAnalyticsConfig | undefined;
		/** From {@link prepareWebAnalyticsRequest}. */
		prepared: boolean;
		publicOrigin: string;
	},
): Promise<Response> {
	const { config } = options;
	if (!options.prepared || !config) {
		return response;
	}
	if (response.status === 304) {
		// Only a marked validator of the current token reaches the origin, so
		// the cached copy is an injected page: keep its validator marked.
		const headers = new Headers(response.headers);
		const entityTag = headers.get("ETag");
		const marked = entityTag
			? injectedEntityTag(entityTag, config.siteToken)
			: null;
		if (marked) {
			headers.set("ETag", marked);
		} else {
			headers.delete("ETag");
		}
		headers.delete("Last-Modified");
		return new Response(null, {
			status: 304,
			statusText: response.statusText,
			headers,
		});
	}
	const charset = /charset\s*=\s*"?([^";\s]+)/i
		.exec(response.headers.get("Content-Type") ?? "")?.[1]
		?.toLowerCase();
	if (
		!eligible(response) ||
		(charset !== undefined && !ASCII_COMPATIBLE_CHARSETS.has(charset)) ||
		!cspAllowsWebAnalytics(
			response.headers.has("Content-Security-Policy")
				? [response.headers.get("Content-Security-Policy")!]
				: [],
			options.publicOrigin,
		)
	) {
		return response;
	}
	const reader = response.body!.getReader();
	const first = await reader.read();
	const head = first.done ? new Uint8Array() : first.value;
	const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
		start(controller) {
			if (!first.done) {
				controller.enqueue(first.value);
			}
		},
		async pull(controller) {
			const next = await reader.read();
			if (next.done) {
				controller.close();
			} else {
				controller.enqueue(next.value);
			}
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
	const encoding = response.headers
		.get("Content-Encoding")
		?.trim()
		.toLowerCase();
	let decoded: ReadableStream<Uint8Array> | null = null;
	if (looksLikeText(head)) {
		decoded = body;
	} else if ((encoding === "gzip" || encoding === "x-gzip") && isGzip(head)) {
		decoded = body.pipeThrough(new DecompressionStream("gzip"));
	} else if (encoding === "deflate" && isZlib(head)) {
		decoded = body.pipeThrough(new DecompressionStream("deflate"));
	}
	if (!decoded) {
		return new Response(body, response);
	}
	const headers = new Headers(response.headers);
	headers.delete("Content-Encoding");
	headers.delete("Content-Length");
	const entityTag = headers.get("ETag");
	const marked = entityTag
		? injectedEntityTag(entityTag, config.siteToken)
		: null;
	if (marked) {
		headers.set("ETag", marked);
	} else {
		headers.delete("ETag");
	}
	headers.delete("Last-Modified");
	const snippet = new TextEncoder().encode(
		webAnalyticsSnippet(config.siteToken),
	);
	return new Response(
		decoded.pipeThrough(injectionStream(snippet, options.publicOrigin)),
		{ status: response.status, statusText: response.statusText, headers },
	);
}
