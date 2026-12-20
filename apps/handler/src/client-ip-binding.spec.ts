import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { getTrustedClientIpHeader } from "@meetploy/shared";

import publicIngress from "./public-ingress.js";
import { authProxyHeaders } from "./serve.js";

/*
 * The per-client-IP sign-in limit depends on two workers agreeing: public
 * ingress overwrites X-Real-IP with the edge-observed address only when it has
 * PLOY_CLIENT_IP_HEADER, and the main worker trusts X-Real-IP only when it has
 * the same binding. These tests build both workers' env from the real
 * workerd.capnp the way workerd does, so a binding missing from either worker
 * fails here instead of silently keying every visitor on the edge proxy.
 */

const config = readFileSync(
	new URL("../workerd.capnp", import.meta.url),
	"utf8",
);

/** The const a service's `worker = .name` points at. */
function serviceWorker(service: string): string {
	const match = new RegExp(
		`\\(name = "${service}", worker = \\.(\\w+)\\)`,
	).exec(config);
	if (!match) {
		throw new Error(`service ${service} not found in workerd.capnp`);
	}
	const start = config.indexOf(`const ${match[1]} :Workerd.Worker = (`);
	if (start === -1) {
		throw new Error(`worker ${match[1]} not found in workerd.capnp`);
	}
	return config.slice(start, config.indexOf("\n);", start));
}

/**
 * The env workerd gives a worker for these process variables: every
 * `fromEnvironment` binding, null when the variable is unset.
 */
function workerEnv(
	service: string,
	processEnv: Record<string, string>,
): Record<string, string | null> {
	const env: Record<string, string | null> = {};
	for (const [, name, variable] of serviceWorker(service).matchAll(
		/\(name = "(\w+)", fromEnvironment = "(\w+)"\)/g,
	)) {
		env[name] = processEnv[variable] ?? null;
	}
	return env;
}

const production = { PLOY_CLIENT_IP_HEADER: "X-Ploy-Client-IP" };

describe("client IP header binding (workerd.capnp)", () => {
	it.each(["main", "publicIngress"])(
		"gives the %s worker PLOY_CLIENT_IP_HEADER from the environment",
		(service) => {
			const env = workerEnv(service, production);
			expect(
				getTrustedClientIpHeader(env as { PLOY_CLIENT_IP_HEADER?: string }),
			).toBe("X-Ploy-Client-IP");
		},
	);

	it("leaves both workers untrusted when the variable is unset", () => {
		for (const service of ["main", "publicIngress"]) {
			const env = workerEnv(service, {});
			expect(env).toHaveProperty("PLOY_CLIENT_IP_HEADER", null);
			expect(
				getTrustedClientIpHeader(env as { PLOY_CLIENT_IP_HEADER?: string }),
			).toBeNull();
		}
	});

	it("keys browser sign-in on the edge-observed client, not the edge proxy", async () => {
		const ingressEnv = workerEnv("publicIngress", production);
		const mainEnv = workerEnv("main", production);

		let forwarded: Request | undefined;
		await publicIngress.fetch(
			new Request("http://app.example.com/_ploy/auth/signin", {
				method: "POST",
				headers: {
					"X-Ploy-Client-IP": "198.51.100.7",
					"X-Real-IP": "192.0.2.1",
					"X-Forwarded-For": "192.0.2.1, 10.64.3.9",
				},
			}),
			{
				...(ingressEnv as { PLOY_CLIENT_IP_HEADER?: string }),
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

		// Same expression as the /_ploy/auth/* proxy in serve.ts.
		const headers = authProxyHeaders(forwarded, {
			requestId: "req",
			attemptId: "att",
			publicOrigin: "https://app.example.com",
			trustedClientIpHeader:
				getTrustedClientIpHeader(
					mainEnv as { PLOY_CLIENT_IP_HEADER?: string },
				) !== null,
		});
		expect(headers["X-Ploy-Client-Ip"]).toBe("198.51.100.7");
	});
});
