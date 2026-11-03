import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
	executionRegistrationPublicTrust,
	executionSignedBytes,
} from "@meetploy/sandbox-core";

import { fixture } from "./testing/execution-controller.fixture.js";

import type { BoatRuntime } from "./boat-runtime.js";
import type { ExecutionControllerBundle } from "./execution-controller-bundle.js";
import type { ExecutionControllerObservation } from "./execution-controller-runtime.js";
import type {
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
} from "@meetploy/sandbox-core";

const historicalStoragePin = Object.freeze({
	sha256: "b87a8c944ed50069c14d1f30076d9fb61a928476ef361e6f04f939d86d9ad605",
	bytes: 909432,
});
const historicalGuestPin = Object.freeze({
	sha256: "439c97ce6c9068ac9bf5b2056ef13701d889d6e7bf8656fb799fcb0f1302522e",
	bytes: 917937,
});

const enabled = process.env.RUN_EXECUTION_GUEST_KERNEL_TESTS === "1";
/** Root1822 LOCAL TEST-ONLY merged graph qualification; no production/image/attempt/operator pin or manifest-derived default. */
const qualifiedMergedPin = Object.freeze({
	sha256: "73ccfbe0288ae20a9b87998b11863983d758e90e4ab5f3c22d82455a2b0c12a8",
	bytes: 923084,
});
function docker(...args: string[]): string {
	return execFileSync("docker", args, {
		encoding: "utf8",
		timeout: 20000,
		maxBuffer: 65536,
	}).trim();
}
async function kernelFixture() {
	const loader = (await import(
		new URL("../dist/execution-controller-bundle.js", import.meta.url).href
	)) as {
		loadExecutionControllerBundle: (pin: unknown) => ExecutionControllerBundle;
	};
	const module = (await import(
		new URL("../dist/execution-bundled-controller-runtime.js", import.meta.url)
			.href
	)) as {
		executionBundledControllerInstallRequestHash: (
			a: ExecutionAllocationRecord,
			b: ExecutionAttemptRecord,
			c: ExecutionControllerBundle,
			d: unknown,
		) => string;
		PrivateBoatBundledControllerRuntime: new (
			runtimePort: Pick<
				BoatRuntime,
				"name" | "inspectState" | "writeFile" | "exec"
			>,
			bundle: ExecutionControllerBundle,
			bootstrap: unknown,
		) => {
			install: (
				a: ExecutionAllocationRecord,
				b: ExecutionAttemptRecord,
			) => Promise<ExecutionControllerObservation>;
		};
	};
	expect(() =>
		loader.loadExecutionControllerBundle(historicalStoragePin),
	).toThrow("EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE");
	expect(() =>
		loader.loadExecutionControllerBundle(historicalGuestPin),
	).toThrow("EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE");
	const bundle = loader.loadExecutionControllerBundle(qualifiedMergedPin);
	expect(() =>
		loader.loadExecutionControllerBundle({
			sha256:
				"dff3598ac024394e2ce69377c64296265f9386dbf7f641294b60c2919d84330e",
			bytes: 904288,
		}),
	).toThrow("EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE");
	const f = fixture();
	const id = docker(
		"run",
		"--rm",
		"--pull=never",
		"-d",
		"--network=none",
		"--memory=512m",
		"--pids-limit=64",
		"--label=suneiro.owner=forge-bundled-runtime",
		"node:22-bookworm-slim",
		"node",
		"-e",
		"setInterval(()=>{},1000)",
	);
	let loseAck = false;
	const files: string[] = [];
	const port = {
		name: "boat" as const,
		inspectState: vi.fn(
			async (handle: string): Promise<"running" | "unknown"> => {
				expect(handle).toBe(id);
				return docker("inspect", "--format", "{{.State.Running}}", id) ===
					"true"
					? "running"
					: "unknown";
			},
		),
		writeFile: vi.fn(async (handle: string, path: string, content: string) => {
			expect(handle).toBe(id);
			files.push(content);
			const program =
				"const fs=require('node:fs'),path=require('node:path'),p=process.argv[1];if(!/^\\/home\\/user\\/\\.ploy\\/env\\/[a-f0-9-]{36}\\.controller\\.(mjs|json)$/.test(p))throw Error('fixed public file only');let n=0,b=[];process.stdin.on('data',c=>{n+=c.length;if(n>1048576)throw Error('public bound');b.push(c)});process.stdin.on('end',()=>{fs.mkdirSync(path.dirname(p),{recursive:true,mode:0o700});fs.writeFileSync(p,Buffer.concat(b),{flag:'wx',mode:0o600})})";
			const result = spawnSync(
				"docker",
				["exec", "-i", id, "node", "-e", program, path],
				{ input: content, encoding: "utf8", timeout: 20000, maxBuffer: 65536 },
			);
			if (result.error || result.status !== 0) {
				throw new Error("Synthetic public file port failed");
			}
		}),
		exec: vi.fn(
			async (
				handle: string,
				command: string,
				options?: { timeoutMs?: number },
			) => {
				expect(handle).toBe(id);
				const prefix = "/usr/bin/sudo -n ";
				if (!command.startsWith(prefix)) {
					throw new Error("Unexpected public installer command");
				}
				const result = spawnSync(
					"docker",
					["exec", id, "sh", "-c", command.slice(prefix.length)],
					{
						encoding: "utf8",
						timeout: options?.timeoutMs ?? 20000,
						maxBuffer: 65536,
					},
				);
				if (result.error || loseAck) {
					throw new Error("PUBLIC synthetic uncertain exec ACK");
				}
				return {
					exitCode: result.status ?? 1,
					stdout: result.stdout,
					stderr: result.stderr,
					truncated: false,
				};
			},
		),
	};
	try {
		f.attempt().providerHandle = id;
		f.attempt().binding.platformControllerSha256 = qualifiedMergedPin.sha256;
		const bootstrap = {
			trust: executionRegistrationPublicTrust(f.issuer),
			operatorOrigin: "https://ploy.invalid",
		};
		f.attempt().journal.slots["controller-install"] = {
			requestHash: module.executionBundledControllerInstallRequestHash(
				f.allocation,
				f.attempt(),
				bundle,
				bootstrap,
			),
			idempotencyKey: "PUBLIC-synthetic-install-intent",
			state: "intent",
		};
		const runtime = new module.PrivateBoatBundledControllerRuntime(
			port,
			bundle,
			bootstrap,
		);
		return {
			...f,
			id,
			files,
			port,
			runtime,
			bundle,
			loseAck: () => {
				loseAck = true;
			},
			state: () =>
				JSON.parse(
					docker(
						"exec",
						id,
						"node",
						"-e",
						"process.stdout.write(require('node:fs').readFileSync('/run/ploy/execution-controller/state.json'))",
					),
				),
			close: () => {
				docker("stop", "--time=1", id);
			},
		};
	} catch (error) {
		docker("stop", "--time=1", id);
		throw error;
	}
}
async function actualPortInstall() {
	const f = await kernelFixture();
	try {
		const observed = await f.runtime.install(f.allocation, f.attempt());
		expect(observed.recipeSha256).toBe(qualifiedMergedPin.sha256);
		expect(f.state().pid).toBe(observed.pid);
		expect(f.port.exec).toHaveBeenCalledTimes(1);
		expect(f.port.writeFile).toHaveBeenCalledTimes(2);
		for (const body of f.files) {
			for (const secret of f.secrets) {
				expect(body).not.toContain(secret);
			}
		}
		expect(Object.values(observed.runtimeCapabilities)).toEqual([
			false,
			false,
			false,
			false,
			false,
		]);
		const now = Number(
			docker("exec", f.id, "node", "-e", "console.log(Date.now())"),
		);
		const request = {
			version: 1,
			authorityClass: "root-transport-request",
			operation: "observe",
			target: {
				organizationId: observed.organizationId,
				projectId: observed.projectId,
				allocationId: observed.allocationId,
				attemptId: observed.attemptId,
				epoch: observed.epoch,
				bootId: observed.bootId,
				physicalSandboxId: observed.physicalId,
				assignedScopeHash: observed.scopeHash,
				platformControllerSha256: observed.recipeSha256,
				rootBootId: observed.rootBootId,
				controllerInstanceId: observed.controllerInstanceId,
				originalExecutionExpiresAt: observed.absoluteDeadline,
			},
			challenge: randomBytes(32).toString("base64url"),
			issuedAt: now,
			expiresAt: now + 2500,
			payload: { recipientChallenge: randomBytes(32).toString("base64url") },
		};
		const bytes = executionSignedBytes(request),
			path = `/home/user/.ploy/env/${randomUUID()}.recipient.json`;
		const staged = spawnSync(
			"docker",
			[
				"exec",
				"-i",
				f.id,
				"node",
				"-e",
				"const fs=require('node:fs'),b=[];process.stdin.on('data',x=>b.push(x));process.stdin.on('end',()=>fs.writeFileSync(process.argv[1],Buffer.concat(b),{flag:'wx',mode:0o600}))",
				path,
			],
			{ input: bytes, encoding: "utf8", timeout: 10000 },
		);
		expect(staged.status).toBe(0);
		const reply = JSON.parse(
			docker(
				"exec",
				f.id,
				"node",
				"/run/ploy/execution-controller/controller.mjs",
				"recipient-rpc",
				path,
				createHash("sha256").update(bytes).digest("hex"),
			),
		);
		expect(reply.operation).toBe("observe");
		expect(reply.result.observation.rootProcess).toEqual({
			pid: observed.pid,
			startTicks: observed.processStart,
		});
		expect(reply.target.platformControllerSha256).toBe(
			qualifiedMergedPin.sha256,
		);
	} finally {
		f.close();
	}
}
async function actualUnknownAck() {
	const f = await kernelFixture();
	try {
		f.loseAck();
		await expect(f.runtime.install(f.allocation, f.attempt())).rejects.toThrow(
			"EXECUTION_CONTROLLER_UNKNOWN",
		);
		expect(f.port.exec).toHaveBeenCalledTimes(1);
		expect(f.port.writeFile).toHaveBeenCalledTimes(2);
		expect(f.state().recipeSha256).toBe(qualifiedMergedPin.sha256);
	} finally {
		f.close();
	}
}
describe.skipIf(!enabled)(
	"ACTUAL Linux full NEW IO adapter via synthetic public file/provider ports; NOT provider admission",
	() => {
		it(
			"loads only explicitly approved built bytes, installs Root400 input and reaches the actual fixed recipient CLI",
			actualPortInstall,
		);
		it(
			"lost installer ACK never retries or substitutes another Root controller",
			actualUnknownAck,
		);
	},
);
