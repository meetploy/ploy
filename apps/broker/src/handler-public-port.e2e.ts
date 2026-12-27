// The public port of a handler that stops, with real handler processes and
// without the proxy in front of them. .github/test-handler-shutdown.mts covers
// the image behind Caddy.

import { once } from "node:events";
import { type ClientRequest, type IncomingMessage, request } from "node:http";
import { connect } from "node:net";

import { afterEach, beforeEach, expect, test } from "vitest";

import { wait } from "./broker-process.test-helpers.js";
import {
	type Handlers,
	startHandlers,
} from "./handler-process.test-helpers.js";

const IP = "127.0.0.2";
const HOST = "handler-public-port.example.test";
const NO_BROKER = "http://127.0.0.1:9";
const LONG_WORK_MS = 3_000;
/** Refused "within milliseconds", with room for a busy test machine. */
const REFUSED_WITHIN_MS = 500;

const WORKER = `
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export default {
	async fetch(request, env) {
		const { pathname, searchParams } = new URL(request.url);
		const id = searchParams.get("id");
		const ms = Number(searchParams.get("ms"));
		if (pathname === "/socket") {
			const [client, server] = Object.values(new WebSocketPair());
			server.accept();
			server.addEventListener("message", (event) => server.send(event.data));
			return new Response(null, { status: 101, webSocket: client });
		}
		if (pathname === "/stream") {
			const { readable, writable } = new TransformStream();
			const writer = writable.getWriter();
			const encoder = new TextEncoder();
			void (async () => {
				for (const part of ["one ", "two ", "three"]) {
					await writer.write(encoder.encode(part));
					await wait(ms / 3);
				}
				await writer.close();
			})();
			return new Response(readable);
		}
		const body = await request.text();
		await env.DB.prepare("start " + id).run();
		await wait(ms);
		return new Response("done " + body);
	},
};`;

let handlers: Handlers;

const starts = () =>
	handlers.effects.map(({ statement }) => statement.replace("start ", ""));

function send(
	port: number,
	path: string,
	{ body, headers }: { body?: string; headers?: Record<string, string> } = {},
): ClientRequest {
	const outgoing = request({
		host: IP,
		port,
		path,
		method: body === undefined ? "GET" : "POST",
		headers: { Host: HOST, ...headers },
		agent: false,
	});
	outgoing.end(body);
	return outgoing;
}

async function answer(outgoing: ClientRequest): Promise<string> {
	const [incoming] = (await once(outgoing, "response")) as [IncomingMessage];
	let body = "";
	for await (const chunk of incoming) {
		body += String(chunk);
	}
	return `${String(incoming.statusCode)} ${body}`;
}

const codeOf = (error: unknown) =>
	String((error as NodeJS.ErrnoException).code ?? error);

/** "accepted", or the code of the error. */
async function tryToConnect(port: number): Promise<string> {
	const socket = connect(port, IP);
	try {
		await once(socket, "connect");
		return "accepted";
	} catch (error) {
		return codeOf(error);
	} finally {
		socket.destroy();
	}
}

/** How long new connections were still accepted, at most two seconds. */
async function msUntilRefused(port: number): Promise<number> {
	const startedAt = performance.now();
	while (performance.now() - startedAt < 2_000) {
		if ((await tryToConnect(port)) === "ECONNREFUSED") {
			return performance.now() - startedAt;
		}
		await wait(1);
	}
	return Infinity;
}

/** A running handler, without the requests that asked whether it runs. */
async function startHandler() {
	const handler = await handlers.start("old", IP, NO_BROKER);
	handlers.effects.length = 0;
	return handler;
}

async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!check()) {
		if (Date.now() > deadline) {
			throw new Error("Timed out");
		}
		await wait(5);
	}
}

beforeEach(async () => {
	handlers = await startHandlers({
		worker: WORKER,
		resolved: {
			projectId: "project",
			deploymentId: "deployment",
			organizationId: "organization",
			projectKind: "dynamic",
			databaseBindings: [{ bindingName: "DB", databaseId: "database" }],
		},
	});
});

afterEach(() => {
	handlers.close();
});

// 127.0.0.2 exists on Linux only, and so does /proc.
const onLinux = test.skipIf(process.platform !== "linux");

onLinux(
	"a stopping, busy handler refuses new public connections at once",
	async () => {
		const handler = await startHandler();
		const long = answer(
			send(handler.publicPort, `/?id=long&ms=${String(LONG_WORK_MS)}`),
		);
		// If the test fails before it is awaited, that failure is the one to see.
		long.catch(() => undefined);
		await until(() => starts().includes("long"));

		handler.kill("SIGTERM");
		expect(await msUntilRefused(handler.publicPort)).toBeLessThan(
			REFUSED_WITHIN_MS,
		);
		for (let index = 0; index < 20; index++) {
			expect(await tryToConnect(handler.publicPort)).toBe("ECONNREFUSED");
		}
		await expect(
			answer(send(handler.publicPort, "/?id=late&ms=0", { body: "order" })),
		).rejects.toMatchObject({ code: "ECONNREFUSED" });
		expect(handler.isRunning()).toBe(true);

		expect(await long).toBe("200 done ");
		expect(await handler.exited).toEqual({ code: 0, signal: null });
		expect(starts()).toEqual(["long"]);
	},
);

onLinux(
	"an answer, a stream and a WebSocket that are open go on to their end",
	async () => {
		const handler = await startHandler();
		const ms = String(LONG_WORK_MS);
		const long = answer(
			send(handler.publicPort, `/?id=long&ms=${ms}`, { body: "order" }),
		);
		const stream = send(handler.publicPort, `/stream?ms=${ms}`);
		const streamed = answer(stream);
		await once(stream, "response");
		const upgrade = send(handler.publicPort, "/socket", {
			headers: {
				Connection: "Upgrade",
				Upgrade: "websocket",
				"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
				"Sec-WebSocket-Version": "13",
			},
		});
		const [, socket] = (await once(upgrade, "upgrade")) as [
			IncomingMessage,
			ClientRequest["socket"] & object,
		];
		await until(() => starts().includes("long"));

		handler.kill("SIGTERM");
		await msUntilRefused(handler.publicPort);

		expect(await long).toBe("200 done order");
		expect(await streamed).toBe("200 one two three");
		// A masked text frame with an empty mask, and its unmasked echo.
		socket.write(Buffer.from("\x81\x82\0\0\0\0hi", "latin1"));
		const [echo] = (await once(socket, "data")) as [Buffer];
		expect(echo.toString("latin1")).toBe("\x81\x02hi");
		expect(handler.isRunning()).toBe(true);
		socket.destroy();
		expect(await handler.exited).toEqual({ code: 0, signal: null });
	},
);

onLinux("a handler without work stops at once", async () => {
	const handler = await startHandler();
	const startedAt = performance.now();
	handler.kill("SIGTERM");
	expect(await handler.exited).toEqual({ code: 0, signal: null });
	expect(performance.now() - startedAt).toBeLessThan(1_000);
	expect(await msUntilRefused(handler.publicPort)).toBeLessThan(
		REFUSED_WITHIN_MS,
	);
});

onLinux(
	"a request during the start is answered as soon as the handler runs",
	async () => {
		const handler = await handlers.launch("new", IP, NO_BROKER);
		const outcomes: string[] = [];
		while (!outcomes.at(-1)?.startsWith("200")) {
			const id = String(outcomes.length);
			outcomes.push(
				await answer(send(handler.publicPort, `/?id=${id}&ms=0`)).catch(codeOf),
			);
			await until(() => handler.isRunning());
		}
		// Refused, or answered: never accepted and then dropped.
		expect(outcomes.slice(0, -1).every((o) => o === "ECONNREFUSED")).toBe(true);
		expect(outcomes.at(-1)).toBe("200 done ");
		handler.kill("SIGTERM");
		expect(await handler.exited).toEqual({ code: 0, signal: null });
	},
);

onLinux("a stop during the start leaves nothing behind", async () => {
	for (const delay of [0, 10, 25, 50, 75, 100, 150, 200, 300, 500]) {
		const handler = await handlers.launch(String(delay), IP, NO_BROKER);
		await wait(delay);
		handler.kill("SIGTERM");
		// Without a handler for the signal yet, it ends the process.
		expect([
			{ code: 0, signal: null },
			{ code: null, signal: "SIGTERM" },
		]).toContainEqual(await handler.exited);
		expect(await msUntilRefused(handler.publicPort)).toBeLessThan(
			REFUSED_WITHIN_MS,
		);
	}
});

onLinux(
	"under load, every request that was started is answered, once",
	async () => {
		const total = { answered: 0, refused: 0, reset: 0 };
		for (let stop = 0; stop < 8; stop++) {
			const handler = await startHandler();
			const answered: string[] = [];
			let stopping = false;
			let next = 0;
			const client = async () => {
				for (;;) {
					const id = String(next++);
					const body = `body-${id}`;
					const outcome = await answer(
						send(handler.publicPort, `/?id=${id}&ms=20`, { body }),
					).catch(codeOf);
					if (outcome === `200 done ${body}`) {
						answered.push(id);
						continue;
					}
					// Nothing but the stop may turn a request away.
					expect(stopping).toBe(true);
					expect(["ECONNREFUSED", "ECONNRESET"]).toContain(outcome);
					total[outcome === "ECONNRESET" ? "reset" : "refused"]++;
					if (outcome === "ECONNREFUSED") {
						return;
					}
				}
			};
			const clients = Array.from({ length: 16 }, client);
			await wait(300 + stop * 7);
			stopping = true;
			handler.kill("SIGTERM");
			await Promise.all(clients);
			expect(await handler.exited).toEqual({ code: 0, signal: null });
			expect(answered.length).toBeGreaterThan(0);
			expect(starts().sort()).toEqual(answered.sort());
			total.answered += answered.length;
		}
		console.info("8 stops under load:", total);
	},
);
