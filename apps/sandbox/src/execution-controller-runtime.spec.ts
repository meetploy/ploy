import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	initialAdmissionSubjectSchema,
} from "@meetploy/sandbox-core";

import {
	EXECUTION_CONTROLLER_HELPER_SHA256,
	EXECUTION_CONTROLLER_HELPER_SOURCE,
} from "./execution-controller-install.js";
import {
	executionControllerInstallRequestHash,
	PrivateBoatExecutionControllerRuntime,
} from "./execution-controller-runtime.js";

function fixture() {
	const hash = "a".repeat(64);
	const source = initialAdmissionSubjectSchema.parse({
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		backendPrincipalId: "backend",
		allocationIssuerId: "source",
		allocationId: "allocation",
		tenantId: "tenant",
		taskOwnerId: "owner",
		repositoryAuthorizationId: "repository",
		taskId: "task",
		conversationId: "conversation",
		attemptId: "attempt",
		epoch: 1,
		bootId: "runner-boot",
		reservationIntentHash: hash,
		parentContentHash: hash,
		parentContentRevision: 1,
		executionExpiresAt: Date.now() + 30000,
		contentHash: hash,
		applicationRuntimeSha256: hash,
		reservationId: "reservation",
		originalAdmissionReceiptId: "first",
		originalDeadlineReceiptId: "deadline",
		originalFundingReceiptId: "funding",
	});
	const allocation = executionAllocationRecordSchema.parse({
		id: source.allocationId,
		issuerId: "source",
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		taskOwnerId: "owner",
		tenantId: "tenant",
		taskId: "task",
		logicalSandboxId: "logical",
		issuerRevisionAtAdmission: 1,
		issuerKeyRevisionAtAdmission: 1,
		parentContentHash: hash,
		parentContentRevision: 1,
		binding: {
			schemaVersion: 2,
			initial: source,
			logicalSandboxId: "logical",
			issuerRevisionAtAdmission: 1,
			issuerKeyRevisionAtAdmission: 1,
		},
		originalExecutionExpiresAt: source.executionExpiresAt,
		currentAttemptId: "attempt",
		casRevision: 1,
		status: "held",
	});
	const attempt = executionAttemptRecordSchema.parse({
		id: "attempt",
		allocationId: "allocation",
		organizationId: "organization",
		projectId: "project",
		sandboxId: "sandbox-row",
		physicalSandboxId: "_ploy:private-execution:v2:physical",
		epoch: 1,
		bootId: "runner-boot",
		assignedScopeHash: hash,
		requestHash: hash,
		idempotencyKey: "first",
		provider: "boat",
		providerHandle: "recorded-handle",
		active: true,
		casRevision: 3,
		status: "allocating",
		binding: {
			schemaVersion: 2,
			source,
			physicalSandboxId: "_ploy:private-execution:v2:physical",
			assignedScopeHash: hash,
			platformControllerSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
		},
		journal: {
			schemaVersion: 2,
			chunks: [],
			slots: {
				create: {
					requestHash: hash,
					idempotencyKey: "create",
					state: "committed",
					receiptId: "created",
					completedAt: Date.now(),
				},
			},
		},
	});
	attempt.journal.slots["controller-install"] = {
		requestHash: executionControllerInstallRequestHash(allocation, attempt),
		idempotencyKey: "install",
		state: "intent",
	};
	const files = new Map<string, string>();
	let patch: Record<string, unknown> = {};
	const runtime = {
		name: "boat" as const,
		inspectState: vi.fn(
			async (_handle: string): Promise<"running" | "unknown"> => "running",
		),
		writeFile: vi.fn(async (_handle: string, path: string, content: string) => {
			files.set(path, content);
		}),
		exec: vi.fn(
			async (
				_handle: string,
				command: string,
				_options?: { timeoutMs?: number },
			) => {
				if (command.startsWith("rm -f --")) {
					return { exitCode: 0, stdout: "", stderr: "" };
				}
				const input = [...files.entries()].find(([path]) =>
					path.endsWith(".controller.json"),
				);
				if (!input) {
					throw new Error("missing private input");
				}
				const request = JSON.parse(input[1]) as Record<string, unknown>;
				return {
					exitCode: 0,
					stderr: "",
					stdout: JSON.stringify({
						...request,
						challengeIssuedAt: undefined,
						state: "controller-ready",
						rootBootId: randomUUID(),
						controllerInstanceId: randomUUID(),
						pid: 123,
						processStart: "1234",
						observedAt: Date.now(),
						noAgent: true,
						runtimeCapabilities: {
							bootstrapPinned: false,
							executionControl: false,
							snapshot: false,
							restore: false,
							hostedRecovery: false,
						},
						...patch,
					}),
				};
			},
		),
	};
	return {
		allocation,
		attempt,
		files,
		runtime,
		adapter: new PrivateBoatExecutionControllerRuntime(runtime),
		patch: (value: Record<string, unknown>) => {
			patch = value;
		},
	};
}

describe("private Boat controller IO port (no provider calls)", () => {
	it("requires the recorded exact intent, preserves original expiry, and transports bytes only through files", async () => {
		const f = fixture();
		const result = await f.adapter.install(f.allocation, f.attempt);
		expect(result.absoluteDeadline).toBe(
			f.allocation.originalExecutionExpiresAt,
		);
		expect(result.physicalId).toBe(f.attempt.physicalSandboxId);
		expect(f.runtime.inspectState).toHaveBeenCalledWith("recorded-handle");
		expect([...f.files.values()]).toContain(EXECUTION_CONTROLLER_HELPER_SOURCE);
		const command = f.runtime.exec.mock.calls[0][1];
		expect(command).toContain("/usr/bin/sudo -n /usr/bin/env -i");
		expect(command).not.toContain('"organizationId":"organization"');
		expect(command).not.toContain("export ");
		expect(f.runtime.exec.mock.calls[0][2]?.timeoutMs).toBeLessThanOrEqual(
			20000,
		);
		expect(result.runtimeCapabilities.executionControl).toBe(false);
	});
	it.each([
		"no-intent",
		"changed-intent",
		"unknown-intent",
		"missing-handle",
		"stale-code",
		"wrong-owner",
		"expired",
	])("denies %s before ANY provider IO", async (mode) => {
		const f = fixture();
		if (mode === "no-intent") {
			delete f.attempt.journal.slots["controller-install"];
		}
		if (mode === "changed-intent") {
			f.attempt.journal.slots["controller-install"]!.requestHash = "b".repeat(
				64,
			);
		}
		if (mode === "unknown-intent") {
			f.attempt.journal.slots["controller-install"]!.state = "unknown";
		}
		if (mode === "missing-handle") {
			f.attempt.providerHandle = null;
		}
		if (mode === "stale-code") {
			f.attempt.binding.platformControllerSha256 = "b".repeat(64);
		}
		if (mode === "wrong-owner") {
			f.attempt.binding.source.taskOwnerId = "different-owner";
		}
		if (mode === "expired") {
			f.allocation.originalExecutionExpiresAt = 1;
			f.allocation.binding.initial.executionExpiresAt = 1;
			f.attempt.binding.source.executionExpiresAt = 1;
		}
		await expect(f.adapter.install(f.allocation, f.attempt)).rejects.toThrow();
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.runtime.writeFile).not.toHaveBeenCalled();
		expect(f.runtime.exec).not.toHaveBeenCalled();
	});
	it("does not wake a stopped/unknown target", async () => {
		const f = fixture();
		f.runtime.inspectState.mockResolvedValue("unknown");
		await expect(f.adapter.install(f.allocation, f.attempt)).rejects.toThrow();
		expect(f.runtime.writeFile).not.toHaveBeenCalled();
		expect(f.runtime.exec).not.toHaveBeenCalled();
	});
	it.each([
		"rootBootId",
		"scopeHash",
		"attemptId",
		"absoluteDeadline",
		"noAgent",
	])("rejects altered observed %s without retrying install", async (field) => {
		const f = fixture();
		f.patch({
			[field]:
				field === "absoluteDeadline"
					? Date.now() + 60000
					: field === "noAgent"
						? false
						: "other",
		});
		await expect(f.adapter.install(f.allocation, f.attempt)).rejects.toThrow();
		expect(
			f.runtime.exec.mock.calls.filter(
				([, command]) => !command.startsWith("rm -f --"),
			),
		).toHaveLength(1);
	});
});

function kernelFixture() {
	const f = fixture();
	const docker = (...args: string[]) =>
		execFileSync("docker", args, {
			encoding: "utf8",
			timeout: 20000,
			maxBuffer: 65536,
		}).trim();
	const container = docker(
		"run",
		"--pull=never",
		"--rm",
		"-d",
		"--network=none",
		"--pids-limit=64",
		"--label=ploy.test=execution-controller-runtime",
		"node:22-bookworm-slim",
		"sleep",
		"90",
	);
	try {
		docker(
			"exec",
			container,
			"node",
			"-e",
			"const fs=require('fs');fs.mkdirSync('/home/user/.ploy/env',{recursive:true,mode:0o700});for(const p of ['/home/user','/home/user/.ploy','/home/user/.ploy/env'])fs.chownSync(p,1000,1000)",
		);
		f.runtime.writeFile.mockImplementation(async (_handle, path, content) => {
			execFileSync(
				"docker",
				[
					"exec",
					"--user=1000:1000",
					"-i",
					container,
					"node",
					"-e",
					"require('fs').writeFileSync(process.argv[1],require('fs').readFileSync(0),{mode:0o600})",
					path,
				],
				{ input: content, timeout: 10000 },
			);
		});
		f.runtime.inspectState.mockImplementation(async () =>
			docker("inspect", "--format", "{{.State.Status}}", container) ===
			"running"
				? "running"
				: "unknown",
		);
		const execute = async (
			_handle: string,
			command: string,
			options?: { timeoutMs?: number },
		) => {
			// Docker fixture already runs as root; remove ONLY the production port's fixed sudo prefix.
			const fixed = command.startsWith("/usr/bin/sudo -n ")
				? command.slice("/usr/bin/sudo -n ".length)
				: command;
			const result = spawnSync(
				"docker",
				["exec", container, "/bin/sh", "-c", fixed],
				{
					encoding: "utf8",
					timeout: (options?.timeoutMs ?? 20000) + 1000,
					maxBuffer: 65536,
				},
			);
			return {
				exitCode: result.status ?? 1,
				stdout: result.stdout ?? "",
				stderr: result.stderr ?? "",
			};
		};
		f.runtime.exec.mockImplementation(execute);
		return {
			...f,
			container,
			docker,
			execute,
			cleanup: () => {
				docker("stop", container);
			},
		};
	} catch (error) {
		docker("stop", container);
		throw error;
	}
}

describe.skipIf(process.env.RUN_EXECUTION_CONTROLLER_KERNEL_TESTS !== "1")(
	"controller IO port actual local root bootstrap (not provider proof)",
	() => {
		it("runs the fixed hash-verified private file bootstrap against the actual Linux helper", async () => {
			const f = kernelFixture();
			try {
				const receipt = await f.adapter.install(f.allocation, f.attempt);
				expect(receipt.state).toBe("controller-ready");
				expect(
					f.docker(
						"exec",
						f.container,
						"stat",
						"-c",
						"%u:%g:%a",
						"/run/ploy/execution-controller-bootstrap/controller.mjs",
						"/run/ploy/execution-controller/state.json",
					),
				).toBe("0:0:400\n0:0:400");
				await expect(
					f.adapter.install(f.allocation, f.attempt),
				).rejects.toThrow("EXECUTION_CONTROLLER_UNKNOWN");
				const saved = JSON.parse(
					f.docker(
						"exec",
						f.container,
						"node",
						"-e",
						"process.stdout.write(require('fs').readFileSync('/run/ploy/execution-controller/state.json','utf8'))",
					),
				) as { rootBootId: string; pid: number };
				expect(saved.rootBootId).toBe(receipt.rootBootId);
				expect(saved.pid).toBe(receipt.pid);
			} finally {
				f.cleanup();
			}
		}, 40000);
		it("a lost install ACK cannot reinstall or replace the already-running observed controller", async () => {
			const f = kernelFixture();
			try {
				f.runtime.exec.mockImplementation(async (handle, command, options) => {
					const result = await f.execute(handle, command, options);
					if (!command.startsWith("rm -f --") && result.exitCode === 0) {
						throw new Error("lost ACK");
					}
					return result;
				});
				await expect(
					f.adapter.install(f.allocation, f.attempt),
				).rejects.toThrow("EXECUTION_CONTROLLER_UNKNOWN");
				const before = f.docker(
					"exec",
					f.container,
					"node",
					"-e",
					"process.stdout.write(require('fs').readFileSync('/run/ploy/execution-controller/state.json','utf8'))",
				);
				await expect(
					f.adapter.install(f.allocation, f.attempt),
				).rejects.toThrow("EXECUTION_CONTROLLER_UNKNOWN");
				expect(
					f.docker(
						"exec",
						f.container,
						"node",
						"-e",
						"process.stdout.write(require('fs').readFileSync('/run/ploy/execution-controller/state.json','utf8'))",
					),
				).toBe(before);
			} finally {
				f.cleanup();
			}
		}, 40000);
	},
);

it("does not send another provider command when expiry occurs after the install response", async () => {
	const f = fixture();
	const execute = f.runtime.exec.getMockImplementation()!;
	try {
		f.runtime.exec.mockImplementation(async (handle, command, options) => {
			const result = await execute(handle, command, options);
			vi.spyOn(Date, "now").mockReturnValue(
				f.allocation.originalExecutionExpiresAt + 1,
			);
			return result;
		});
		await expect(f.adapter.install(f.allocation, f.attempt)).rejects.toThrow();
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	} finally {
		vi.restoreAllMocks();
	}
});
it("holds an uncertain staging write without retry or another provider command", async () => {
	const f = fixture();
	f.runtime.writeFile.mockRejectedValueOnce(new Error("lost write ACK"));
	await expect(f.adapter.install(f.allocation, f.attempt)).rejects.toThrow();
	expect(f.runtime.writeFile).toHaveBeenCalledTimes(1);
	expect(f.runtime.exec).not.toHaveBeenCalled();
});

it("rejects a different immutable parent revision before hashing an intent or ANY provider IO", async () => {
	const f = fixture();
	f.attempt.binding.source.parentContentRevision++;
	expect(() =>
		executionControllerInstallRequestHash(f.allocation, f.attempt),
	).toThrow();
	await expect(f.adapter.install(f.allocation, f.attempt)).rejects.toThrow();
	expect(f.runtime.inspectState).not.toHaveBeenCalled();
	expect(f.runtime.writeFile).not.toHaveBeenCalled();
	expect(f.runtime.exec).not.toHaveBeenCalled();
});
