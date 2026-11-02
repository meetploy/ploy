import { execFileSync, spawnSync } from "node:child_process";
import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

import {
	executionRegistrationPublicTrustSchema,
	executionSignedBytes,
} from "@meetploy/sandbox-core";

import { executionControllerObservationSchema } from "./execution-controller-runtime.js";
import { executionGuestControllerInstallSchema } from "./execution-guest-controller-main.js";
import {
	executionGuestRpcRequestSchema,
	executionGuestRpcResponseSchema,
} from "./execution-guest-rpc.js";

const base = "/run/ploy/execution-controller",
	bootstrap = "/opt/ploy-controller-bootstrap/controller.mjs",
	enabled = process.env.RUN_EXECUTION_GUEST_KERNEL_TESTS === "1";
function docker(...args: string[]): string {
	return execFileSync("docker", args, {
		encoding: "utf8",
		timeout: 20000,
		maxBuffer: 65536,
	}).trim();
}
function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}
function build(dir: string) {
	const script = fileURLToPath(
		new URL(
			"../../../scripts/build-execution-guest-controller.mjs",
			import.meta.url,
		),
	);
	const summary = JSON.parse(
		execFileSync(process.execPath, [script, dir], {
			encoding: "utf8",
			timeout: 20000,
			maxBuffer: 65536,
		}),
	);
	return {
		source: readFileSync(join(dir, "controller.mjs")),
		manifest: JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
		summary,
	};
}
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "ploy-controller-main-")),
		bundle = build(dir),
		key = generateKeyPairSync("ed25519"),
		delegationHash = "b".repeat(64);
	const trust = executionRegistrationPublicTrustSchema.parse({
		backendDeploymentId: "deployment",
		organizationId: "org",
		projectId: "project",
		trustedBackendOwnerId: "owner",
		backendPrincipalId: "backend",
		allocationIssuerId: "issuer",
		delegationHash,
		keys: [
			{
				issuerId: "platform",
				issuerRevision: 1,
				keyId: "evidence",
				keyRevision: 1,
				registryRevision: 1,
				role: "controller-evidence",
				publicKey: key.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
				backendDeploymentId: "deployment",
				organizationId: "org",
				projectId: "project",
				delegationHash,
				status: "active",
			},
		],
	});
	let id: string | undefined;
	try {
		id = docker(
			"run",
			"--rm",
			"--pull=never",
			"-d",
			"--network=none",
			"--memory=512m",
			"--pids-limit=64",
			"--label=suneiro.owner=forge-controller-main",
			"node:22-bookworm-slim",
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		const container = id,
			exec = (...args: string[]) => docker("exec", container, ...args);
		exec("mkdir", "-p", "-m", "755", "/opt/ploy-controller-bootstrap");
		docker("cp", join(dir, "controller.mjs"), `${container}:${bootstrap}`);
		exec("chown", "0:0", bootstrap);
		exec("chmod", "400", bootstrap);
		const input = () =>
			executionGuestControllerInstallSchema.parse({
				version: 1,
				authorityClass: "root-controller-bootstrap",
				assignment: {
					organizationId: "org",
					projectId: "project",
					allocationId: "allocation",
					attemptId: "attempt",
					epoch: 2,
					bootId: "runner-boot",
					physicalId: "_ploy:private-execution:v2:physical",
					scopeHash: "a".repeat(64),
					recipeSha256: bundle.manifest.sha256,
					absoluteDeadline: Date.now() + 90000,
				},
				publicBootstrap: { trust, operatorOrigin: "https://ploy.invalid" },
				challenge: randomBytes(32).toString("hex"),
				challengeIssuedAt: Date.now(),
			});
		const command = (mode: string, value?: unknown, args: string[] = []) => {
			const result = spawnSync(
				"docker",
				[
					"exec",
					"-i",
					container,
					"node",
					mode === "install" ? bootstrap : `${base}/controller.mjs`,
					mode,
					...args,
				],
				{
					input: value === undefined ? undefined : executionSignedBytes(value),
					encoding: "utf8",
					timeout: 15000,
					maxBuffer: 65536,
				},
			);
			if (result.error) {
				throw result.error;
			}
			return {
				status: result.status,
				stdout: result.stdout,
				stderr: result.stderr,
				value: result.stdout ? JSON.parse(result.stdout) : undefined,
			};
		};
		const install = (value: unknown = input()) => command("install", value);
		const state = () =>
			JSON.parse(
				exec(
					"node",
					"-e",
					`process.stdout.write(require('node:fs').readFileSync('${base}/state.json'))`,
				),
			);
		const rpc = (
			observation: ReturnType<
				typeof executionControllerObservationSchema.parse
			>,
			sameChallenge?: string,
		) => {
			const now = Number(exec("node", "-e", "console.log(Date.now())"));
			const target = {
				organizationId: observation.organizationId,
				projectId: observation.projectId,
				allocationId: observation.allocationId,
				attemptId: observation.attemptId,
				epoch: observation.epoch,
				bootId: observation.bootId,
				physicalSandboxId: observation.physicalId,
				assignedScopeHash: observation.scopeHash,
				platformControllerSha256: observation.recipeSha256,
				rootBootId: observation.rootBootId,
				controllerInstanceId: observation.controllerInstanceId,
				originalExecutionExpiresAt: observation.absoluteDeadline,
			};
			const request = executionGuestRpcRequestSchema.parse({
				version: 1,
				authorityClass: "root-transport-request",
				operation: "observe",
				target,
				challenge: sameChallenge ?? randomBytes(32).toString("base64url"),
				issuedAt: now,
				expiresAt: now + 2500,
				payload: {
					recipientChallenge: Buffer.alloc(32, 5).toString("base64url"),
				},
			});
			const bytes = executionSignedBytes(request),
				path = `/home/user/.ploy/env/${randomUUID()}.recipient.json`;
			exec("mkdir", "-p", "/home/user/.ploy/env");
			exec(
				"node",
				"-e",
				`require('node:fs').writeFileSync(process.argv[1],Buffer.from(process.argv[2],'base64'),{flag:'wx',mode:0o600})`,
				path,
				bytes.toString("base64"),
			);
			return {
				request,
				path,
				hash: digest(bytes),
				result: command("recipient-rpc", undefined, [path, digest(bytes)]),
			};
		};
		return {
			id: container,
			bundle,
			input,
			install,
			command,
			exec,
			state,
			rpc,
			close: () => {
				try {
					docker("stop", "--time=1", container);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			},
		};
	} catch (error) {
		try {
			if (id) {
				docker("stop", "--time=1", id);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		throw error;
	}
}
function deterministicBundle() {
	const dir = mkdtempSync(join(tmpdir(), "ploy-controller-repro-"));
	try {
		const a = build(join(dir, "a")),
			b = build(join(dir, "b"));
		expect(a.source.equals(b.source)).toBe(true);
		expect(a.manifest).toEqual(b.manifest);
		expect(digest(a.source)).toBe(a.manifest.sha256);
		expect(a.source.length).toBe(a.manifest.bytes);
		expect(a.source.length).toBeLessThanOrEqual(1048576);
		expect(a.manifest.commands).toEqual([
			"install",
			"serve",
			"observe",
			"recipient-rpc",
		]);
		expect(
			a.manifest.externalImports.every((x: string) => x.startsWith("node:")),
		).toBe(true);
		expect(
			Object.keys(a.manifest.inputs).some(
				(x) => x.includes(".spec.") || x.includes("/testing/"),
			),
		).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
function actualBoot() {
	const f = fixture();
	try {
		const installed = f.install();
		expect(installed.status, installed.stderr).toBe(0);
		const observed = executionControllerObservationSchema.parse(
			installed.value,
		);
		expect(observed.recipeSha256).toBe(f.bundle.manifest.sha256);
		expect(observed.noAgent).toBe(true);
		expect(Object.values(observed.runtimeCapabilities)).toEqual([
			false,
			false,
			false,
			false,
			false,
		]);
		expect(f.state().pid).toBe(observed.pid);
		const call = f.rpc(observed);
		expect(call.result.status, call.result.stderr).toBe(0);
		const reply = executionGuestRpcResponseSchema.parse(call.result.value);
		expect(reply.operation).toBe("observe");
		if (reply.operation !== "observe") {
			throw Error("wrong operation");
		}
		expect(reply.result.observation.rootProcess).toEqual({
			pid: observed.pid,
			startTicks: observed.processStart,
		});
		expect(reply.result.observation.target.platformControllerSha256).toBe(
			f.bundle.manifest.sha256,
		);
		const replay = f.command("recipient-rpc", undefined, [
			call.path,
			call.hash,
		]);
		expect(replay.status).not.toBe(0);
		expect(replay.value).toEqual({
			version: 1,
			authorityClass: "root-transport-error",
			state: "unknown",
		});
		expect(f.install().status).not.toBe(0);
		expect(f.state().pid).toBe(observed.pid);
	} finally {
		f.close();
	}
}
function tamperedProgram() {
	const f = fixture();
	try {
		const input = f.input();
		input.assignment.recipeSha256 = "0".repeat(64);
		expect(f.install(input).status).not.toBe(0);
		expect(
			f.exec(
				"node",
				"-e",
				`console.log(require('node:fs').existsSync('${base}'))`,
			),
		).toBe("false");
	} finally {
		f.close();
	}
}
function invalidBootstrap() {
	const f = fixture();
	try {
		const input = f.input();
		const wrong = {
			...input,
			publicBootstrap: {
				...input.publicBootstrap,
				operatorOrigin: "http://ploy.invalid",
			},
		};
		expect(f.install(wrong).status).not.toBe(0);
		expect(
			f.exec(
				"node",
				"-e",
				`console.log(require('node:fs').existsSync('${base}'))`,
			),
		).toBe("false");
		const foreign = f.input();
		foreign.publicBootstrap.trust.projectId = "foreign";
		expect(f.install(foreign).status).not.toBe(0);
	} finally {
		f.close();
	}
}
function separateRegistration() {
	const f = fixture();
	try {
		const installed = f.install();
		expect(installed.status).toBe(0);
		const observed = executionControllerObservationSchema.parse(
			installed.value,
		);
		docker(
			"exec",
			"-d",
			"--user",
			"10002:10002",
			f.id,
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		const {
			state: _state,
			pid: _pid,
			processStart: _start,
			observedAt: _time,
			noAgent: _noAgent,
			runtimeCapabilities: _caps,
			...tuple
		} = observed;
		const denied = f.command("observe", {
			...tuple,
			challenge: randomBytes(32).toString("hex"),
			challengeIssuedAt: Date.now(),
		});
		expect(denied.status).not.toBe(0);
		expect(denied.value.state).toBe("unknown");
		const metadata = f.rpc(observed);
		expect(metadata.result.status).toBe(0);
		expect(metadata.result.value.operation).toBe("observe");
	} finally {
		f.close();
	}
}
function pinnedPublicBootstrap() {
	const f = fixture();
	try {
		const installed = f.install();
		expect(installed.status).toBe(0);
		const state = f.state();
		const record = JSON.parse(
			f.exec(
				"node",
				"-e",
				`const f=require('node:fs'),b=f.readFileSync('${base}/public-bootstrap.json'),s=f.statSync('${base}/public-bootstrap.json'),i=JSON.parse(f.readFileSync('${base}/intent.json'));console.log(JSON.stringify({hash:require('node:crypto').createHash('sha256').update(b).digest('hex'),expected:i.publicBootstrapSha256,uid:s.uid,gid:s.gid,mode:s.mode&511,nlink:s.nlink,privateKey:b.includes(Buffer.from('PRIVATE KEY'))}))`,
			),
		);
		expect(record).toMatchObject({
			uid: 0,
			gid: 0,
			mode: 0o400,
			nlink: 1,
			privateKey: false,
		});
		expect(record.hash).toBe(record.expected);
		const {
			state: _status,
			pid: _pid,
			processStart: _start,
			observedAt: _at,
			noAgent: _noAgent,
			runtimeCapabilities: _caps,
			...tuple
		} = installed.value;
		f.exec(
			"node",
			"-e",
			`require('node:fs').appendFileSync('${base}/controller.mjs',String.fromCharCode(10)+'// tampered')`,
		);
		expect(
			f.command("observe", {
				...tuple,
				challenge: randomBytes(32).toString("hex"),
				challengeIssuedAt: Date.now(),
			}).status,
		).not.toBe(0);
		expect(f.state().pid).toBe(state.pid);
	} finally {
		f.close();
	}
}
describe.skipIf(!enabled)(
	"production Root controller bundle and fixed entry",
	() => {
		test(
			"deterministic complete self-contained bundle has only Node builtins and no test inputs",
			deterministicBundle,
		);
		test(
			"actual install boots one Root recipient and serves the fixed CLI with no replay or reinstall",
			actualBoot,
		);
		test(
			"a wrong full program pin denies before private installation",
			tamperedProgram,
		);
		test(
			"non-HTTPS or cross-scope public bootstrap denies before installation",
			invalidBootstrap,
		);
		test(
			"registration noAgent stays separate from Root metadata after an actor exists",
			separateRegistration,
		);
		test(
			"Root400 public bootstrap is hash-bound and helper mutation fences the fixed CLI",
			pinnedPublicBootstrap,
		);
	},
);
