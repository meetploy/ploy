import { createServer, type Server } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { callFailureCause, wasNeverSent } from "./call-failure.js";

import type { AddressInfo } from "node:net";

let server: Server | undefined;

afterEach(() => {
	server?.closeAllConnections();
	server?.close();
	server = undefined;
});

async function listen(onRequest: (server: Server) => void): Promise<string> {
	server = createServer();
	onRequest(server);
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

const failure = async (url: string, init?: RequestInit) =>
	await fetch(url, init).then(
		() => undefined,
		(error: unknown) => error,
	);

describe("wasNeverSent", () => {
	it("is true when the connection is refused", async () => {
		const url = await listen(() => undefined);
		server?.close();

		const error = await failure(url);

		expect(callFailureCause(error).code).toBe("ECONNREFUSED");
		expect(wasNeverSent(error)).toBe(true);
	});

	it("is true when the name has no address", async () => {
		expect(wasNeverSent(await failure("http://handler.invalid"))).toBe(true);
	});

	it("is true when connecting takes too long", () => {
		const cause = Object.assign(new Error("Connect Timeout Error"), {
			code: "UND_ERR_CONNECT_TIMEOUT",
		});

		expect(wasNeverSent(new TypeError("fetch failed", { cause }))).toBe(true);
	});

	it("is false when the connection breaks after sending", async () => {
		const url = await listen((target) =>
			target.on("request", (request) => request.socket.destroy()),
		);

		expect(wasNeverSent(await failure(url))).toBe(false);
	});

	it("is false when the caller's limit ends the call", async () => {
		const url = await listen(() => undefined);

		const error = await failure(url, { signal: AbortSignal.timeout(100) });

		expect(callFailureCause(error).code).toBe("TimeoutError");
		expect(wasNeverSent(error)).toBe(false);
	});
});
