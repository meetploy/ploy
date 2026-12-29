import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { getTrustedClientIpHeader } from "@meetploy/shared";

import publicIngress from "./public-ingress.js";
import { authProxyHeadersForEnv } from "./serve.js";

/*
 * The per-client-IP sign-in limit depends on two workers agreeing: public
 * ingress overwrites X-Real-IP with the edge-observed address only when it has
 * PLOY_CLIENT_IP_HEADER, and the main worker trusts X-Real-IP only when it has
 * the same binding. These tests build both workers' env from the real
 * workerd.capnp the way workerd does, so a binding missing from either worker
 * fails here instead of silently keying every visitor on the edge proxy.
 */

const workerdConfig = readFileSync(
	new URL("../workerd.capnp", import.meta.url),
	"utf8",
);

/** Cap'n Proto `#` comments (outside string literals) removed. */
function stripComments(source: string): string {
	return source.replace(/^((?:[^"#\n]|"(?:[^"\\\n]|\\.)*")*)#.*$/gm, "$1");
}

/** The const a service's `worker = .name` points at, as [start, end). */
function serviceWorkerRange(source: string, service: string): [number, number] {
	const match = new RegExp(
		`\\(name = "${service}", worker = \\.(\\w+)\\)`,
	).exec(source);
	if (!match) {
		throw new Error(`service ${service} not found in workerd.capnp`);
	}
	const start = source.indexOf(`const ${match[1]} :Workerd.Worker = (`);
	if (start === -1) {
		throw new Error(`worker ${match[1]} not found in workerd.capnp`);
	}
	return [start, source.indexOf("\n);", start)];
}

/**
 * The env workerd gives a worker for these process variables: every
 * `fromEnvironment` binding that is not commented out, null when the variable
 * is unset.
 */
function workerEnv(
	source: string,
	service: string,
	processEnv: Record<string, string>,
): { PLOY_CLIENT_IP_HEADER?: string } {
	const config = stripComments(source);
	const env: Record<string, string | null> = {};
	const [start, end] = serviceWorkerRange(config, service);
	for (const [, name, variable] of config
		.slice(start, end)
		.matchAll(/\(name = "(\w+)", fromEnvironment = "(\w+)"\)/g)) {
		env[name] = processEnv[variable] ?? null;
	}
	return env as { PLOY_CLIENT_IP_HEADER?: string };
}

const BINDING =
	'(name = "PLOY_CLIENT_IP_HEADER", fromEnvironment = "PLOY_CLIENT_IP_HEADER")';

/** `source` with the service's client IP binding commented out. */
function commentOutBinding(source: string, service: string): string {
	const [start, end] = serviceWorkerRange(source, service);
	const at = source.indexOf(BINDING, start);
	if (at === -1 || at > end) {
		throw new Error(`${service} has no client IP binding to comment out`);
	}
	return `${source.slice(0, at)}# ${source.slice(at)}`;
}

const USER_AGENT =
	"Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";

const production = { PLOY_CLIENT_IP_HEADER: "X-Ploy-Client-IP" };

/**
 * The headers a browser sign-in reaches Ploy Auth with, through public ingress
 * and the main worker's real `/_ploy/auth/*` header code, both given the env
 * `source` binds in production.
 */
async function browserSignInHeaders(
	source: string,
): Promise<Record<string, string>> {
	let forwarded: Request | undefined;
	await publicIngress.fetch(
		new Request("http://app.example.com/_ploy/auth/signin", {
			method: "POST",
			headers: {
				"X-Ploy-Client-IP": "198.51.100.7",
				"X-Real-IP": "192.0.2.1",
				"X-Forwarded-For": "192.0.2.1, 10.64.3.9",
				"User-Agent": USER_AGENT,
			},
		}),
		{
			...workerEnv(source, "publicIngress", production),
			core: {
				fetch: (request: Request) => {
					forwarded = request;
					return Promise.resolve(new Response(null));
				},
			},
		},
	);
	if (!forwarded) {
		throw new Error("public ingress did not forward the request");
	}
	// The main worker's socket peer is the edge proxy (a Caddy pod).
	Object.defineProperty(forwarded, "cf", {
		value: { clientIp: "10.64.3.9:40000" },
	});
	return authProxyHeadersForEnv(
		forwarded,
		workerEnv(source, "main", production),
		{
			requestId: "req",
			attemptId: "att",
			publicOrigin: "https://app.example.com",
		},
	);
}

async function browserSignInClientIp(
	source: string,
): Promise<string | undefined> {
	return (await browserSignInHeaders(source))["X-Ploy-Client-Ip"];
}

describe("client IP header binding (workerd.capnp)", () => {
	it.each(["main", "publicIngress"])(
		"gives the %s worker PLOY_CLIENT_IP_HEADER from the environment",
		(service) => {
			const env = workerEnv(workerdConfig, service, production);
			expect(getTrustedClientIpHeader(env)).toBe("X-Ploy-Client-IP");
		},
	);

	it("leaves both workers untrusted when the variable is unset", () => {
		for (const service of ["main", "publicIngress"]) {
			const env = workerEnv(workerdConfig, service, {});
			expect(env).toHaveProperty("PLOY_CLIENT_IP_HEADER", null);
			expect(getTrustedClientIpHeader(env)).toBeNull();
		}
	});

	it("keys browser sign-in on the edge-observed client, not the edge proxy", async () => {
		expect(await browserSignInClientIp(workerdConfig)).toBe("198.51.100.7");
	});

	it("hands Ploy Auth the visitor's address and browser for sign-in records", async () => {
		expect(await browserSignInHeaders(workerdConfig)).toMatchObject({
			"X-Ploy-Auth-Transport": "browser",
			"X-Ploy-Client-Ip": "198.51.100.7",
			"User-Agent": USER_AGENT,
		});
	});

	it.each(["main", "publicIngress"])(
		"does not count a commented-out binding in the %s worker",
		(service) => {
			const env = workerEnv(
				commentOutBinding(workerdConfig, service),
				service,
				production,
			);
			expect(env).not.toHaveProperty("PLOY_CLIENT_IP_HEADER");
			expect(getTrustedClientIpHeader(env)).toBeNull();
		},
	);

	it("fails the wiring check when the main worker's binding is commented out", async () => {
		// workerd binds nothing, so every visitor is keyed on the edge proxy.
		expect(
			await browserSignInClientIp(commentOutBinding(workerdConfig, "main")),
		).toBe("10.64.3.9");
	});
});
