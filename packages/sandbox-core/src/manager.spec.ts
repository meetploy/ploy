import { execFileSync } from "node:child_process";

import { describe, expect, test, vi, beforeEach } from "vitest";

import { isPlatformSandboxId } from "@meetploy/shared";

import { PRIVATE_EXECUTION_SANDBOX_PREFIX } from "./execution-ledger.js";
import { gitAuthEnv, SandboxManager, type SandboxRecord } from "./manager.js";
import { SANDBOX_OUTPUT_LIMIT } from "./output.js";

import type { SandboxManagerOptions } from "./manager.js";
import type {
	RuntimeExecResult,
	RuntimeExecStream,
	SandboxRuntime,
} from "./runtime.js";

const scope = {
	organizationId: "org",
	projectId: "proj",
	bindingName: "SANDBOX",
	externalId: "logs",
};

/** A follow command that emits `output` once and then ends. */
function endedStream(output: string): RuntimeExecStream {
	let onStdout: ((chunk: Buffer) => void) | undefined;
	return {
		onStdout: (cb) => {
			onStdout = cb;
		},
		onStderr: () => undefined,
		onError: () => undefined,
		onClose: (cb) => {
			queueMicrotask(() => {
				if (output) {
					onStdout?.(Buffer.from(output));
				}
				cb();
			});
		},
		kill: () => undefined,
	};
}

/**
 * Runtime whose log follows end after one chunk each; `checks` scripts the
 * exit codes of the "is the process still running" check after each follow.
 */
function fakeRuntime(chunks: string[], checks: number[]) {
	const follows: string[] = [];
	const runtime: SandboxRuntime = {
		name: "fake",
		workdir: "/",
		procDir: "/proc-dir",
		secretEnvFile: "/secret.env",
		isAvailable: () => Promise.resolve(true),
		launch: () => Promise.resolve("handle"),
		state: () => Promise.resolve("running"),
		startedAt: () => Promise.resolve(null),
		exec: (): Promise<RuntimeExecResult> =>
			Promise.resolve({
				stdout: "",
				stderr: "",
				exitCode: checks.shift() ?? 0,
			}),
		execStream: (_handle, command) => {
			follows.push(command);
			return endedStream(chunks.shift() ?? "");
		},
		execDetached: () => Promise.resolve(),
		writeFile: () => Promise.resolve(),
		stop: () => Promise.resolve(),
		destroy: () => Promise.resolve(),
	};
	return { runtime, follows };
}

function managerWith(
	runtime: SandboxRuntime,
	record: SandboxRecord | null = null,
	logExec = false,
	resolveLaunch?: SandboxManagerOptions["resolveLaunch"],
	recordPlatformOperation?: SandboxManagerOptions["recordPlatformOperation"],
): SandboxManager {
	return new SandboxManager({
		runtime,
		recordPlatformOperation,
		logExec,
		resolveLaunch,
		prepareLaunch: () =>
			Promise.resolve({
				env: {},
				...(recordPlatformOperation
					? { privateEnv: { PLATFORM_TEST: "1" } }
					: {}),
			}),
		store: {
			find: () => Promise.resolve(record),
			create: (_scope, init) => {
				record = {
					id: "rec",
					externalId: scope.externalId,
					containerId: null,
					status: "provisioning",
					volumeName: init.volumeName,
					image: init.image,
					lastActiveAt: new Date(),
				};
				return Promise.resolve(record);
			},
			update: (_id, patch) => {
				record = { ...(record as SandboxRecord), ...patch };
				return Promise.resolve(record);
			},
			touch: () => {
				if (record) {
					record.lastActiveAt = new Date();
				}
				return Promise.resolve();
			},
		},
	});
}

describe("retention lifecycle serialization", () => {
	const cutoff = new Date("2026-01-01");
	const stoppedRecord = (): SandboxRecord => ({
		id: "rec",
		externalId: scope.externalId,
		containerId: "old-handle",
		status: "stopped",
		volumeName: "volume",
		image: "image",
		lastActiveAt: new Date("2025-01-01"),
	});

	test.each(["running", "provisioning", "destroyed"] as const)(
		"skips a stale candidate now in state %s",
		async (status) => {
			const { runtime } = fakeRuntime([], []);
			runtime.destroy = vi.fn();
			const manager = managerWith(runtime, { ...stoppedRecord(), status });
			await expect(manager.destroy(scope, cutoff)).resolves.toBe(false);
			expect(runtime.destroy).not.toHaveBeenCalled();
		},
	);

	test("skips a candidate touched since it was selected", async () => {
		const { runtime } = fakeRuntime([], []);
		runtime.destroy = vi.fn();
		const manager = managerWith(runtime, {
			...stoppedRecord(),
			lastActiveAt: cutoff,
		});
		await expect(manager.destroy(scope, cutoff)).resolves.toBe(false);
		expect(runtime.destroy).not.toHaveBeenCalled();
	});

	test("rechecks eligibility after an in-progress resume finishes", async () => {
		const { runtime } = fakeRuntime([], []);
		runtime.state = () => Promise.resolve("exited");
		let finishResume!: (handle: string) => void;
		runtime.launch = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					finishResume = resolve;
				}),
		);
		runtime.destroy = vi.fn();
		const manager = managerWith(runtime, stoppedRecord());
		const resume = manager.launch(scope);
		await vi.waitFor(() => expect(runtime.launch).toHaveBeenCalledOnce());
		const retention = manager.destroy(scope, cutoff);
		finishResume("resumed-handle");
		await resume;
		await expect(retention).resolves.toBe(false);
		expect(runtime.destroy).not.toHaveBeenCalled();
	});

	test("a launch waits for an already claimed deletion to finish", async () => {
		const { runtime } = fakeRuntime([], []);
		let finishDestroy!: () => void;
		runtime.destroy = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					finishDestroy = resolve;
				}),
		);
		runtime.launch = vi.fn(() => Promise.resolve("new-handle"));
		const manager = managerWith(runtime, stoppedRecord());
		const retention = manager.destroy(scope, cutoff);
		await vi.waitFor(() => expect(runtime.destroy).toHaveBeenCalledOnce());
		const resume = manager.launch(scope);
		expect(runtime.launch).not.toHaveBeenCalled();
		finishDestroy();
		await expect(retention).resolves.toBe(true);
		await resume;
		expect(runtime.launch).toHaveBeenCalledWith(
			expect.objectContaining({
				previousHandle: null,
			}),
		);
	});

	test("failed deletion releases the lifecycle lock for recovery", async () => {
		const { runtime } = fakeRuntime([], []);
		runtime.destroy = vi
			.fn()
			.mockRejectedValue(new Error("provider unavailable"));
		const manager = managerWith(runtime, stoppedRecord());
		await expect(manager.destroy(scope, cutoff)).rejects.toThrow(
			"provider unavailable",
		);
		await expect(manager.launch(scope)).resolves.toMatchObject({ id: "rec" });
	});
});

describe("provider state reconciliation", () => {
	const settledBefore = new Date("2026-01-01T00:00:00Z");
	const sleeping = (extra: Partial<SandboxRecord> = {}): SandboxRecord => ({
		id: "rec",
		externalId: scope.externalId,
		containerId: "bx_gone",
		status: "sleeping",
		volumeName: "volume",
		image: "image",
		lastActiveAt: new Date("2025-12-01T00:00:00Z"),
		...extra,
	});
	const attempt = (allocatedHandle: string | null, createdAt: number) => ({
		version: 1 as const,
		key: "attempt",
		requestHash: "hash",
		createdAt,
		provider: "fake",
		binding: { snapshotId: null, profile: null },
		policyKey: null,
		allocatedHandle,
	});

	test.each(["missing", "destroyed"] as const)(
		"marks a record destroyed when its provider machine is %s, without deleting anything",
		async (state) => {
			const { runtime } = fakeRuntime([], []);
			runtime.destroy = vi.fn();
			const manager = managerWith(
				runtime,
				sleeping({
					creationAttempt: attempt("bx_gone", Date.parse("2025-11-01")),
				}),
			);
			const update = vi.spyOn(
				(manager as unknown as { store: SandboxManagerOptions["store"] }).store,
				"update",
			);
			const inspect = vi.fn().mockResolvedValue(state);
			await expect(
				manager.retireMissing(scope, "bx_gone", settledBefore, inspect),
			).resolves.toBe(state);
			expect(inspect).toHaveBeenCalledWith("bx_gone");
			expect(runtime.destroy).not.toHaveBeenCalled();
			expect(update).toHaveBeenCalledExactlyOnceWith("rec", {
				status: "destroyed",
				containerId: null,
				creationAttempt: null,
				destroyedReason: `provider_${state}`,
			});
			expect(await manager.info(scope)).toMatchObject({ status: "destroyed" });
		},
	);

	test.each(["running", "stopped", "transitioning", "unknown"] as const)(
		"leaves a record alone when the provider reports %s",
		async (state) => {
			const manager = managerWith(fakeRuntime([], []).runtime, sleeping());
			await expect(
				manager.retireMissing(
					scope,
					"bx_gone",
					settledBefore,
					vi.fn().mockResolvedValue(state),
				),
			).resolves.toBeNull();
			expect(await manager.info(scope)).toMatchObject({ status: "sleeping" });
		},
	);

	test.each([
		["an unknown creation outcome", { creationAttempt: attempt(null, 0) }],
		[
			"a creation attempt inside the safe window",
			{ creationAttempt: attempt("bx_gone", settledBefore.getTime()) },
		],
		["recent activity", { lastActiveAt: settledBefore }],
		["a replaced provider handle", { containerId: "bx_newer" }],
		["an already destroyed record", { status: "destroyed" as const }],
		[
			"a protected lease",
			{
				protectedLease: {} as NonNullable<SandboxRecord["protectedLease"]>,
			},
		],
	])("never inspects or retires a record with %s", async (_label, extra) => {
		const manager = managerWith(fakeRuntime([], []).runtime, sleeping(extra));
		const inspect = vi.fn().mockResolvedValue("missing");
		await expect(
			manager.retireMissing(scope, "bx_gone", settledBefore, inspect),
		).resolves.toBeNull();
		expect(inspect).not.toHaveBeenCalled();
	});

	test("explicit destroy still refuses an unknown creation outcome", async () => {
		const { runtime } = fakeRuntime([], []);
		runtime.destroy = vi.fn();
		const manager = managerWith(
			runtime,
			sleeping({ creationAttempt: attempt(null, 0) }),
		);
		await expect(manager.destroy(scope)).rejects.toThrow(
			"Provider creation outcome is unknown",
		);
		expect(runtime.destroy).not.toHaveBeenCalled();
	});

	test("customer listings hide the same private execution prefix", () => {
		expect(isPlatformSandboxId(`${PRIVATE_EXECUTION_SANDBOX_PREFIX}x`)).toBe(
			true,
		);
		expect(isPlatformSandboxId("customer-box")).toBe(false);
	});
});

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
	let out = "";
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			return out;
		}
		out += Buffer.from(value).toString();
	}
}

describe("streamProcessLogs", () => {
	test("resumes from the bytes already sent while the process runs", async () => {
		const { runtime, follows } = fakeRuntime(["one\n", "two\n"], [42, 0]);
		const logs = await managerWith(runtime).streamProcessLogs(scope, "p1");

		expect(await readAll(logs)).toBe("one\ntwo\n");
		expect(follows).toHaveLength(2);
		expect(follows[0]).toContain("tail -c +1 ");
		expect(follows[1]).toContain("tail -c +5 ");
	});

	test("ends when the sandbox is gone instead of re-following", async () => {
		// Docker returns a non-zero exit (not the "still running" code) when the
		// container no longer exists.
		const { runtime, follows } = fakeRuntime(["partial\n"], [1, 1, 1]);
		const logs = await managerWith(runtime).streamProcessLogs(scope, "p1");

		expect(await readAll(logs)).toBe("partial\n");
		expect(follows).toHaveLength(1);
	});
});

describe("gitCheckout credentials", () => {
	test("passes a token as an extraheader through env, never the command", async () => {
		const execs: { command: string; env?: Record<string, string> }[] = [];
		const { runtime } = fakeRuntime([], []);
		runtime.exec = (_handle, command, options) => {
			execs.push({ command, env: options?.env });
			return Promise.resolve({ stdout: "", stderr: "", exitCode: 0 });
		};
		await managerWith(runtime).gitCheckout(
			scope,
			"https://github.com/acme/private.git",
			{ token: "ghs_secret", depth: 1 },
		);

		const { command, env } = execs[0];
		expect(command).not.toContain("ghs_secret");
		expect(command).toContain(
			"git clone --depth 1 -- 'https://github.com/acme/private.git'",
		);
		expect(env).toMatchObject({
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
			GIT_CONFIG_VALUE_0: `Authorization: basic ${btoa("x-access-token:ghs_secret")}`,
		});
	});

	test("refuses credentials embedded in the URL", async () => {
		const { runtime } = fakeRuntime([], []);
		await expect(
			managerWith(runtime).gitCheckout(
				scope,
				"https://user:pass@github.com/acme/private.git",
			),
		).rejects.toThrow("token");
	});

	test("refuses a token for a non-https URL", () => {
		expect(() => gitAuthEnv("git@github.com:acme/repo.git", "t")).toThrow(
			"https://",
		);
	});
});

describe("sessions and secret env", () => {
	test("an unknown session id is an error, not the default session", async () => {
		const { runtime } = fakeRuntime([], []);
		await expect(
			managerWith(runtime).exec(scope, "pwd", undefined, undefined, "gone"),
		).rejects.toThrow("Unknown sandbox session");
	});

	test.each([false, true])(
		"persists private env with selective shell overrides: %s",
		async (override) => {
			const writes: { path: string; content: string }[] = [];
			const commands: string[] = [];
			const { runtime } = fakeRuntime([], []);
			runtime.writeFile = (_handle, path, content) => {
				writes.push({ path, content });
				return Promise.resolve();
			};
			runtime.exec = (_handle, command) => {
				commands.push(command);
				return Promise.resolve({ stdout: "", stderr: "", exitCode: 0 });
			};
			let record: SandboxRecord | null = null;
			const manager = new SandboxManager({
				runtime,
				prepareLaunch: () =>
					Promise.resolve({
						env: {},
						privateEnv: { DATABASE_PASSWORD: "launch-secret" },
						privateEnvOverrides: override ? ["DATABASE_PASSWORD"] : undefined,
						secretEnv: { OPENAI_API_KEY: "tok'en" },
					}),
				store: {
					find: () => Promise.resolve(record),
					create: (_s, init) => {
						record = {
							id: "rec",
							externalId: scope.externalId,
							containerId: null,
							status: "provisioning",
							volumeName: init.volumeName,
							image: init.image,
							lastActiveAt: new Date(),
						};
						return Promise.resolve(record);
					},
					update: (_id, patch) => {
						record = { ...(record as SandboxRecord), ...patch };
						return Promise.resolve(record);
					},
					touch: () => Promise.resolve(),
				},
			});
			await manager.exec(scope, "agent run");

			expect(writes).toEqual([
				{
					path: "/secret.env.launch",
					content: `${override ? "" : '[ -n "${DATABASE_PASSWORD+x}" ] || '}export DATABASE_PASSWORD='launch-secret'\n`,
				},
				{
					path: "/secret.env",
					content: `[ -n "\${OPENAI_API_KEY+x}" ] || export OPENAI_API_KEY='tok'\\''en'\n`,
				},
			]);
			const persistedEnv = writes.map((write) => write.content).join("\n");
			expect(
				execFileSync(
					"/bin/sh",
					[
						"-c",
						`${persistedEnv}\nprintf '%s|%s' "$DATABASE_PASSWORD" "$OPENAI_API_KEY"`,
					],
					{
						env: {
							DATABASE_PASSWORD: "shell-default",
							OPENAI_API_KEY: "explicit-command-value",
						},
						encoding: "utf8",
					},
				),
			).toBe(
				`${override ? "launch-secret" : "shell-default"}|explicit-command-value`,
			);
			expect(commands[0]).toBe(
				"__ploy_set=''; for __ploy_file in '/secret.env.vars'/*; do [ -f \"$__ploy_file\" ] && . \"$__ploy_file\"; done; [ -f '/secret.env' ] && . '/secret.env'; [ -f '/secret.env.launch' ] && . '/secret.env.launch'; agent run",
			);
			await manager.writeSecretEnv("handle", { OPENAI_API_KEY: "refreshed" });
			expect(writes.at(-1)?.path).toBe("/secret.env");
			expect(
				writes.filter((write) => write.path === "/secret.env.launch"),
			).toHaveLength(1);
		},
	);
});

describe("truncated structured reads", () => {
	test.each([
		"readFile",
		"listFiles",
		"listProcesses",
		"getProcessLogs",
	] as const)(
		"rejects incomplete %s results instead of returning corrupted data",
		async (method) => {
			const { runtime } = fakeRuntime([], []);
			runtime.exec = () =>
				Promise.resolve({
					stdout: "partial",
					stderr: "",
					exitCode: 0,
					truncated: true,
				});
			const manager = managerWith(runtime);
			await expect(manager[method](scope, "path-or-process")).rejects.toThrow(
				"output limit",
			);
		},
	);
});

/** A stream whose close is fired by the test (or synchronously by kill()). */
function controllableStream(closeOnKill: boolean) {
	let close: (() => void) | undefined;
	let stdout: ((chunk: Buffer) => void) | undefined;
	const stream: RuntimeExecStream = {
		onStdout: (cb) => {
			stdout = cb;
		},
		onStderr: () => undefined,
		onError: () => undefined,
		onClose: (cb) => {
			close = cb;
		},
		kill: () => {
			if (closeOnKill) {
				close?.();
			}
		},
	};
	return {
		stream,
		close: () => close?.(),
		emit: (text: string) => stdout?.(Buffer.from(text)),
	};
}

describe("stream cancellation", () => {
	test.each(["exec", "logs"] as const)(
		"stops %s streaming when an unread client exceeds the byte budget",
		async (kind) => {
			const { runtime } = fakeRuntime([], []);
			const child = controllableStream(true);
			const kill = vi.spyOn(child.stream, "kill");
			runtime.execStream = () => child.stream;
			const manager = managerWith(runtime);
			const stream =
				kind === "exec"
					? await manager.execStream(scope, "noisy-command")
					: await manager.streamProcessLogs(scope, "p1");
			child.emit("x".repeat(SANDBOX_OUTPUT_LIMIT));
			expect(kill).not.toHaveBeenCalled();
			child.emit("overflow");
			expect(kill).toHaveBeenCalledOnce();
			expect(manager.isBusy("rec")).toBe(false);
			await expect(stream.getReader().read()).rejects.toThrow("buffer limit");
			expect(() => child.emit("late output")).not.toThrow();
		},
	);

	test("streams more than the buffer limit when the client keeps reading", async () => {
		const { runtime } = fakeRuntime([], []);
		const child = controllableStream(true);
		const kill = vi.spyOn(child.stream, "kill");
		runtime.execStream = () => child.stream;
		const stream = await managerWith(runtime).execStream(scope, "output");
		const reader = stream.getReader();
		for (let i = 0; i < 3; i++) {
			child.emit("x".repeat(SANDBOX_OUTPUT_LIMIT));
			expect((await reader.read()).value).toHaveLength(SANDBOX_OUTPUT_LIMIT);
		}
		expect(kill).not.toHaveBeenCalled();
		child.close();
		expect((await reader.read()).done).toBe(true);
	});

	test("bounds optional service logging even while the client keeps reading", async () => {
		const { runtime } = fakeRuntime([], []);
		const child = controllableStream(true);
		runtime.execStream = () => child.stream;
		const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		try {
			const stream = await managerWith(runtime, null, true).execStream(
				scope,
				"output",
			);
			const reader = stream.getReader();
			for (let i = 0; i < 3; i++) {
				child.emit("x".repeat(SANDBOX_OUTPUT_LIMIT));
				await reader.read();
			}
			child.close();
			const output = write.mock.calls.filter(
				([chunk]) => typeof chunk === "string" && chunk.startsWith("x"),
			);
			expect(output).toHaveLength(1);
			expect(output[0][0]).toHaveLength(SANDBOX_OUTPUT_LIMIT);
		} finally {
			write.mockRestore();
		}
	});

	test("a command that closes after the client disconnected doesn't throw", async () => {
		const { runtime } = fakeRuntime([], []);
		const child = controllableStream(false);
		runtime.execStream = () => child.stream;
		const stream = await managerWith(runtime).execStream(scope, "sleep 5");

		await stream.cancel();
		expect(() => {
			child.emit("late output");
			child.close();
		}).not.toThrow();
	});

	test("cancelling log streaming doesn't run the liveness check", async () => {
		const { runtime } = fakeRuntime([], []);
		const child = controllableStream(true);
		runtime.execStream = () => child.stream;
		let execs = 0;
		runtime.exec = () => {
			execs++;
			return Promise.resolve({ stdout: "", stderr: "", exitCode: 0 });
		};
		const stream = await managerWith(runtime).streamProcessLogs(scope, "p1");
		const before = execs;

		await stream.cancel();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(execs).toBe(before);
	});
});

describe("build control operations", () => {
	test("peek never launches a missing runtime", async () => {
		const { runtime } = fakeRuntime([], []);
		runtime.launch = vi.fn();
		const manager = managerWith(runtime);
		expect(await manager.peekProcess(scope, "gone")).toBeNull();
		expect(runtime.launch).not.toHaveBeenCalled();
	});
	test("rejects invalid log ranges before any runtime call", async () => {
		const { runtime } = fakeRuntime([], []);
		runtime.exec = vi.fn();
		const manager = managerWith(runtime);
		await expect(manager.processLogChunk(scope, "p", -1, 20)).rejects.toThrow(
			"range",
		);
		await expect(manager.processLogChunk(scope, "p", 0, 65537)).rejects.toThrow(
			"range",
		);
		expect(runtime.exec).not.toHaveBeenCalled();
	});
	test("tracks download activity until cancellation", async () => {
		const { runtime } = fakeRuntime([], []);
		const canceled = vi.fn();
		const download = vi.fn(() =>
			Promise.resolve(new ReadableStream({ cancel: canceled })),
		);
		runtime.download = download;
		const manager = managerWith(runtime, {
			id: "rec",
			externalId: scope.externalId,
			containerId: "handle",
			status: "running",
			volumeName: "volume",
			image: "image",
			lastActiveAt: new Date(),
		});
		const stream = await manager.download(
			scope,
			"result.pack",
			undefined,
			1234,
		);
		expect(download).toHaveBeenCalledWith(
			"handle",
			expect.stringContaining("result.pack"),
			undefined,
			1234,
		);
		expect(manager.activeIds(["rec"])).toEqual(["rec"]);
		await stream.cancel();
		expect(canceled).toHaveBeenCalled();
		expect(manager.activeIds(["rec"])).toEqual([]);
	});
});

describe("build sandbox reuse", () => {
	const buildScope = { ...scope, externalId: "ploy-build:proj:branch" };
	const running = (patch: Partial<SandboxRecord> = {}): SandboxRecord => ({
		id: "rec",
		externalId: buildScope.externalId,
		containerId: "handle",
		status: "running",
		volumeName: "volume",
		image: "image",
		lastActiveAt: new Date("2026-01-01"),
		projectId: "proj",
		organizationId: "org",
		...patch,
	});

	function setup(
		record: SandboxRecord | null,
		options: {
			state?: "running" | "exited";
			env?: Record<string, string>;
			liveProcesses?: boolean;
		} = {},
	) {
		const { runtime } = fakeRuntime([], []);
		const commands: string[] = [];
		const written: string[] = [];
		const updates: Partial<SandboxRecord>[] = [];
		runtime.state = () => Promise.resolve(options.state ?? "running");
		runtime.exec = (_handle, command) => {
			commands.push(command);
			return Promise.resolve({
				stdout: options.liveProcesses ? "yes" : "",
				stderr: "",
				exitCode: 0,
			});
		};
		runtime.writeFile = (_handle, path) => {
			written.push(path);
			return Promise.resolve();
		};
		runtime.stop = vi.fn(() => Promise.resolve());
		runtime.launch = vi.fn(() => Promise.resolve("handle"));
		let current = record;
		const manager = new SandboxManager({
			runtime,
			prepareLaunch: () =>
				Promise.resolve({
					env: options.env ?? {},
					privateEnv: { PATH: "/build/bin" },
					secretEnv: {},
				}),
			store: {
				find: () => Promise.resolve(current),
				create: () => Promise.reject(new Error("unexpected create")),
				update: (_id, patch) => {
					updates.push(patch);
					current = { ...(current as SandboxRecord), ...patch };
					return Promise.resolve(current);
				},
				touch: () => {
					if (current) {
						current = { ...current, lastActiveAt: new Date() };
					}
					return Promise.resolve();
				},
				listIdle: () => Promise.resolve(record ? [record] : []),
			},
		});
		return {
			manager,
			runtime,
			commands,
			written,
			updates,
			touch: () => {
				current = { ...(current as SandboxRecord), lastActiveAt: new Date() };
			},
		};
	}

	test.each(["exited", "missing"] as const)(
		"the idle sweeper reconciles a provider-%s sandbox without commands",
		async (state) => {
			const { manager, runtime, updates } = setup(running());
			runtime.state = vi.fn(() => Promise.resolve(state));
			runtime.exec = vi.fn(() =>
				Promise.reject(
					new Error("boat command failed: HTTP 409 machine_not_running"),
				),
			);
			expect(await manager.suspendIdle()).toBe(1);
			expect(updates).toEqual([{ status: "sleeping" }]);
			expect(runtime.exec).not.toHaveBeenCalled();
			expect(runtime.stop).not.toHaveBeenCalled();
			expect(await manager.suspendIdle()).toBe(0);
		},
	);

	test("the idle sweeper reconciles a provider stop during credential cleanup", async () => {
		const { manager, runtime, updates } = setup(running());
		runtime.state = vi
			.fn()
			.mockResolvedValueOnce("running")
			.mockResolvedValue("exited");
		runtime.exec = vi
			.fn()
			.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
			.mockRejectedValue(
				new Error("boat command failed: HTTP 409 machine_not_running"),
			);
		expect(await manager.suspendIdle()).toBe(1);
		expect(updates).toEqual([{ status: "sleeping" }]);
		expect(runtime.stop).not.toHaveBeenCalled();
	});

	test("the idle sweeper preserves a running sandbox when credential cleanup fails", async () => {
		const { manager, runtime, updates } = setup(running());
		runtime.exec = vi
			.fn()
			.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
			.mockRejectedValue(new Error("cleanup failed"));
		expect(await manager.suspendIdle()).toBe(0);
		expect(updates).toEqual([]);
		expect(runtime.stop).not.toHaveBeenCalled();
	});

	const launch = { keepAlive: false, sleepAfterS: 600 };

	test("kills leftovers, scrubs files and re-applies the launch env", async () => {
		const { manager, runtime, commands, written, updates } = setup(running());
		expect(await manager.reuseBuild(buildScope, launch)).toBe(true);
		expect(commands[0]).toContain('kill -KILL "-$pg"');
		expect(commands[1]).toMatch(
			/rm -f -- .*secret\.env.*job\.json.*result\.pack/,
		);
		expect(written).toEqual(["/secret.env.launch", "/secret.env"]);
		expect(updates).toEqual([{ keepAlive: false, sleepAfterS: 600 }]);
		expect(runtime.launch).not.toHaveBeenCalled();
		expect(runtime.stop).not.toHaveBeenCalled();
	});

	test.each([
		["has no record", null, {}],
		["is suspended", running({ status: "sleeping" }), {}],
		["was stopped by its provider", running(), { state: "exited" as const }],
		["bakes its env into the container", running(), { env: { A: "1" } }],
	])("declines when the sandbox %s", async (_name, record, options) => {
		const { manager, commands, written } = setup(record, options);
		expect(await manager.reuseBuild(buildScope, launch)).toBe(false);
		expect(commands).toEqual([]);
		expect(written).toEqual([]);
	});

	test("only build sandboxes can be reused or released", async () => {
		const { manager } = setup(running());
		await expect(manager.reuseBuild(scope, launch)).rejects.toThrow(
			"Only build sandboxes",
		);
		await expect(manager.releaseBuild(scope)).rejects.toThrow(
			"Only build sandboxes",
		);
	});

	test("release scrubs the build's files and restarts the idle clock", async () => {
		const record = running();
		const { manager, commands, runtime } = setup(record);
		await manager.releaseBuild(buildScope);
		expect(commands).toHaveLength(1);
		expect(commands[0]).toMatch(/rm -f -- .*result\.pack/);
		expect(runtime.stop).not.toHaveBeenCalled();
		const after = await manager.info(buildScope);
		expect(after?.status).toBe("running");
	});

	test("the idle sweeper scrubs a build sandbox before suspending it", async () => {
		const { manager, commands, runtime, updates } = setup(running());
		expect(await manager.suspendIdle()).toBe(1);
		expect(commands.at(-1)).toMatch(/rm -f -- .*secret\.env/);
		expect(runtime.stop).toHaveBeenCalledWith("handle");
		expect(updates).toEqual([{ status: "sleeping" }]);
	});

	test("the idle sweeper skips a sandbox reused since it was selected", async () => {
		const { manager, runtime, touch } = setup(running());
		touch();
		expect(await manager.suspendIdle()).toBe(0);
		expect(runtime.stop).not.toHaveBeenCalled();
	});

	test("the idle sweeper keeps a sandbox with a live process", async () => {
		const { manager, runtime } = setup(running(), { liveProcesses: true });
		expect(await manager.suspendIdle()).toBe(0);
		expect(runtime.stop).not.toHaveBeenCalled();
	});

	test.each([
		["a live build process", running(), { liveProcesses: true }, true],
		["an exited build", running(), {}, false],
		["a stopped sandbox", running(), { state: "exited" as const }, false],
		["no record", null, {}, false],
	])(
		"reports running processes for %s without launching",
		async (_name, record, options, expected) => {
			const { manager, runtime } = setup(record, options);
			expect(await manager.hasRunningProcesses(buildScope)).toBe(expected);
			expect(runtime.launch).not.toHaveBeenCalled();
		},
	);

	test("a relaunch applies the requested idle settings to an existing record", async () => {
		const { manager, updates } = setup(running({ status: "sleeping" }), {
			state: "exited",
		});
		await manager.launch(buildScope, launch);
		expect(updates[0]).toMatchObject({
			status: "provisioning",
			keepAlive: false,
			sleepAfterS: 600,
		});
	});
});

test.each(["state", "cleanup", "stop", "recheck"] as const)(
	"idle suspension still reports unexpected %s errors",
	async (failure) => {
		const error = new Error(`unexpected ${failure} failure`);
		const record: SandboxRecord = {
			id: "rec",
			externalId: "ploy-build:proj:branch",
			containerId: "handle",
			status: "running",
			volumeName: "volume",
			image: "image",
			lastActiveAt: new Date("2026-01-01"),
		};
		const { runtime } = fakeRuntime([], []);
		runtime.state = vi.fn().mockResolvedValue("running");
		if (failure === "state") {
			runtime.state = vi.fn().mockRejectedValue(error);
		}
		if (failure === "cleanup" || failure === "recheck") {
			runtime.exec = vi
				.fn()
				.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
				.mockRejectedValue(error);
		}
		if (failure === "recheck") {
			runtime.state = vi
				.fn()
				.mockResolvedValueOnce("running")
				.mockRejectedValue(error);
		}
		if (failure === "stop") {
			runtime.stop = vi.fn().mockRejectedValue(error);
		}
		const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const update = vi.fn(() => Promise.resolve(record));
		const manager = new SandboxManager({
			runtime,
			logger,
			prepareLaunch: () => Promise.resolve({ env: {} }),
			store: {
				find: () => Promise.resolve(record),
				create: () => Promise.reject(new Error("unexpected create")),
				update,
				touch: () => Promise.resolve(),
				listIdle: () => Promise.resolve([record]),
			},
		});
		expect(await manager.suspendIdle()).toBe(0);
		expect(update).not.toHaveBeenCalled();
		expect(logger.error).toHaveBeenCalledWith(
			"Failed to suspend idle sandbox",
			{
				sandboxId: "rec",
				error: error.message,
			},
		);
	},
);
function launchPolicyBoundaryTests() {
	test("operator policy runs before reusing a live container", async () => {
		const { runtime } = fakeRuntime([], []);
		const record: SandboxRecord = {
			id: "rec",
			externalId: scope.externalId,
			containerId: "running",
			status: "running",
			volumeName: "volume",
			image: "legacy:latest",
			lastActiveAt: new Date(),
		};
		const policy = vi.fn(() => {
			throw new Error("Operator policy denied recipe");
		});
		const state = vi.spyOn(runtime, "state");
		const manager = managerWith(runtime, record, false, policy);
		await expect(manager.launch(scope)).rejects.toThrow(
			"Operator policy denied recipe",
		);
		await expect(manager.exec(scope, "do-not-run")).rejects.toThrow(
			"Operator policy denied recipe",
		);
		await expect(
			manager.startProcess(scope, "do-not-run", { processId: "task-launch" }),
		).rejects.toThrow("Operator policy denied recipe");
		expect(state).not.toHaveBeenCalled();
		expect(policy).toHaveBeenCalledWith(scope, undefined, record);
	});
	test("operator policy chooses the image before a record is created", async () => {
		const { runtime } = fakeRuntime([], []);
		const launch = vi.spyOn(runtime, "launch");
		const manager = managerWith(runtime, null, false, () => ({
			image: "approved@sha256:digest",
		}));
		await manager.launch(scope);
		expect(launch).toHaveBeenCalledWith(
			expect.objectContaining({ image: "approved@sha256:digest" }),
		);
	});
}

describe("central launch policy boundary", launchPolicyBoundaryTests);

describe("platform provisioning outcomes", () => {
	const recordOperation = vi.fn();
	beforeEach(() => recordOperation.mockReset());
	const sleepingRecord = (): SandboxRecord => ({
		id: "rec",
		externalId: scope.externalId,
		containerId: "handle",
		status: "sleeping",
		volumeName: "volume",
		image: "image",
		lastActiveAt: new Date(),
	});

	test("records create success once and excludes healthy reuse and user exit codes", async () => {
		const { runtime } = fakeRuntime([], [23]);
		const manager = managerWith(
			runtime,
			null,
			false,
			undefined,
			recordOperation,
		);
		await manager.ensureRunning(scope, undefined);
		await manager.ensureRunning(scope, undefined);
		await manager.exec(scope, "exit 23");
		expect(recordOperation.mock.calls).toEqual([["sandbox_create", "success"]]);
	});

	test("counts each failed provider retry and its successful recovery", async () => {
		const { runtime } = fakeRuntime([], []);
		runtime.launch = vi
			.fn()
			.mockRejectedValueOnce(new Error("provider unavailable"))
			.mockRejectedValueOnce(new Error("provider unavailable"))
			.mockResolvedValue("handle");
		const manager = managerWith(
			runtime,
			null,
			false,
			undefined,
			recordOperation,
		);
		await expect(manager.ensureRunning(scope, undefined)).rejects.toThrow();
		await expect(manager.ensureRunning(scope, undefined)).rejects.toThrow();
		await manager.ensureRunning(scope, undefined);
		expect(recordOperation.mock.calls).toEqual([
			["sandbox_create", "failure"],
			["sandbox_restore", "failure"],
			["sandbox_restore", "success"],
		]);
	});

	test.each(["launch", "writeFile"] as const)(
		"records restore %s failure and a later success",
		async (method) => {
			const { runtime } = fakeRuntime([], []);
			runtime.state = () => Promise.resolve("exited");
			if (method === "launch") {
				runtime.launch = vi
					.fn()
					.mockRejectedValueOnce(new Error("restore failed"))
					.mockResolvedValue("handle");
			} else {
				runtime.writeFile = vi
					.fn()
					.mockRejectedValueOnce(new Error("environment failed"))
					.mockResolvedValue(undefined);
			}
			const manager = managerWith(
				runtime,
				sleepingRecord(),
				false,
				undefined,
				recordOperation,
			);
			await expect(manager.ensureRunning(scope, undefined)).rejects.toThrow();
			await manager.ensureRunning(scope, undefined);
			expect(recordOperation.mock.calls).toEqual([
				["sandbox_restore", "failure"],
				["sandbox_restore", "success"],
			]);
		},
	);

	test("records launch preparation failure without changing the error", async () => {
		const { runtime } = fakeRuntime([], []);
		const error = new Error("launch policy unavailable");
		const manager = managerWith(
			runtime,
			null,
			false,
			() => {
				throw error;
			},
			recordOperation,
		);
		await expect(manager.ensureRunning(scope, undefined)).rejects.toBe(error);
		expect(recordOperation).toHaveBeenCalledWith("sandbox_create", "failure");
	});

	test("ignores a broken metrics callback", async () => {
		const { runtime } = fakeRuntime([], []);
		const manager = managerWith(runtime, null, false, undefined, () => {
			throw new Error("metrics");
		});
		await expect(
			manager.ensureRunning(scope, undefined),
		).resolves.toMatchObject({
			status: "running",
		});
	});
});
