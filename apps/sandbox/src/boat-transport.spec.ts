import { createServer, type Server } from "node:http";

import { afterEach, expect, test, vi } from "vitest";

import { SANDBOX_MAX_EXEC_MS } from "@meetploy/sandbox-core";

import { BoatRuntime, createBoatApi } from "./boat-runtime.js";

let server: Server | undefined;
const timers: ReturnType<typeof setTimeout>[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const timer of timers.splice(0)) {
		clearTimeout(timer);
	}
	if (server) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server!.close(() => resolve()));
		server = undefined;
	}
});

async function slowApi() {
	server = createServer((_request, response) => {
		response.writeHead(200, { "Content-Type": "application/octet-stream" });
		response.write("first");
		timers.push(setTimeout(() => response.end("last"), 150));
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Missing test server address");
	}
	return createBoatApi({
		apiKey: "synthetic-test-key",
		basePath: `http://127.0.0.1:${String(address.port)}`,
	});
}

function shortControlDeadline() {
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	return vi
		.spyOn(AbortSignal, "timeout")
		.mockImplementation((ms) => timeout(ms === 30_000 ? 50 : ms));
}

test("artifact bodies outlive the control deadline", async () => {
	const api = await slowApi();
	const timeout = shortControlDeadline();
	const signal = new AbortController().signal;
	const stream = await new BoatRuntime({ api }).download(
		"bx_fixture",
		"result.pack",
		signal,
	);
	await expect(new Response(stream).text()).resolves.toBe("firstlast");
	expect(timeout).not.toHaveBeenCalled();
});

test("artifact streams retain caller cancellation after headers", async () => {
	const api = await slowApi();
	const controller = new AbortController();
	const stream = await new BoatRuntime({ api }).download(
		"bx_fixture",
		"result.pack",
		controller.signal,
	);
	const reader = stream.getReader();
	expect((await reader.read()).value?.length).toBeGreaterThan(0);
	controller.abort();
	await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
});

test("artifact calls without a caller deadline remain bounded", async () => {
	const api = await slowApi();
	const timeout = shortControlDeadline();
	const stream = await new BoatRuntime({ api }).download(
		"bx_fixture",
		"result.pack",
	);
	await expect(new Response(stream).text()).resolves.toBe("firstlast");
	expect(timeout).toHaveBeenCalledWith(SANDBOX_MAX_EXEC_MS);
	expect(timeout).not.toHaveBeenCalledWith(30_000);
});

test("ordinary control calls still time out while consuming their body", async () => {
	const api = await slowApi();
	const timeout = shortControlDeadline();
	await expect(api.get({ sandboxId: "bx_fixture" })).rejects.toMatchObject({
		name: "TimeoutError",
	});
	expect(timeout).toHaveBeenCalledWith(30_000);
});
