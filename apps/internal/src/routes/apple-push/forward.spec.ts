import {
	createServer,
	type Http2Server,
	type IncomingHttpHeaders,
	type ServerHttp2Session,
	type ServerHttp2Stream,
} from "node:http2";
import {
	connect,
	createServer as createTcpServer,
	type Server,
	type Socket,
} from "node:net";
import { connect as connectTls } from "node:tls";

import { afterEach, describe, expect, it, vi } from "vitest";

import { APPLE_PUSH_PATH_HEADER } from "@meetploy/shared";

import {
	type ApplePushForwarderOptions,
	createApplePushForwarder,
} from "./forward.js";

import type { AddressInfo } from "node:net";

const { log } = vi.hoisted(() => ({
	log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@meetploy/logger", () => ({ logger: log }));

const ORIGIN = "https://api.push.apple.com";
const DEVICE_PATH = `/3/device/${"ab".repeat(32)}`;
const TOKEN = "bearer secret-provider-token";

type Handler = (
	stream: ServerHttp2Stream,
	headers: IncomingHttpHeaders,
	body: string,
) => void;

let server: Http2Server | undefined;
let peers: ServerHttp2Session[] = [];
let silentServer: Server | undefined;
let silentPeers: Socket[] = [];

/** Accepts connections but never sends a byte: no TLS, no HTTP/2 settings. */
async function startSilentPeer(): Promise<number> {
	const started = createTcpServer((socket) => {
		socket.on("error", () => undefined);
		socket.resume();
		silentPeers.push(socket);
	});
	silentServer = started;
	await new Promise<void>((resolve) => {
		started.listen(0, "127.0.0.1", resolve);
	});
	return (started.address() as AddressInfo).port;
}

async function startApple(handler: Handler, options = {}): Promise<string> {
	const started = createServer(options);
	server = started;
	started.on("session", (session) => {
		peers.push(session);
	});
	started.on("stream", (stream, headers) => {
		stream.on("error", () => undefined);
		const chunks: Buffer[] = [];
		stream.on("data", (chunk: Buffer) => chunks.push(chunk));
		stream.on("end", () => {
			handler(stream, headers, Buffer.concat(chunks).toString());
		});
	});
	await new Promise<void>((resolve) => {
		started.listen(0, "127.0.0.1", resolve);
	});
	return `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
}

const ok: Handler = (stream) => {
	stream.respond({ ":status": 200 });
	stream.end();
};

function dial(target: string): Socket {
	return connect(Number(new URL(target).port), "127.0.0.1");
}

function forwarder(target: string, options: ApplePushForwarderOptions = {}) {
	const open = vi.fn((_origin: string) => dial(target));
	return {
		open,
		forward: createApplePushForwarder({ connect: open, ...options }),
	};
}

function push(headers: Record<string, string> = {}, body = '{"aps":{}}') {
	return new Request("http://internal/apple-push/production", {
		method: "POST",
		headers: {
			authorization: TOKEN,
			[APPLE_PUSH_PATH_HEADER]: DEVICE_PATH,
			...headers,
		},
		body,
	});
}

afterEach(async () => {
	for (const peer of peers) {
		peer.destroy();
	}
	peers = [];
	const running = server;
	server = undefined;
	if (running) {
		await new Promise((resolve) => running.close(resolve));
	}
	for (const peer of silentPeers) {
		peer.destroy();
	}
	silentPeers = [];
	const silent = silentServer;
	silentServer = undefined;
	if (silent) {
		await new Promise((resolve) => silent.close(resolve));
	}
	vi.clearAllMocks();
});

describe("Apple push forwarding", () => {
	it("sends the request on unchanged and returns Apple's answer", async () => {
		let received: { headers: IncomingHttpHeaders; body: string } | undefined;
		const target = await startApple((stream, headers, body) => {
			received = { headers, body };
			stream.respond({
				":status": 200,
				"apns-id": "id-1",
				"apns-unique-id": "unique-1",
			});
			stream.end();
		});
		const { forward, open } = forwarder(target);
		const headers = {
			"apns-topic": "test.app",
			"apns-push-type": "alert",
			"apns-priority": "10",
			"apns-collapse-id": "needs-me",
			"apns-expiration": "0",
			"content-type": "application/json",
		};
		const body = '{"aps":{"alert":"Grüße"}}';

		const response = await forward(
			ORIGIN,
			push({ ...headers, connection: "keep-alive, x-hop", "x-hop": "1" }, body),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("apns-id")).toBe("id-1");
		expect(response.headers.get("apns-unique-id")).toBe("unique-1");
		expect(await response.text()).toBe("");
		expect(open).toHaveBeenCalledWith(ORIGIN);
		expect(received?.body).toBe(body);
		expect(received?.headers).toMatchObject({
			...headers,
			":method": "POST",
			":path": DEVICE_PATH,
			authorization: TOKEN,
			"content-length": String(Buffer.byteLength(body)),
		});
		for (const name of [APPLE_PUSH_PATH_HEADER, "connection", "x-hop"]) {
			expect(received?.headers).not.toHaveProperty(name);
		}
	});

	it.each([400, 403, 410, 429, 500, 503])(
		"passes a %i answer through without logging it",
		async (status) => {
			const target = await startApple((stream) => {
				stream.respond({ ":status": status, "retry-after": "7" });
				stream.end('{"reason":"FromApple","timestamp":1798908221829}');
			});
			const response = await forwarder(target).forward(ORIGIN, push());

			expect(response.status).toBe(status);
			expect(response.headers.get("retry-after")).toBe("7");
			expect(await response.text()).toBe(
				'{"reason":"FromApple","timestamp":1798908221829}',
			);
			expect(log.warn).not.toHaveBeenCalled();
		},
	);

	it("reuses a connection for one provider token only", async () => {
		const target = await startApple(ok, {
			settings: { maxConcurrentStreams: 1 },
		});
		const { forward, open } = forwarder(target);

		const responses = await Promise.all([
			forward(ORIGIN, push()),
			forward(ORIGIN, push()),
			forward(ORIGIN, push()),
			forward(ORIGIN, push({ authorization: "bearer other-team" })),
		]);

		expect(responses.map((response) => response.status)).toEqual([
			200, 200, 200, 200,
		]);
		expect(open).toHaveBeenCalledTimes(2);
	});

	it("opens a new connection after Apple closes the old one", async () => {
		const target = await startApple(ok);
		const { forward, open } = forwarder(target);
		await forward(ORIGIN, push());
		const client = open.mock.results[0]?.value as Socket;
		const closed = new Promise((resolve) => client.once("close", resolve));
		peers[0]?.close();
		await closed;

		expect((await forward(ORIGIN, push())).status).toBe(200);
		expect(open).toHaveBeenCalledTimes(2);
	});

	it("refuses an oversized body without contacting Apple", async () => {
		const { forward, open } = forwarder("http://127.0.0.1:1");
		const response = await forward(ORIGIN, push({}, "x".repeat(64 * 1024 + 1)));

		expect(response.status).toBe(413);
		expect(await response.json()).toEqual({ error: "PloyPushBodyTooLarge" });
		expect(open).not.toHaveBeenCalled();
	});

	it("refuses a request without a path", async () => {
		const { forward, open } = forwarder("http://127.0.0.1:1");
		const response = await forward(ORIGIN, new Request("http://internal/"));

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "PloyPushBadPath" });
		expect(open).not.toHaveBeenCalled();
	});

	it("times out a body that never ends", async () => {
		const { forward, open } = forwarder("http://127.0.0.1:1", {
			timeoutMs: 50,
		});
		const request = new Request("http://internal/", {
			method: "POST",
			headers: { [APPLE_PUSH_PATH_HEADER]: DEVICE_PATH },
			body: new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("{"));
				},
			}),
			duplex: "half",
		} as RequestInit);

		expect((await forward(ORIGIN, request)).status).toBe(504);
		expect(open).not.toHaveBeenCalled();
	});

	it("limits connections and requests in flight, then recovers", async () => {
		const held: ServerHttp2Stream[] = [];
		const target = await startApple((stream) => held.push(stream));
		const { forward } = forwarder(target, { maxSessions: 1 });
		const first = forward(ORIGIN, push());
		await vi.waitFor(() => {
			expect(held).toHaveLength(1);
		});
		const other = () => push({ authorization: "bearer other-team" });
		expect((await forward(ORIGIN, other())).status).toBe(503);

		held[0]?.respond({ ":status": 200 });
		held[0]?.end();
		expect((await first).status).toBe(200);

		const second = forward(ORIGIN, other());
		await vi.waitFor(() => {
			expect(held).toHaveLength(2);
		});
		held[1]?.respond({ ":status": 200 });
		held[1]?.end();
		expect((await second).status).toBe(200);

		const full = forwarder(target, { maxInFlight: 0 });
		expect((await full.forward(ORIGIN, push())).status).toBe(503);
	});

	it.each<[string, (port: number) => Socket]>([
		[
			"a connection that never completes",
			(port) => connect({ host: "apple.test", port, lookup: () => undefined }),
		],
		[
			"a TLS handshake that never completes",
			(port) => connectTls({ host: "127.0.0.1", port }),
		],
		["a peer that never sends settings", (port) => connect(port, "127.0.0.1")],
	])("times out %s and frees its slot", async (_name, connectStuck) => {
		const port = await startSilentPeer();
		const target = await startApple(ok);
		const stuck = connectStuck(port);
		const open = vi
			.fn<(origin: string) => Socket>()
			.mockReturnValueOnce(stuck)
			.mockImplementation(() => dial(target));
		const forward = createApplePushForwarder({
			connect: open,
			timeoutMs: 200,
			maxSessions: 1,
			maxInFlight: 1,
		});

		const startedAt = performance.now();
		const response = await forward(ORIGIN, push());

		expect(response.status).toBe(504);
		expect(await response.json()).toEqual({ error: "PloyPushTimeout" });
		expect(performance.now() - startedAt).toBeLessThan(2_000);
		expect(stuck.destroyed).toBe(true);
		await vi.waitFor(() => {
			expect(silentPeers.every((peer) => peer.destroyed)).toBe(true);
		});
		expect((await forward(ORIGIN, push())).status).toBe(200);
		expect(open).toHaveBeenCalledTimes(2);
	});

	it("counts a closing connection until its last request ends", async () => {
		const held: ServerHttp2Stream[] = [];
		const target = await startApple((stream) => held.push(stream));
		const { forward, open } = forwarder(target, { maxSessions: 1 });
		const first = forward(ORIGIN, push());
		await vi.waitFor(() => {
			expect(held).toHaveLength(1);
		});
		peers[0]?.goaway();
		// The answer to this ping proves the client has handled the goaway.
		await new Promise<void>((resolve) => {
			peers[0]?.ping(() => {
				resolve();
			});
		});
		expect((await forward(ORIGIN, push())).status).toBe(503);

		held[0]?.respond({ ":status": 200 });
		held[0]?.end();
		expect((await first).status).toBe(200);
		expect((open.mock.results[0]?.value as Socket).destroyed).toBe(true);
	});

	it("logs only the host and status when Apple fails", async () => {
		const reset = await startApple((stream) => {
			stream.close(2);
		});
		const silent = forwarder(reset, { timeoutMs: 50 });
		expect((await silent.forward(ORIGIN, push())).status).toBe(502);
		expect(
			(await forwarder("http://127.0.0.1:1").forward(ORIGIN, push())).status,
		).toBe(502);

		server?.removeAllListeners("stream");
		server?.on("stream", (stream) => stream.on("error", () => undefined));
		const timedOut = await silent.forward(ORIGIN, push());
		expect(timedOut.status).toBe(504);
		expect(await timedOut.json()).toEqual({ error: "PloyPushTimeout" });

		expect(log.warn.mock.calls).toEqual(
			[502, 502, 504].map((status) => [
				"Apple push request failed",
				{ host: "api.push.apple.com", status },
			]),
		);
		expect(log.error).not.toHaveBeenCalled();
		expect(log.info).not.toHaveBeenCalled();
	});
});
