import { createServer, type Server } from "node:http";

import { afterEach, expect, test } from "vitest";

import { trackInFlightRequests } from "./drain.js";

import type { AddressInfo } from "node:net";

let server: Server | undefined;

afterEach(async () => {
	server?.closeAllConnections();
	await new Promise((resolve) => server?.close(resolve));
	server = undefined;
});

async function listen(
	handler: Parameters<typeof createServer>[1],
): Promise<string> {
	server = createServer(handler);
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

test("waits for a streamed response to finish", async () => {
	let finish!: () => void;
	const url = await listen((_request, response) => {
		response.write("first chunk");
		finish = () => response.end("last chunk");
	});
	const inFlight = trackInFlightRequests(server!);
	const response = await fetch(`${url}/v1/sandboxes/x/files/download`, {
		method: "POST",
	});
	expect(inFlight.count).toBe(1);

	let drained: boolean | undefined;
	const idle = inFlight.idle(5000).then((value) => (drained = value));
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(drained).toBeUndefined();

	finish();
	expect(await response.text()).toBe("first chunklast chunk");
	await idle;
	expect(drained).toBe(true);
	expect(inFlight.count).toBe(0);
});

test("stops waiting when the drain budget runs out", async () => {
	const url = await listen((_request, response) => {
		response.write("never finishes");
	});
	const inFlight = trackInFlightRequests(server!);
	const response = await fetch(`${url}/v1/sandboxes/x/files/download`, {
		method: "POST",
	});
	expect(await inFlight.idle(50)).toBe(false);
	await response.body?.cancel();
});

test("counts a request whose client disconnected as finished", async () => {
	const url = await listen((_request, response) => {
		response.write("partial");
	});
	const inFlight = trackInFlightRequests(server!);
	const abort = new AbortController();
	const response = await fetch(`${url}/v1/sandboxes/x/files/download`, {
		method: "POST",
		signal: abort.signal,
	});
	expect(inFlight.count).toBe(1);
	abort.abort();
	await response.text().catch(() => undefined);
	expect(await inFlight.idle(5000)).toBe(true);
});

test("does not wait for open-ended log and exec streams", async () => {
	const url = await listen((_request, response) => {
		response.write("tail");
	});
	const inFlight = trackInFlightRequests(server!);
	const responses = await Promise.all(
		["exec-stream", "processes/logs-stream"].map((action) =>
			fetch(`${url}/v1/sandboxes/x/${action}`, { method: "POST" }),
		),
	);
	expect(inFlight.count).toBe(0);
	expect(await inFlight.idle(50)).toBe(true);
	await Promise.all(responses.map((response) => response.body?.cancel()));
});
