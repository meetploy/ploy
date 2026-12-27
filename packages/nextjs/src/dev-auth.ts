/**
 * Ploy Auth at the app's own address during `next dev`.
 *
 * A deployment answers `/_ploy/auth/*` before the request reaches the app. This
 * does the same in the process of the Next.js dev server, so the app needs no
 * rewrite or route, and nothing that a build could pick up. Load it only behind
 * a check for development.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import { text } from "node:stream/consumers";
import { TLSSocket } from "node:tls";

import { AUTH_HOOK_HEADER } from "./auth-hook-runtime.js";
import { hasPloyHandlerRoute } from "./handler-route.js";
import { POST as handleDelivery, registerHandlers } from "./handler.js";
import { importPloyHandlers } from "./handlers-source.js";

const AUTH_PATH = "/_ploy/auth/";
const HANDLER_PATH = "/ploy-handler";
const HOP_BY_HOP_HEADERS = [
	"connection",
	"keep-alive",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
];

const requestOrigin = new AsyncLocalStorage<string>();
/** Where the emulator runs. Set by the first call and updated by later ones. */
let emulator: URL | undefined;

/**
 * Serve `/_ploy/auth/*` from the emulator at `emulatorUrl` on every HTTP server
 * of this process.
 */
export function serveDevAuth(emulatorUrl: string): void {
	const installed = emulator !== undefined;
	emulator = new URL(emulatorUrl);
	if (installed) {
		return;
	}
	for (const { prototype } of [http.Server, https.Server]) {
		const emit = Reflect.get(prototype, "emit") as (
			this: unknown,
			...args: unknown[]
		) => boolean;
		Reflect.set(
			prototype,
			"emit",
			function (this: unknown, ...args: unknown[]): boolean {
				if (args[0] !== "request") {
					return emit.apply(this, args);
				}
				const [, req, res] = args as [string, IncomingMessage, ServerResponse];
				const pass = () =>
					requestOrigin.run(originOf(req), () => emit.apply(this, args));
				const authPath = authPathOf(req);
				if (authPath) {
					forward(req, res, authPath);
					return true;
				}
				if (isAuthHook(req)) {
					answerAuthHook(req, res, pass).catch(() => res.destroy());
					return true;
				}
				return pass();
			},
		);
	}
}

/**
 * The address of the request being handled, which links in emails point to, or
 * undefined outside of a request.
 */
export function devRequestOrigin(): string | undefined {
	return requestOrigin.getStore();
}

function forwardedHost(req: IncomingMessage): string {
	return (
		String(req.headers["x-forwarded-host"] ?? "") || (req.headers.host ?? "")
	);
}

function forwardedProto(req: IncomingMessage): string {
	return (
		String(req.headers["x-forwarded-proto"] ?? "") ||
		(req.socket instanceof TLSSocket ? "https" : "http")
	);
}

function originOf(req: IncomingMessage): string {
	const [proto, host] = [forwardedProto(req), forwardedHost(req)].map(
		(value) => value.split(",")[0]?.trim() ?? "",
	);
	return `${proto}://${host}`;
}

/**
 * The path below the emulator's `/auth` with the query, or null for a request
 * that belongs to the app. The URL parser resolves dot segments first, so that
 * no path leads to the emulator's other routes.
 */
function authPathOf(req: IncomingMessage): string | null {
	if (!req.url?.includes(AUTH_PATH)) {
		return null;
	}
	try {
		const { pathname, search } = new URL(req.url, "http://localhost");
		return pathname.startsWith(AUTH_PATH)
			? pathname.slice(AUTH_PATH.length) + search
			: null;
	} catch {
		return null;
	}
}

function withoutHopByHop(
	headers: http.IncomingHttpHeaders,
): http.OutgoingHttpHeaders {
	return Object.fromEntries(
		Object.entries(headers).filter(
			([name]) => !HOP_BY_HOP_HEADERS.includes(name),
		),
	);
}

function forward(
	req: IncomingMessage,
	res: ServerResponse,
	authPath: string,
): void {
	const target = new URL(emulator ?? "http://localhost");
	const { request } = target.protocol === "https:" ? https : http;
	const upstream = request(
		{
			protocol: target.protocol,
			// Node takes an IPv6 address without the brackets of a URL.
			hostname: target.hostname.replace(/^\[|\]$/g, ""),
			port: target.port,
			path: `/auth/${authPath}`,
			method: req.method,
			agent: false,
			headers: {
				...withoutHopByHop(req.headers),
				host: target.host,
				"x-forwarded-host": forwardedHost(req),
				"x-forwarded-proto": forwardedProto(req),
				// The emulator trusts a binding more than a browser.
				"x-ploy-auth-transport": "browser",
			},
		},
		(response) => {
			res.writeHead(
				response.statusCode ?? 502,
				withoutHopByHop(response.headers),
			);
			response.pipe(res);
			response.on("error", () => res.destroy());
		},
	);
	upstream.on("error", () => {
		if (res.headersSent || res.destroyed) {
			res.destroy();
			return;
		}
		sendJson(res, 502, {
			error: "auth_unavailable",
			code: "auth_unavailable",
			message: `The Ploy emulator does not answer at ${target.origin}. Start the app with \`ploy dev\`.`,
		});
	});
	res.on("close", () => upstream.destroy());
	req.pipe(upstream);
}

function sendJson(res: ServerResponse, status: number, body: object): void {
	res
		.writeHead(status, { "Content-Type": "application/json" })
		.end(JSON.stringify(body));
}

function isAuthHook(req: IncomingMessage): boolean {
	return (
		req.method === "POST" &&
		req.url === HANDLER_PATH &&
		req.headers[AUTH_HOOK_HEADER.toLowerCase()] !== undefined
	);
}

/**
 * Runs the `auth` hooks of an app without a `/ploy-handler` route, which only
 * queues, workflows, cron triggers and received email need. An app that has the
 * route answers there itself.
 */
async function answerAuthHook(
	req: IncomingMessage,
	res: ServerResponse,
	pass: () => boolean,
): Promise<void> {
	if (await hasPloyHandlerRoute()) {
		pass();
		return;
	}
	let failure: string | undefined;
	const loaded = await importPloyHandlers<
		Parameters<typeof registerHandlers>[0]
	>((path, error) => {
		failure ??= `${path} could not be loaded: ${error instanceof Error ? error.message : String(error)}`;
	});
	if (loaded) {
		registerHandlers(loaded.handlers);
	} else if (failure) {
		// The file may hold a hook that refuses this sign-up, so do not skip it.
		sendJson(res, 500, { success: false, error: failure });
		return;
	}
	const response = await handleDelivery(
		new Request(`http://localhost${HANDLER_PATH}`, {
			method: "POST",
			headers: {
				[AUTH_HOOK_HEADER]: String(req.headers[AUTH_HOOK_HEADER.toLowerCase()]),
			},
			body: await text(req),
		}),
	);
	res
		.writeHead(response.status, { "Content-Type": "application/json" })
		.end(await response.text());
}
