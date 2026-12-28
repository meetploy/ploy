import { describe, expect, it, vi } from "vitest";

import { DB_BUDGET_HEADER } from "@meetploy/shared";

import { DependencyFailures } from "./dependency-failures.js";

function call(attemptId: string) {
	return new Request("http://db/runtime/org/db-1", {
		method: "POST",
		headers: { "X-Ploy-Attempt-Id": attemptId },
		body: "{}",
	});
}

/** Never answers until the handler's own signal aborts it. */
function hang(request: Request): Promise<Response> {
	return new Promise((_resolve, reject) => {
		request.signal.addEventListener("abort", () => {
			reject(new DOMException("aborted", "AbortError"));
		});
	});
}

describe("DependencyFailures", () => {
	it("records a timeout the handler observed itself", async () => {
		const failures = new DependencyFailures();
		failures.open("attempt", "deployment");
		await expect(
			failures.fetch(call("attempt"), "deployment", "db", 5, hang),
		).rejects.toThrow("db service did not respond within 5 ms");
		expect(failures.failure("attempt")).toEqual({
			service: "db",
			code: "timeout",
		});
	});

	it("records a connection failure", async () => {
		const failures = new DependencyFailures();
		failures.open("attempt", "deployment");
		await expect(
			failures.fetch(call("attempt"), "deployment", "db", 1000, async () => {
				throw new Error("connect ECONNREFUSED");
			}),
		).rejects.toThrow("ECONNREFUSED");
		expect(failures.failure("attempt")?.code).toBe("connection_failed");
	});

	it("does not count a call the worker cancelled", async () => {
		const failures = new DependencyFailures();
		failures.open("attempt", "deployment");
		await expect(
			failures.fetch(call("attempt"), "deployment", "db", 1000, async () => {
				throw new DOMException("The operation was aborted", "AbortError");
			}),
		).rejects.toThrow();
		expect(failures.failure("attempt")).toBeUndefined();
	});

	it("does not count responses, even 5xx ones", async () => {
		const failures = new DependencyFailures();
		failures.open("attempt", "deployment");
		const response = await failures.fetch(
			call("attempt"),
			"deployment",
			"db",
			1000,
			async () => new Response("SQL error", { status: 500 }),
		);
		expect(response.status).toBe(500);
		expect(failures.failure("attempt")).toBeUndefined();
	});

	it("records a timeout the service reports in its answer", async () => {
		const failures = new DependencyFailures();
		failures.open("attempt", "deployment");
		await failures.fetch(
			call("attempt"),
			"deployment",
			"db",
			1000,
			async () =>
				new Response("{}", {
					status: 500,
					headers: { "X-Ploy-Error-Code": "timeout" },
				}),
		);
		expect(failures.failure("attempt")).toEqual({
			service: "db",
			code: "timeout",
		});
	});

	it("tells the service how long it waits, whatever the worker claims", async () => {
		const request = call("attempt");
		request.headers.set(DB_BUDGET_HEADER, "300000");
		const send = vi.fn(async (_request: Request) => new Response("{}"));
		await new DependencyFailures().fetch(
			request,
			"deployment",
			"db",
			1000,
			send,
		);
		expect(send.mock.calls[0][0].headers.get(DB_BUDGET_HEADER)).toBe("1000");
	});

	it("ignores closed, unknown and other deployments' attempts", async () => {
		const failures = new DependencyFailures();
		const refuse = async () => {
			throw new Error("connect ECONNREFUSED");
		};
		failures.open("attempt", "deployment");
		await expect(
			failures.fetch(call("attempt"), "other", "db", 1000, refuse),
		).rejects.toThrow();
		await expect(
			failures.fetch(call("unknown"), "deployment", "db", 1000, refuse),
		).rejects.toThrow();
		expect(failures.failure("attempt")).toBeUndefined();
		expect(failures.failure("unknown")).toBeUndefined();

		failures.close("attempt");
		await expect(
			failures.fetch(call("attempt"), "deployment", "db", 1000, refuse),
		).rejects.toThrow();
		expect(failures.failure("attempt")).toBeUndefined();
	});
});
