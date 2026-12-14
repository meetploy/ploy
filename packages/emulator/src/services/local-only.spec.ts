import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import { localOnly } from "./local-only.js";

function app(allowRemote?: boolean) {
	const hono = new Hono();
	hono.use("*", localOnly({ allowRemote }));
	hono.post("/db", (c) => c.text("ok"));
	return hono;
}

function call(
	remoteAddress: string,
	headers: Record<string, string> = {},
	allowRemote?: boolean,
) {
	return app(allowRemote).request(
		"http://localhost:4003/db",
		{ method: "POST", headers: { host: "localhost:4003", ...headers } },
		{
			incoming: {
				socket: { remoteAddress, remotePort: 50000, remoteFamily: "IPv4" },
			},
		},
	);
}

describe("localOnly", () => {
	it.each(["127.0.0.1", "::1", "::ffff:127.0.0.1"])(
		"accepts loopback peer %s",
		async (address) => {
			expect((await call(address)).status).toBe(200);
		},
	);

	it("accepts workers addressing the mock service by name", async () => {
		expect((await call("127.0.0.1", { host: "mock" })).status).toBe(200);
	});

	it("accepts the local dashboard origin", async () => {
		const response = await call("127.0.0.1", {
			origin: "http://localhost:4003",
		});
		expect(response.status).toBe(200);
	});

	it("rejects peers on the network", async () => {
		expect((await call("192.168.1.20")).status).toBe(403);
	});

	it("rejects DNS rebinding hosts", async () => {
		const response = await call("127.0.0.1", {
			host: "rebind.attacker.example",
		});
		expect(response.status).toBe(403);
	});

	it("rejects cross-site browser requests", async () => {
		const response = await call("127.0.0.1", {
			origin: "https://attacker.example",
		});
		expect(response.status).toBe(403);
	});

	it("accepts any peer when the developer chose a non-local host", async () => {
		expect((await call("192.168.1.20", {}, true)).status).toBe(200);
	});
});
