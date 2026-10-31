import { ResponseError } from "@boatdev/sdk";
import { describe, expect, test, vi } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";

import type { BoatApi } from "@boatdev/sdk";

function fixture(value: unknown) {
	const api = {
		get: vi.fn(async () => value),
		create: vi.fn(),
		resume: vi.fn(),
		stop: vi.fn(),
		deleteSandbox: vi.fn(),
		update: vi.fn(),
		command: vi.fn(),
		limits: vi.fn(),
		writeFile: vi.fn(),
	};
	const runtime = new BoatRuntime({ api: api as unknown as BoatApi });
	return { api, runtime };
}
function inspectionTests() {
	test.each(["running", "ready", "idle"])(
		"authoritative live state %s is running",
		async (state) => {
			const { api, runtime } = fixture({ sandbox: { state } });
			await expect(runtime.inspectState("bx_fixture")).resolves.toBe("running");
			expect(api.get).toHaveBeenCalledExactlyOnceWith({
				sandboxId: "bx_fixture",
			});
			for (const [name, method] of Object.entries(api)) {
				if (name !== "get") {
					expect(method).not.toHaveBeenCalled();
				}
			}
		},
	);
	test("only authoritative archived means fully stopped", async () => {
		const { api, runtime } = fixture({ sandbox: { state: "archived" } });
		const coarse = vi.spyOn(runtime, "state").mockResolvedValue("exited");
		await expect(runtime.inspectState("bx_fixture")).resolves.toBe("stopped");
		expect(api.get).toHaveBeenCalledOnce();
		expect(coarse).not.toHaveBeenCalled();
	});
	test.each(["init", "provisioning", "provisioned", "cloning", "archiving"])(
		"transitional state %s never becomes stopped",
		async (state) => {
			const { api, runtime } = fixture({ sandbox: { state } });
			await expect(runtime.inspectState("bx_fixture")).resolves.toBe(
				"transitioning",
			);
			expect(api.get).toHaveBeenCalledOnce();
			expect(api.resume).not.toHaveBeenCalled();
			expect(api.create).not.toHaveBeenCalled();
		},
	);
	test.each([
		"error",
		"exited",
		"EXITED",
		"stopped",
		"future-state",
		undefined,
	])("unconfirmed or coarse state %j is unknown", async (state) => {
		const { api, runtime } = fixture({ sandbox: { state } });
		await expect(runtime.inspectState("bx_fixture")).resolves.toBe("unknown");
		expect(api.get).toHaveBeenCalledOnce();
		expect(api.command).not.toHaveBeenCalled();
	});
	test.each([null, {}, { sandbox: null }])(
		"malformed provider response %j is unknown",
		async (value) => {
			await expect(
				fixture(value).runtime.inspectState("bx_fixture"),
			).resolves.toBe("unknown");
		},
	);
	test("SDK-documented terminal cancelled is destroyed, not stopped", async () => {
		await expect(
			fixture({ sandbox: { state: "cancelled" } }).runtime.inspectState(
				"bx_fixture",
			),
		).resolves.toBe("destroyed");
	});
	test("GET404 for a known Boat handle means missing with no follow-up calls", async () => {
		const { api, runtime } = fixture(undefined);
		api.get.mockRejectedValue(
			new ResponseError(new Response(null, { status: 404 })),
		);
		await expect(runtime.inspectState("bx_fixture")).resolves.toBe("missing");
		expect(api.get).toHaveBeenCalledOnce();
		expect(api.create).not.toHaveBeenCalled();
	});
	test.each([401, 403, 429, 500, 503])(
		"provider failure %s is unknown, never gone or stopped",
		async (status) => {
			const { api, runtime } = fixture(undefined);
			api.get.mockRejectedValue(
				new ResponseError(new Response(null, { status })),
			);
			await expect(runtime.inspectState("bx_fixture")).resolves.toBe("unknown");
			expect(api.get).toHaveBeenCalledOnce();
			expect(api.limits).not.toHaveBeenCalled();
		},
	);
	test("network uncertainty is unknown without logging or mutations", async () => {
		const { api, runtime } = fixture(undefined);
		api.get.mockRejectedValue(new TypeError("fetch failed"));
		await expect(runtime.inspectState("bx_fixture")).resolves.toBe("unknown");
		for (const [name, method] of Object.entries(api)) {
			if (name !== "get") {
				expect(method).not.toHaveBeenCalled();
			}
		}
	});
	test("foreign provider handles remain unknown without a network request", async () => {
		const { api, runtime } = fixture(undefined);
		await expect(runtime.inspectState("docker-fixture")).resolves.toBe(
			"unknown",
		);
		expect(api.get).not.toHaveBeenCalled();
	});
	test("a running-to-archived probe race rejects once without implicit resume, replay or file writes", async () => {
		const { api, runtime } = fixture({ sandbox: { state: "running" } });
		await expect(runtime.inspectState("bx_fixture")).resolves.toBe("running");
		api.command.mockRejectedValue(
			new ResponseError(
				Response.json(
					{ code: "sandbox_not_ready", retryable: false, state: "archived" },
					{ status: 409 },
				),
			),
		);
		await expect(
			runtime.exec("bx_fixture", "/usr/bin/python3 -I -B -c 'pass'", {
				timeoutMs: 5000,
			}),
		).rejects.toThrow();
		expect(api.command).toHaveBeenCalledOnce();
		expect(api.get).toHaveBeenCalledOnce();
		for (const [name, method] of Object.entries(api)) {
			if (name !== "get" && name !== "command") {
				expect(method).not.toHaveBeenCalled();
			}
		}
	});
}
describe("read-only precise Boat inspection", inspectionTests);
