import { createServer, type Server } from "node:http";

import { afterEach, expect, test } from "vitest";

import { requestSandbox, SandboxControlError } from "./sandbox-control.js";

let server: Server | undefined;

afterEach(async () => {
	if (server) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server!.close(() => resolve()));
		server = undefined;
	}
});

async function sandboxService(status: number, body: unknown): Promise<string> {
	server = createServer((_request, response) => {
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify(body));
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Missing test server address");
	}
	return `http://127.0.0.1:${String(address.port)}`;
}

async function failure(base: string): Promise<SandboxControlError> {
	const previous = process.env.SANDBOX_URL;
	process.env.SANDBOX_URL = base;
	try {
		const error: unknown = await requestSandbox("fixture", "launch", {}).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(SandboxControlError);
		return error as SandboxControlError;
	} finally {
		if (previous === undefined) {
			delete process.env.SANDBOX_URL;
		} else {
			process.env.SANDBOX_URL = previous;
		}
	}
}

// Regression: production redacts sandbox failures to a request id, but builds
// only logged "Sandbox launch failed", which could not be matched to the
// sandbox service's log entry holding the cause.
test("keeps the sandbox service's request id on redacted failures", async () => {
	const base = await sandboxService(500, {
		error: "Sandbox launch failed",
		requestId: "a88114c8-d5c2-4e8c-a6fe-5840f99b7bfc",
	});
	const error = await failure(base);
	expect(error.status).toBe(500);
	expect(error.message).toBe(
		"Sandbox launch failed (request a88114c8-d5c2-4e8c-a6fe-5840f99b7bfc)",
	);
});

test("keeps the error code and message when there is no request id", async () => {
	const base = await sandboxService(503, {
		error: "Build capacity temporarily unavailable",
		code: "capacity",
	});
	const error = await failure(base);
	expect(error.code).toBe("capacity");
	expect(error.message).toBe("Build capacity temporarily unavailable");
});

test("ignores a malformed request id", async () => {
	const base = await sandboxService(500, {
		error: "Sandbox launch failed",
		requestId: "x\nforged log line",
	});
	expect((await failure(base)).message).toBe("Sandbox launch failed");
});
