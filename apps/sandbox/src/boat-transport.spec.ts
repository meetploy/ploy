import { createServer, type Server } from "node:http";

import { afterEach, expect, test, vi } from "vitest";

import { SANDBOX_MAX_EXEC_MS } from "@meetploy/sandbox-core";

import {
	BoatRuntime,
	createBoatApi,
	describeBoatError,
	PROVISION_TIMEOUT_MS,
} from "./boat-runtime.js";

import type { AddressInfo } from "node:net";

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

async function delayedApi(delayMs: number) {
	server = createServer((_request, response) => {
		timers.push(
			setTimeout(() => {
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ ok: true, sandbox: { id: "bx_new" } }));
			}, delayMs),
		);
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

// Regression: Boat took longer than the 30s control deadline to create build
// sandboxes from the template while several builds started at once, so every
// launch failed with "Sandbox launch failed".
test("sandbox creation outlives the control deadline", async () => {
	const api = await delayedApi(150);
	const timeout = shortControlDeadline();
	await expect(
		api.create({ org: "org_fixture", createSandboxRequest: {} }),
	).resolves.toMatchObject({ sandbox: { id: "bx_new" } });
	expect(timeout).toHaveBeenCalledWith(PROVISION_TIMEOUT_MS);
	expect(timeout).not.toHaveBeenCalledWith(30_000);
});

test("sandbox resume outlives the control deadline", async () => {
	const api = await delayedApi(150);
	const timeout = shortControlDeadline();
	await expect(
		api.resume({ sandboxId: "bx_fixture", resumeRequest: {} }),
	).resolves.toBeDefined();
	expect(timeout).toHaveBeenCalledWith(PROVISION_TIMEOUT_MS);
	expect(timeout).not.toHaveBeenCalledWith(30_000);
});

test("sandbox creation stays bounded by the provisioning deadline", async () => {
	const api = await delayedApi(150);
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
		timeout(ms === PROVISION_TIMEOUT_MS ? 50 : ms),
	);
	await expect(
		api.create({ org: "org_fixture", createSandboxRequest: {} }),
	).rejects.toThrow();
});

// Regression (25 Dec 2026): resumes of two archived build sandboxes ran into
// the provisioning deadline, which callers could not tell from other failures.
test("a resume cut off by the provisioning deadline is a start timeout", async () => {
	server = createServer((request, response) => {
		const answer = () => {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					ok: true,
					sandbox: {
						id: "bx_fixture",
						state: "archived",
						snapshotAvailable: true,
					},
				}),
			);
		};
		timers.push(setTimeout(answer, request.method === "POST" ? 500 : 0));
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const api = createBoatApi({
		apiKey: "synthetic-test-key",
		basePath: `http://127.0.0.1:${String(port)}`,
	});
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
		timeout(ms === PROVISION_TIMEOUT_MS ? 50 : ms),
	);
	await expect(
		new BoatRuntime({ api }).launch({
			id: "record",
			projectId: "project",
			image: "",
			volumeName: "",
			env: {},
			previousHandle: "bx_fixture",
		}),
	).rejects.toMatchObject({
		code: "start_timeout",
		message: "boat resume failed: no answer within 120s",
	});
});

// Regression: a Boat call that never got a response was logged only as the
// SDK's opaque "The request failed and the interceptors did not return an
// alternative response", hiding that it had timed out.
test("describes why a Boat request got no response", async () => {
	const api = await delayedApi(150);
	shortControlDeadline();
	const error = await api.get({ sandboxId: "bx_fixture" }).catch((e) => e);
	await expect(describeBoatError(error)).resolves.toMatch(
		/did not return an alternative response: TimeoutError: /,
	);
});
