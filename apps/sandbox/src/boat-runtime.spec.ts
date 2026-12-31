import { ResponseError } from "@boatdev/sdk";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	SANDBOX_OUTPUT_LIMIT,
	SandboxProviderError,
} from "@meetploy/sandbox-core";

import { BoatRuntime, isPrivateUrl } from "./boat-runtime.js";

import type { BoatApi } from "@boatdev/sdk";

// Unroutable base path: any request that slips past the guard fails loudly.
const runtime = new BoatRuntime({
	apiKey: "boat_test",
	basePath: "http://127.0.0.1:9/api/v1",
});

describe("BoatRuntime with a handle from another provider", () => {
	const dockerContainerId = "3f9c2a1b7e5d";

	test("reports it as missing so launch provisions a fresh sandbox", async () => {
		await expect(runtime.state(dockerContainerId)).resolves.toBe("missing");
	});

	test("stop and destroy are no-ops", async () => {
		await expect(runtime.stop(dockerContainerId)).resolves.toBeUndefined();
		await expect(
			runtime.destroy(dockerContainerId, "", "record"),
		).resolves.toBeUndefined();
	});
});

describe("BoatRuntime env handling", () => {
	test("caps captured command output without losing the exit result", async () => {
		const data = "x".repeat(SANDBOX_OUTPUT_LIMIT);
		const frames = [
			{ type: "stdout", data },
			{ type: "stdout", data: "excess" },
			{ type: "stderr", data },
			{ type: "stderr", data: "excess" },
			{ type: "exit", exitCode: 7, success: false },
		];
		const { api } = fakeApi({
			commandRaw: () =>
				Promise.resolve({
					raw: new Response(
						frames.map((frame) => JSON.stringify(frame)).join("\n"),
					),
				}),
		});
		let forwarded = 0;
		const result = await new BoatRuntime({ api }).exec("bx_output", "noisy", {
			onOutput: (chunk) => {
				forwarded += Buffer.byteLength(chunk);
			},
		});
		expect(result).toMatchObject({ exitCode: 7, truncated: true });
		expect(result.stdout).toHaveLength(SANDBOX_OUTPUT_LIMIT);
		expect(result.stderr).toHaveLength(SANDBOX_OUTPUT_LIMIT);
		expect(forwarded).toBe(2 * SANDBOX_OUTPUT_LIMIT);
	});

	test("rejects env names that would be interpolated into the shell", async () => {
		await expect(
			runtime.exec("bx_23456789", "true", { env: { "A;rm -rf /": "x" } }),
		).rejects.toThrow("Invalid environment variable name");
	});
});

describe("isPrivateUrl", () => {
	test("flags URLs only reachable inside the control plane's network", () => {
		for (const url of [
			"http://internal:80/ai",
			"http://localhost:4003/ai",
			"http://ploy-internal.default.svc.cluster.local/ai",
			"http://10.0.0.5/ai",
			"http://172.20.1.1/ai",
			"http://192.168.1.10/ai",
			"http://[::1]:4003/ai",
			"not a url",
		]) {
			expect(isPrivateUrl(url), url).toBe(true);
		}
	});

	test("accepts public URLs", () => {
		for (const url of [
			"https://api.meetploy.com/ai",
			"https://8.8.8.8/ai",
			"https://172.32.0.1/ai",
		]) {
			expect(isPrivateUrl(url), url).toBe(false);
		}
	});
});

/** Minimal fake of the Boat API surface the runtime uses. */
function fakeApi(overrides: Record<string, unknown> = {}) {
	const calls: { method: string; args: unknown }[] = [];
	const record =
		(method: string, result: unknown = {}) =>
		(args: unknown) => {
			calls.push({ method, args });
			if (method === "writeFile") {
				const request = (
					args as {
						fileWriteRequest: {
							path: string;
							content: string;
							encoding?: "utf8" | "base64";
						};
					}
				).fileWriteRequest;
				const encoding = request.encoding ?? "utf8";
				return Promise.resolve({
					ok: true,
					success: true,
					type: "file.written",
					path: request.path,
					encoding,
					size: Buffer.byteLength(request.content, encoding),
				});
			}
			return Promise.resolve(result);
		};
	const api = {
		command: record("command", {
			stdout: "out",
			stderr: "",
			success: true,
			exitCode: 0,
			timedOut: false,
		}),
		writeFile: record("writeFile"),
		get: record("get", { sandbox: { state: "ready" } }),
		create: record("create", { sandbox: { id: "bx_newnewne" } }),
		update: record("update"),
		deleteSandbox: record("deleteSandbox", { operation: { id: "op" } }),
		getDeletionOperation: record("getDeletionOperation", {
			operation: { status: "completed" },
		}),
		getNamedSnapshot: record("getNamedSnapshot", {
			snapshot: { status: "ready", snapshotId: "snap-current" },
		}),
		...overrides,
	};
	return { api: api as unknown as BoatApi, calls };
}

describe("BoatRuntime stop lifecycle", () => {
	test.each(["archived", "archiving"])(
		"handles auto-archive racing stop: %s",
		async (state) => {
			const failure = new ResponseError(
				Response.json({ code: "stop_failed" }, { status: 400 }),
			);
			const get = vi
				.fn()
				.mockResolvedValueOnce({ sandbox: { state: "ready" } })
				.mockResolvedValueOnce({ sandbox: { state } })
				.mockResolvedValue({ sandbox: { state: "archived" } });
			const stop = vi.fn().mockRejectedValue(failure);
			const { api } = fakeApi({ get, stop });
			await expect(
				new BoatRuntime({ api }).stop("bx_race"),
			).resolves.toBeUndefined();
			expect(stop).toHaveBeenCalledTimes(1);
			expect(get).toHaveBeenCalledTimes(state === "archiving" ? 3 : 2);
			expect(failure.response.bodyUsed).toBe(false);
		},
	);

	test.each([
		{ status: 400, code: "stop_failed", reads: 2 },
		{ status: 400, code: "other_failure", reads: 1 },
		{ status: 500, code: "stop_failed", reads: 1 },
	])(
		"preserves unconfirmed stop failures: $status $code",
		async ({ status, code, reads }) => {
			const failure = new ResponseError(Response.json({ code }, { status }));
			const get = vi.fn().mockResolvedValue({ sandbox: { state: "ready" } });
			const stop = vi.fn().mockRejectedValue(failure);
			const { api } = fakeApi({ get, stop });
			await expect(new BoatRuntime({ api }).stop("bx_failed")).rejects.toBe(
				failure,
			);
			expect(get).toHaveBeenCalledTimes(reads);
			expect(stop).toHaveBeenCalledTimes(1);
			expect(failure.response.bodyUsed).toBe(false);
		},
	);
	test("already archived sandboxes do not receive another stop", async () => {
		const stop = vi.fn();
		const { api } = fakeApi({
			get: async () => ({ sandbox: { state: "archived" } }),
			stop,
		});
		await expect(
			new BoatRuntime({ api }).stop("bx_archived"),
		).resolves.toBeUndefined();
		expect(stop).not.toHaveBeenCalled();
	});

	test("an existing archival must finish without another stop", async () => {
		const stop = vi.fn();
		const get = vi
			.fn()
			.mockResolvedValueOnce({ sandbox: { state: "archiving" } })
			.mockResolvedValue({ sandbox: { state: "archived" } });
		const { api } = fakeApi({ get, stop });
		await expect(
			new BoatRuntime({ api }).stop("bx_archiving"),
		).resolves.toBeUndefined();
		expect(get).toHaveBeenCalledTimes(2);
		expect(stop).not.toHaveBeenCalled();
	});

	test.each(["archiving", "archived"])(
		"accepts a new stop reaching %s",
		async (state) => {
			const stop = vi.fn().mockResolvedValue({});
			const get = vi
				.fn()
				.mockResolvedValueOnce({ sandbox: { state: "ready" } })
				.mockResolvedValue({ sandbox: { state } });
			const { api } = fakeApi({ get, stop });
			await expect(
				new BoatRuntime({ api }).stop("bx_ready"),
			).resolves.toBeUndefined();
			expect(stop).toHaveBeenCalledExactlyOnceWith({ sandboxId: "bx_ready" });
		},
	);

	test.each(["missing", "error", "cancelled", "unknown"])(
		"does not accept %s after stopping",
		async (state) => {
			const get = vi
				.fn()
				.mockResolvedValueOnce({ sandbox: { state: "running" } })
				.mockResolvedValue({ sandbox: { state } });
			const { api } = fakeApi({ get, stop: async () => ({}) });
			await expect(new BoatRuntime({ api }).stop("bx_failed")).rejects.toThrow(
				`state=${state}`,
			);
		},
	);

	test("does not swallow provider stop errors", async () => {
		const failure = new Error("provider stop rejected");
		const { api } = fakeApi({
			stop: async () => {
				throw failure;
			},
		});
		await expect(new BoatRuntime({ api }).stop("bx_failed")).rejects.toBe(
			failure,
		);
	});

	test.each([false, true])(
		"does not swallow state read failures afterStop=%s",
		async (afterStop) => {
			const failure = new Error("provider state unavailable");
			const get = vi.fn();
			if (afterStop) {
				get.mockResolvedValueOnce({ sandbox: { state: "ready" } });
			}
			get.mockRejectedValue(failure);
			const { api } = fakeApi({ get, stop: async () => ({}) });
			await expect(new BoatRuntime({ api }).stop("bx_failed")).rejects.toBe(
				failure,
			);
		},
	);

	test.each(["running", "archiving"])(
		"times out rather than accepting a stuck %s state",
		async (state) => {
			vi.useFakeTimers();
			try {
				const stop = vi.fn().mockResolvedValue({});
				const { api } = fakeApi({
					get: async () => ({ sandbox: { state } }),
					stop,
				});
				const stopping = new BoatRuntime({ api, readyTimeoutMs: 1000 }).stop(
					"bx_stuck",
				);
				const assertion = expect(stopping).rejects.toThrow("Timed out");
				await vi.advanceTimersByTimeAsync(11000);
				await assertion;
				expect(stop).toHaveBeenCalledTimes(state === "running" ? 1 : 0);
			} finally {
				vi.useRealTimers();
			}
		},
	);
});

describe("BoatRuntime keeps env out of command text", () => {
	test.each(["/tmp/private.env", "/tmp/quote's file"])(
		"stages contents outside the home directory without logging them: %s",
		async (path) => {
			const { api, calls } = fakeApi();
			const secret = "TOKEN=synthetic-secret\nquotes='\"$()'\n";
			await new BoatRuntime({ api }).writeFile("bx_23456789", path, secret);
			const write = calls.find((call) => call.method === "writeFile")?.args as {
				fileWriteRequest: { path: string; content: string };
			};
			expect(write.fileWriteRequest.content).toBe(secret);
			expect(write.fileWriteRequest.path).toMatch(
				/^\/home\/user\/\.ploy\/env\/[0-9a-f-]+\.file$/,
			);
			const commands = calls.filter((call) => call.method === "command");
			expect(JSON.stringify(commands)).not.toContain("synthetic-secret");
			expect(JSON.stringify(commands)).not.toContain(
				Buffer.from(secret).toString("base64"),
			);
			const command = (
				commands.at(-1)?.args as {
					commandRequest: { command: string };
				}
			).commandRequest.command;
			expect(command).toContain("trap ");
			expect(command).toContain("rm -f -- ");
			expect(command).toContain("cat -- ");
		},
	);

	test("writes per-command env to a private file the command sources", async () => {
		const { api, calls } = fakeApi();
		const boat = new BoatRuntime({ api });
		await boat.exec("bx_23456789", "echo $SECRET", {
			env: { SECRET: "hunter2" },
			cwd: "/tmp",
		});

		const write = calls.find((c) => c.method === "writeFile")?.args as {
			fileWriteRequest: { path: string; content: string };
		};
		expect(write.fileWriteRequest.path).toMatch(
			/^\/home\/user\/\.ploy\/env\/[0-9a-f-]+\.env$/,
		);
		expect(write.fileWriteRequest.content).toBe("SECRET='hunter2'\n");

		const commands = calls
			.filter((c) => c.method === "command")
			.map(
				(c) =>
					(c.args as { commandRequest: { command: string } }).commandRequest
						.command,
			);
		expect(commands[0]).toContain("chmod 700 .ploy .ploy/env");
		const run = commands.at(-1)!;
		expect(run).not.toContain("hunter2");
		expect(run).toBe(
			`set -a; . '${write.fileWriteRequest.path}'; set +a; rm -f '${write.fileWriteRequest.path}'; cd '/tmp' && echo $SECRET`,
		);
	});

	test("runs commands without env directly", async () => {
		const { api, calls } = fakeApi();
		await new BoatRuntime({ api }).exec("bx_23456789", "ls");
		expect(calls.map((c) => c.method)).toEqual(["command"]);
	});
});

describe("BoatRuntime file transport failures", () => {
	test.each([400, 502])(
		"normalizes artifact HTTP %s without staging arbitrary errors",
		async (status) => {
			const { api, calls } = fakeApi({
				artifactRaw: () =>
					Promise.reject(
						new ResponseError(
							Response.json(
								{ code: "artifact_failed", message: "Something else failed" },
								{ status },
							),
						),
					),
			});
			await expect(
				new BoatRuntime({ api }).download("bx_fixture", "result.pack"),
			).rejects.toThrow(
				`boat artifact failed: HTTP ${String(status)} artifact_failed`,
			);
			expect(calls.filter((call) => call.method === "command")).toHaveLength(0);
		},
	);

	test("stages only the explicit provider artifact size error", async () => {
		const error = new ResponseError(
			Response.json(
				{
					code: "artifact_failed",
					message: "Artifact is too large (67108864 bytes > 52428800).",
				},
				{ status: 400 },
			),
		);
		const command = vi.fn(
			async (request: { commandRequest: { command: string } }) => ({
				stdout: request.commandRequest.command.includes("stat -c")
					? "67108864"
					: "",
				stderr: "",
				success: true,
				exitCode: 0,
			}),
		);
		const { api } = fakeApi({
			artifactRaw: () => Promise.reject(error),
			command,
		});
		await expect(
			new BoatRuntime({ api }).download(
				"bx_fixture",
				"result.pack",
				undefined,
				10,
			),
		).rejects.toThrow("transfer size limit");
		expect(command).toHaveBeenCalledTimes(2);
		expect(command.mock.calls[0]?.[0].commandRequest.command).toContain(
			"stat -c",
		);
		expect(command.mock.calls[1]?.[0].commandRequest.command).toMatch(
			/^rm -rf/,
		);
	});

	function transportError(retryable = true, code = "sandbox_direct_failed") {
		return new ResponseError(
			Response.json(
				{ code, error: { details: { retryable } } },
				{ status: 502 },
			),
		);
	}

	test("retries an artifact download after a transient direct failure", async () => {
		const artifactRaw = vi
			.fn()
			.mockRejectedValueOnce(transportError())
			.mockResolvedValue({ raw: new Response("artifact") });
		const { api, calls } = fakeApi({ artifactRaw });
		const stream = await new BoatRuntime({ api }).download(
			"bx_fixture",
			"result.pack",
		);
		await expect(new Response(stream).text()).resolves.toBe("artifact");
		expect(artifactRaw).toHaveBeenCalledTimes(2);
		expect(calls.filter((call) => call.method === "command")).toHaveLength(0);
	});

	test.each([
		["non-retryable", () => transportError(false)],
		["other code", () => transportError(true, "artifact_failed")],
	])(
		"does not retry artifact downloads for %s 502s",
		async (_name, failure) => {
			const artifactRaw = vi.fn().mockRejectedValue(failure());
			const { api } = fakeApi({ artifactRaw });
			await expect(
				new BoatRuntime({ api }).download("bx_fixture", "result.pack"),
			).rejects.toThrow("boat artifact failed: HTTP 502");
			expect(artifactRaw).toHaveBeenCalledTimes(1);
		},
	);

	test("gives up after three transient artifact failures", async () => {
		const artifactRaw = vi.fn().mockRejectedValue(transportError());
		const { api } = fakeApi({ artifactRaw });
		await expect(
			new BoatRuntime({ api }).download("bx_fixture", "result.pack"),
		).rejects.toThrow("boat artifact failed: HTTP 502 sandbox_direct_failed");
		expect(artifactRaw).toHaveBeenCalledTimes(3);
	});

	test.each(["fixture/.tool-versions", "/tmp/staged.env"])(
		"retries identical file PUTs without replaying commands: %s",
		async (path) => {
			const writeFile = vi
				.fn()
				.mockRejectedValueOnce(transportError())
				.mockImplementation(fakeApi().api.writeFile);
			const { api, calls } = fakeApi({ writeFile });
			await new BoatRuntime({ api }).writeFile("bx_fixture", path, "");
			expect(writeFile).toHaveBeenCalledTimes(2);
			expect(writeFile.mock.calls[0]).toEqual(writeFile.mock.calls[1]);
			expect(calls.filter((call) => call.method === "command")).toHaveLength(
				path.startsWith("/tmp/") ? 2 : 0,
			);
		},
	);

	test("retries env staging before starting the command once", async () => {
		const writeFile = vi
			.fn()
			.mockRejectedValueOnce(transportError())
			.mockImplementation(fakeApi().api.writeFile);
		const { api, calls } = fakeApi({ writeFile });
		await new BoatRuntime({ api }).exec("bx_fixture", "customer-command", {
			env: { TOKEN: "synthetic-secret" },
		});
		expect(writeFile).toHaveBeenCalledTimes(2);
		expect(writeFile.mock.calls[0]).toEqual(writeFile.mock.calls[1]);
		const commands = calls.filter((call) => call.method === "command");
		expect(commands).toHaveLength(2);
		expect(JSON.stringify(commands)).not.toContain("synthetic-secret");
	});

	test("bounds retries and captures diagnostics before cleanup", async () => {
		const writeFile = vi.fn().mockImplementation(() => {
			throw transportError();
		});
		const { api, calls } = fakeApi({ writeFile });
		await expect(
			new BoatRuntime({ api }).exec("bx_fixture", "customer-command", {
				env: { TOKEN: "synthetic-secret" },
			}),
		).rejects.toThrow("boat writeFile failed: HTTP 502 sandbox_direct_failed");
		expect(writeFile).toHaveBeenCalledTimes(3);
		expect(calls.filter((call) => call.method === "command")).toHaveLength(1);
	});

	test.each([
		transportError(false),
		transportError(true, "unknown_error"),
		new ResponseError(new Response("not json", { status: 502 })),
		new DOMException("deadline expired", "TimeoutError"),
	])("does not replay unrecognized file errors: %s", async (error) => {
		const writeFile = vi.fn().mockRejectedValue(error);
		const { api } = fakeApi({ writeFile });
		await expect(
			new BoatRuntime({ api }).writeFile("bx_fixture", "fixture/job", "{}"),
		).rejects.toThrow("boat writeFile failed:");
		expect(writeFile).toHaveBeenCalledTimes(1);
	});

	test("does not replay commands on explicitly retryable provider errors", async () => {
		const command = vi.fn().mockRejectedValue(transportError());
		const { api } = fakeApi({ command });
		await expect(
			new BoatRuntime({ api }).exec("bx_fixture", "customer-command"),
		).rejects.toThrow("boat command failed: HTTP 502 sandbox_direct_failed");
		expect(command).toHaveBeenCalledTimes(1);
	});
});

describe("BoatRuntime launch", () => {
	const spec = {
		id: "rec1",
		projectId: "p",
		image: "",
		volumeName: "",
		env: { PLOY_SANDBOX_ID: "x" },
		reserveCreation: async () => "fixture-persisted-create-key",
		onAllocated: async () => undefined,
	};

	test("preserves an existing errored sandbox and its snapshots", async () => {
		const { api, calls } = fakeApi({
			get: () => Promise.resolve({ sandbox: { state: "error" } }),
		});
		await expect(
			new BoatRuntime({ api }).launch({
				...spec,
				previousHandle: "bx_existing",
			}),
		).rejects.toThrow("preserving its disk and snapshots");
		expect(calls.some((call) => call.method === "deleteSandbox")).toBe(false);
		expect(calls.some((call) => call.method === "create")).toBe(false);
	});

	test("rejects env Boat would refuse", async () => {
		const { api } = fakeApi();
		const boat = new BoatRuntime({ api });
		await expect(
			boat.launch({ ...spec, env: { BOAT_ID: "x" } }),
		).rejects.toThrow("reserved by Boat");
		await expect(
			boat.launch({
				...spec,
				env: Object.fromEntries(
					Array.from({ length: 101 }, (_, i) => [`V${String(i)}`, "1"]),
				),
			}),
		).rejects.toThrow("at most 100");
	});

	test("build launch overrides the customer template and TTL", async () => {
		const { api, calls } = fakeApi();
		const boat = new BoatRuntime({
			api,
			template: "customer",
			templateSnapshotId: "customer-pin",
			ttlSeconds: 86400,
		});
		await boat.launch({
			...spec,
			template: "ploy-build",
			templateSnapshotId: "snap-current",
			ttlSeconds: 4200,
		});
		expect(
			calls.find((c) => c.method === "getNamedSnapshot")?.args,
		).toMatchObject({ name: "ploy-build" });
		expect(calls.find((c) => c.method === "create")?.args).toMatchObject({
			createSandboxRequest: {
				from: "ploy-build",
				ttlSeconds: 4200,
				noEnv: true,
			},
		});
	});
	test("refuses to launch when the template changed", async () => {
		const { api, calls } = fakeApi();
		const boat = new BoatRuntime({
			api,
			template: "ploy-sandbox",
			templateSnapshotId: "snap-pinned",
		});
		await expect(boat.launch(spec)).rejects.toThrow("changed");
		expect(calls.some((c) => c.method === "create")).toBe(false);
	});

	test("creates from a matching template and names the sandbox", async () => {
		const { api, calls } = fakeApi();
		const boat = new BoatRuntime({
			api,
			template: "ploy-sandbox",
			templateSnapshotId: "snap-current",
		});
		await expect(boat.launch(spec)).resolves.toBe("bx_newnewne");
		const create = calls.find((c) => c.method === "create")?.args as {
			createSandboxRequest: { noEnv: boolean; from: string };
		};
		expect(create.createSandboxRequest).toMatchObject({
			noEnv: true,
			from: "ploy-sandbox",
		});
		expect(calls.find((c) => c.method === "update")?.args).toMatchObject({
			updateSandboxRequest: { name: "ploy-sbx-rec1" },
		});
	});

	test("preserves a persisted allocation that never became ready", async () => {
		const { api, calls } = fakeApi({
			get: () => Promise.resolve({ sandbox: { state: "error" } }),
		});
		const boat = new BoatRuntime({ api });
		await expect(boat.launch(spec)).rejects.toThrow("entered state error");
		expect(calls.some((c) => c.method === "deleteSandbox")).toBe(false);
	});
});

describe("BoatRuntime resume size", () => {
	const resumeWith = (resume: ReturnType<typeof vi.fn>) => {
		const { api } = fakeApi({
			get: vi
				.fn()
				.mockResolvedValueOnce({
					sandbox: { state: "archived", snapshotAvailable: true },
				})
				.mockResolvedValue({
					sandbox: { state: "running", snapshotAvailable: true },
				}),
			resume,
		});
		return new BoatRuntime({ api }).launch({
			env: {},
			previousHandle: "bx_cached",
			machineType: "large",
		} as never);
	};

	test("resumes onto the requested machine type", async () => {
		const resume = vi.fn().mockResolvedValue({});
		await expect(resumeWith(resume)).resolves.toBe("bx_cached");
		expect(resume).toHaveBeenCalledOnce();
		expect(resume.mock.calls[0][0]).toMatchObject({
			sandboxId: "bx_cached",
			resumeRequest: { type: "large", noEnv: true },
		});
	});

	test("keeps the current size when Boat refuses to shrink", async () => {
		const resume = vi
			.fn()
			.mockRejectedValueOnce(
				new ResponseError(
					Response.json({ code: "type_too_small" }, { status: 409 }),
				),
			)
			.mockResolvedValue({});
		await expect(resumeWith(resume)).resolves.toBe("bx_cached");
		expect(resume).toHaveBeenCalledTimes(2);
		expect(resume.mock.calls[1][0].resumeRequest.type).toBeUndefined();
	});
});

describe("BoatRuntime start timeouts", () => {
	const archived = {
		sandbox: { state: "archived", snapshotAvailable: true },
	};
	const launch = (
		overrides: Record<string, unknown>,
		readyTimeoutMs?: number,
	) => {
		const { api } = fakeApi(overrides);
		return new BoatRuntime({ api, readyTimeoutMs }).launch({
			env: {},
			previousHandle: "bx_cached",
		} as never);
	};

	test("reports a resume Boat did not answer in time", async () => {
		const unanswered = new Error("no response", {
			cause: new DOMException("aborted due to timeout", "TimeoutError"),
		});
		await expect(
			launch({
				get: () => Promise.resolve(archived),
				resume: () => Promise.reject(unanswered),
			}),
		).rejects.toMatchObject({
			code: "start_timeout",
			message: "boat resume failed: no answer within 120s",
		});
	});

	test("reports a resumed machine that never becomes ready", async () => {
		await expect(
			launch(
				{
					get: vi
						.fn()
						.mockResolvedValueOnce(archived)
						.mockResolvedValueOnce(archived)
						.mockResolvedValue({
							sandbox: { state: "provisioned", snapshotAvailable: true },
						}),
					resume: () => Promise.resolve({}),
				},
				-1,
			),
		).rejects.toMatchObject({
			code: "start_timeout",
			message:
				"Timed out waiting for Boat sandbox bx_cached (state provisioned)",
		});
	});

	test("does not report a rejected resume as a timeout", async () => {
		const error = await launch({
			get: () => Promise.resolve(archived),
			resume: () =>
				Promise.reject(
					new ResponseError(
						Response.json({ code: "unknown_error" }, { status: 500 }),
					),
				),
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SandboxProviderError);
		expect(error).not.toHaveProperty("code");
		expect(error).toHaveProperty(
			"message",
			"boat resume failed: HTTP 500 unknown_error",
		);
	});
});

describe("BoatRuntime start limits", () => {
	const rateLimited = () =>
		new ResponseError(Response.json({ code: "rate_limited" }, { status: 429 }));
	const starts = (minute: number, hour: number, day: number) => ({
		starts: {
			minute: { limit: 12, used: 12 - minute, remaining: minute },
			hour: { limit: 60, used: 60 - hour, remaining: hour },
			day: { limit: 200, used: 200 - day, remaining: day },
		},
	});
	const resume = (limits: unknown) => {
		const { api } = fakeApi({
			get: vi.fn().mockResolvedValue({
				sandbox: { state: "archived", snapshotAvailable: true },
			}),
			resume: vi.fn().mockRejectedValue(rateLimited()),
			limits: vi.fn().mockResolvedValue(limits),
		});
		return new BoatRuntime({ api }).launch({
			env: {},
			previousHandle: "bx_cached",
		} as never);
	};

	test("reports an exhausted daily window as start_limit", async () => {
		await expect(resume(starts(0, 40, 0))).rejects.toMatchObject({
			code: "start_limit",
			startLimit: { window: "day", limit: 200, used: 200 },
		});
	});

	test("reports an exhausted hourly window as start_limit", async () => {
		await expect(resume(starts(3, 0, 120))).rejects.toMatchObject({
			code: "start_limit",
			startLimit: { window: "hour", limit: 60, used: 60 },
		});
	});

	test("treats a full per-minute window as retryable capacity", async () => {
		await expect(resume(starts(0, 30, 120))).rejects.toMatchObject({
			code: "capacity",
		});
	});
});

describe("BoatRuntime resume after Boat expired the snapshots", () => {
	const spec = {
		id: "rec1",
		projectId: "p",
		image: "",
		volumeName: "",
		env: { PLOY_SANDBOX_ID: "x" },
		previousHandle: "bx_stopped",
		reserveCreation: async () => "fixture-persisted-create-key",
		onAllocated: async () => undefined,
	};
	const sandboxState = (state: string, snapshotAvailable?: boolean) => ({
		sandbox: { id: "bx_stopped", state, snapshotAvailable },
	});
	const conflict = () =>
		new ResponseError(Response.json({ code: "conflict" }, { status: 409 }));

	test("provisions a new sandbox when the archived one has no snapshot", async () => {
		const { api, calls } = fakeApi({
			get: ({ sandboxId }: { sandboxId: string }) =>
				Promise.resolve(
					sandboxId === "bx_stopped"
						? sandboxState("archived", false)
						: { sandbox: { state: "ready" } },
				),
			resume: vi.fn(),
		});
		await expect(new BoatRuntime({ api }).launch(spec)).resolves.toBe(
			"bx_newnewne",
		);
		expect(api.resume).not.toHaveBeenCalled();
		expect(calls.some((c) => c.method === "deleteSandbox")).toBe(false);
		expect(calls.find((c) => c.method === "update")?.args).toMatchObject({
			updateSandboxRequest: { name: "ploy-sbx-rec1" },
		});
	});

	test("provisions a new sandbox when the snapshot expires during resume", async () => {
		let expired = false;
		const { api } = fakeApi({
			get: ({ sandboxId }: { sandboxId: string }) =>
				Promise.resolve(
					sandboxId === "bx_stopped"
						? sandboxState("archived", !expired)
						: { sandbox: { state: "ready" } },
				),
			resume: vi.fn(() => {
				expired = true;
				return Promise.reject(conflict());
			}),
		});
		await expect(new BoatRuntime({ api }).launch(spec)).resolves.toBe(
			"bx_newnewne",
		);
		expect(api.resume).toHaveBeenCalledOnce();
	});

	test("provisions a new sandbox when Boat deleted it during resume", async () => {
		const { api } = fakeApi({
			get: vi
				.fn()
				.mockResolvedValueOnce(sandboxState("archived", true))
				.mockResolvedValueOnce(sandboxState("archived", true))
				.mockRejectedValueOnce(
					new ResponseError(new Response(null, { status: 404 })),
				)
				.mockResolvedValue({ sandbox: { state: "ready" } }),
			resume: vi.fn().mockRejectedValue(conflict()),
		});
		await expect(new BoatRuntime({ api }).launch(spec)).resolves.toBe(
			"bx_newnewne",
		);
	});

	test("still resumes when the snapshot is available", async () => {
		const { api, calls } = fakeApi({
			get: vi
				.fn()
				.mockResolvedValueOnce(sandboxState("archived", true))
				.mockResolvedValueOnce(sandboxState("archived", true))
				.mockResolvedValue(sandboxState("ready", true)),
			resume: vi.fn().mockResolvedValue({}),
		});
		await expect(new BoatRuntime({ api }).launch(spec)).resolves.toBe(
			"bx_stopped",
		);
		expect(calls.some((c) => c.method === "create")).toBe(false);
	});

	test("surfaces a failed resume when the snapshot is still there", async () => {
		const { api, calls } = fakeApi({
			get: () => Promise.resolve(sandboxState("archived", true)),
			resume: vi.fn().mockRejectedValue(conflict()),
		});
		await expect(new BoatRuntime({ api }).launch(spec)).rejects.toThrow(
			"boat resume failed: HTTP 409",
		);
		expect(calls.some((c) => c.method === "create")).toBe(false);
	});
});

describe("BoatRuntime start limits", () => {
	const rateLimited = () =>
		new ResponseError(Response.json({ code: "rate_limited" }, { status: 429 }));
	const starts = (minute: number, hour: number, day: number) => ({
		starts: {
			minute: { limit: 12, used: 12 - minute, remaining: minute },
			hour: { limit: 60, used: 60 - hour, remaining: hour },
			day: { limit: 200, used: 200 - day, remaining: day },
		},
	});
	const resume = (limits: unknown, ask = () => Promise.resolve(limits)) => {
		const { api } = fakeApi({
			get: vi.fn().mockResolvedValue({
				sandbox: { state: "archived", snapshotAvailable: true },
			}),
			resume: vi.fn().mockRejectedValue(rateLimited()),
			limits: vi.fn(ask),
		});
		return new BoatRuntime({ api }).launch({
			env: {},
			previousHandle: "bx_cached",
		} as never);
	};

	test("reports an exhausted daily window as start_limit", async () => {
		await expect(resume(starts(0, 40, 0))).rejects.toMatchObject({
			code: "start_limit",
			startLimit: { window: "day", limit: 200, used: 200 },
		});
	});

	test("reports an exhausted hourly window as start_limit", async () => {
		await expect(resume(starts(3, 0, 120))).rejects.toMatchObject({
			code: "start_limit",
			startLimit: { window: "hour", limit: 60, used: 60 },
		});
	});

	test("treats a full per-minute window as retryable capacity", async () => {
		await expect(resume(starts(0, 30, 120))).rejects.toMatchObject({
			code: "capacity",
		});
	});

	test.each([
		["every window has starts left", starts(12, 30, 120)],
		["there are no numbers", {}],
		["the windows are empty", { starts: { hour: {}, day: null } }],
		["the answer is empty", null],
	])("is retryable capacity when %s", async (_name, limits) => {
		const error = await resume(limits).catch((cause: unknown) => cause);
		expect(error).toHaveProperty("code", "capacity");
		expect(error).not.toHaveProperty("startLimit");
	});

	test("reads the limits of the wallet that starts are billed to", async () => {
		const { api } = fakeApi({
			create: vi.fn().mockRejectedValue(rateLimited()),
			limits: vi.fn((request?: { org?: string }) =>
				Promise.resolve(
					request?.org === "wallet" ? starts(3, 30, 120) : starts(3, 30, 0),
				),
			),
		});
		await expect(
			new BoatRuntime({ api, org: "wallet" }).launch({
				env: {},
				reserveCreation: () => Promise.resolve("claim"),
			} as never),
		).rejects.toMatchObject({ code: "capacity" });
	});

	test("is retryable capacity when Boat does not say", async () => {
		await expect(
			resume(null, () => Promise.reject(new TypeError("fetch failed"))),
		).rejects.toMatchObject({ code: "capacity" });
	});
});

describe("BoatRuntime destroy", () => {
	test("archives a sandbox this key may not delete instead of failing", async () => {
		const deleteSandbox = vi
			.fn()
			.mockRejectedValue(
				new ResponseError(
					Response.json({ code: "api_key_action_forbidden" }, { status: 403 }),
				),
			);
		const stop = vi.fn();
		const { api } = fakeApi({
			deleteSandbox,
			stop,
			get: async () => ({ sandbox: { state: "ready" } }),
		});
		const get = vi
			.fn()
			.mockResolvedValueOnce({ sandbox: { state: "ready" } })
			.mockResolvedValue({ sandbox: { state: "archived" } });
		(api as unknown as { get: typeof get }).get = get;
		const record = vi.fn(async () => {});
		await expect(
			new BoatRuntime({
				api,
				deletionRefusals: {
					record,
					resolve: async () => {},
					openSince: async () => undefined,
				},
			}).destroy("bx_otherkey", "", "record"),
		).resolves.toBe("refused");
		expect(record).toHaveBeenCalledExactlyOnceWith("bx_otherkey", "record");
		expect(stop).toHaveBeenCalledWith({ sandboxId: "bx_otherkey" });
	});

	describe("receipt of the erase", () => {
		beforeEach(() => vi.useFakeTimers());
		afterEach(() => vi.useRealTimers());
		const handle = "bx_23456789";
		const erase = (status: string, extra: object = {}) => ({
			operation: { id: "op", targetId: handle, status, ...extra },
		});
		async function destroy(
			read: () => Promise<unknown>,
			options?: { confirmErasure: boolean },
			deleteSandbox: () => Promise<unknown> = async () => erase("pending"),
		) {
			const { api } = fakeApi({
				deleteSandbox,
				getDeletionOperation: read,
			});
			const started = Date.now();
			let endedAfter: number | undefined;
			const outcome = new BoatRuntime({ api })
				.destroy(handle, "", "record", options)
				.finally(() => (endedAfter = Date.now() - started));
			await vi.advanceTimersByTimeAsync(70_000);
			return { outcome: await outcome, endedAfter };
		}
		const confirm = { confirmErasure: true };

		test("only Boat's completed erase of this machine is one", async () => {
			const completed = async () => erase("completed");
			expect((await destroy(completed, confirm)).outcome).toBe("erased");
			expect((await destroy(completed)).outcome).toBeUndefined();
			for (const other of [{ id: "other" }, { targetId: "bx_other" }]) {
				expect(
					(await destroy(async () => erase("completed", other), confirm))
						.outcome,
				).toBeUndefined();
			}
		});

		test.each(["pending", "processing", "blocked"])(
			"%s is none, and the wait stays below the API's 45 s",
			async (status) => {
				const { outcome, endedAfter } = await destroy(
					async () => erase(status),
					confirm,
				);
				expect(outcome).toBeUndefined();
				expect(endedAfter).toBe(25_000);
			},
		);

		/** Boat answers each read after `takesMs`, with the status at that moment. */
		const erasedAt = (completedMs: number, takesMs = 0) => {
			const started = Date.now();
			const readsAt: number[] = [];
			const read = async () => {
				readsAt.push(Date.now() - started);
				if (takesMs > 0) {
					await new Promise((resolve) => setTimeout(resolve, takesMs));
				}
				return erase(
					Date.now() - started >= completedMs ? "completed" : "pending",
				);
			};
			return { read, readsAt };
		};

		test("the last read is at second 24: a completion after it is none", async () => {
			const inTime = erasedAt(24_000);
			expect(await destroy(inTime.read, confirm)).toEqual({
				outcome: "erased",
				endedAfter: 24_000,
			});
			for (const completedMs of [24_001, 25_000, 26_000]) {
				const late = erasedAt(completedMs);
				expect(await destroy(late.read, confirm)).toEqual({
					outcome: undefined,
					endedAfter: 25_000,
				});
				expect(late.readsAt).toHaveLength(13);
				expect(late.readsAt.at(-1)).toBe(24_000);
			}
		});

		test.each([
			[24_999, "erased", 24_999],
			[25_000, undefined, 25_000],
			[25_001, undefined, 25_000],
			[60_000, undefined, 25_000],
		])(
			"a read that takes %i ms and says completed gives %s",
			async (takesMs, outcome, endedAfter) => {
				const { read, readsAt } = erasedAt(0, takesMs);
				expect(await destroy(read, confirm)).toEqual({ outcome, endedAfter });
				expect(readsAt).toEqual([0]);
			},
		);

		test("a read that never ends is aborted at the deadline", async () => {
			const signals: AbortSignal[] = [];
			const { api } = fakeApi({
				deleteSandbox: async () => erase("pending"),
				getDeletionOperation: async (
					_request: unknown,
					{ signal }: { signal: AbortSignal },
				) => {
					signals.push(signal);
					return await new Promise(() => {});
				},
			});
			const outcome = new BoatRuntime({ api }).destroy(
				handle,
				"",
				"record",
				confirm,
			);
			await vi.advanceTimersByTimeAsync(24_999);
			expect(signals.map(({ aborted }) => aborted)).toEqual([false]);
			await vi.advanceTimersByTimeAsync(1);
			expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
			expect(await outcome).toBeUndefined();
		});

		test("the time of the delete request counts too", async () => {
			const slowDelete = (ms: number) => async () => {
				await new Promise((resolve) => setTimeout(resolve, ms));
				return erase("pending");
			};
			const read = vi.fn(async () => erase("completed"));
			expect(await destroy(read, confirm, slowDelete(24_999))).toEqual({
				outcome: "erased",
				endedAfter: 24_999,
			});
			read.mockClear();
			expect(await destroy(read, confirm, slowDelete(25_000))).toEqual({
				outcome: undefined,
				endedAfter: 25_000,
			});
			expect(read).not.toHaveBeenCalled();
		});

		test("without a receipt the wait and its reads are as before", async () => {
			const { read, readsAt } = erasedAt(Infinity);
			expect(await destroy(read)).toEqual({
				outcome: undefined,
				endedAfter: 62_000,
			});
			expect(readsAt).toHaveLength(32);
		});

		test("an unreadable status is none, but is read again", async () => {
			const failing = () => Promise.reject(new Error("unreadable"));
			expect((await destroy(failing, confirm)).outcome).toBeUndefined();
			const read = vi
				.fn()
				.mockRejectedValueOnce(new Error("unreadable"))
				.mockResolvedValue(erase("completed"));
			expect((await destroy(read, confirm)).outcome).toBe("erased");
		});

		test("a machine that is already missing is none", async () => {
			const missing = () =>
				Promise.reject(
					new ResponseError(
						Response.json({ code: "not_found" }, { status: 404 }),
					),
				);
			expect(
				(await destroy(async () => erase("completed"), confirm, missing))
					.outcome,
			).toBeUndefined();
		});
	});

	test("still fails on other delete errors", async () => {
		const { api } = fakeApi({
			deleteSandbox: vi
				.fn()
				.mockRejectedValue(
					new ResponseError(
						Response.json({ code: "forbidden" }, { status: 403 }),
					),
				),
		});
		await expect(
			new BoatRuntime({ api }).destroy("bx_23456789", "", "record"),
		).rejects.toThrow("boat delete failed");
	});
});
