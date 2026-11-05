import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import {
	executionInitialSupervisorSource,
	parseExecutionInitialSupervisorObservation,
} from "@/execution-initial-supervisor.js";

import type { ExecutionInitialSupervisorInput } from "@/execution-initial-supervisor.js";

export const canonical = (value: unknown): string =>
	JSON.stringify(
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(
					Object.entries(value)
						.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
						.map(([k, v]) => [k, JSON.parse(canonical(v))]),
				)
			: Array.isArray(value)
				? value.map((v) => JSON.parse(canonical(v)))
				: value,
	);
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const runtime = `import {spawn} from 'node:child_process';import fs from 'node:fs';const config=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));if(config.uid!==10001)process.exit(2);spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{uid:10001,gid:10001,stdio:'ignore'});setInterval(()=>{},1000);`;
export function docker(...args: string[]) {
	return execFileSync("docker", args, {
		encoding: "utf8",
		timeout: 20000,
		maxBuffer: 262144,
	}).trim();
}
export function kernelFixture(legacyNode22 = false) {
	const targetBinary = process.env.EXECUTION_INITIAL_SUPERVISOR_NODE_BINARY;
	if (
		!legacyNode22 &&
		targetBinary &&
		createHash("sha256").update(readFileSync(targetBinary)).digest("hex") !==
			"9fbdfa827e8827fe757d063f791df12f94092a4e7f0d32df758b2799114311e5"
	) {
		throw new Error(
			"Fixture requires independently checksum-verified Linux arm64 Node v24.14.0",
		);
	}
	if (!legacyNode22 && !targetBinary) {
		throw new Error(
			"Explicit locally verified Linux Node v24.14.0 binary required",
		);
	}
	const id = docker(
		"run",
		"--rm",
		"--pull=never",
		"-d",
		"--network=none",
		"--memory=256m",
		"--pids-limit=64",
		"--label=suneiro.owner=initial-supervisor-fixture",
		"node:22-bookworm-slim",
		"node",
		"-e",
		"setInterval(()=>{},1000)",
	);
	const run = (script: string, uid = "0") =>
		docker("exec", "--user", uid, id, "/usr/local/bin/node", "-e", script);
	const setup = `const fs=require('node:fs');for(const p of ['/opt/phantom/runtime','/var/lib/phantom','/home/user','/opt/phantom/node-v24.14.0/bin'])fs.mkdirSync(p,{recursive:true,mode:0o755});fs.chownSync('/home/user',1000,1000);fs.chmodSync('/home/user',0o755);fs.copyFileSync('/usr/local/bin/node','/opt/phantom/node-v24.14.0/bin/node');fs.unlinkSync('/usr/local/bin/node');fs.symlinkSync('/opt/phantom/node-v24.14.0/bin/node','/usr/local/bin/node');fs.writeFileSync('/opt/phantom/runtime/index.mjs',${JSON.stringify(runtime)},{mode:0o444});fs.writeFileSync('/var/lib/phantom/recipe-inventory.json',JSON.stringify(${JSON.stringify({ schemaVersion: 1, sourceKind: "boat-setup", runtimeSha256: hash(runtime), node: "v24.14.0", uid: 10001, gid: 10001, noNewPrivs: true, agentCapabilitiesEmpty: true, journalRootPrivate: true, providerCredentials: false, acpInitializeOnly: true, fixtureOnly: true })}),{mode:0o600});`;
	run(setup);
	if (!legacyNode22) {
		docker("cp", targetBinary!, `${id}:/opt/phantom/node-v24.14.0/bin/node`);
		run(
			"require('node:fs').chownSync('/opt/phantom/node-v24.14.0/bin/node',0,0)",
		);
		if (run("console.log(process.version)") !== "v24.14.0") {
			docker("stop", "-t", "0", id);
			throw new Error("Target fixture Node version mismatch");
		}
	}
	const now = Date.now(),
		agent = {
			family: "codex",
			credentialSource: "ploy_ai",
			model: "PUBLIC-NO-INFERENCE",
			plan: false,
		};
	const actor = {
		taskId: "task",
		attemptId: "attempt",
		epoch: 1 as const,
		bootId: "boot",
		conversationId: "conversation",
		executionExpiresAt: now + 60000,
	};
	const initialAgentHash = hash(
		canonical({ domain: "ploy-execution:initial-agent:v2", value: agent }),
	);
	const config = canonical({
		apiUrl: "https://source.invalid/execution",
		token: "PUBLIC-SYNTHETIC-TOKEN",
		taskId: "task",
		agent,
		cwd: "/workspace/repo",
		journalDir: "/var/lib/phantom/journal",
		uid: 10001,
		gid: 10001,
		env: {},
		inference: true,
		initialExecution: {
			...actor,
			initialAgentHash,
			publicSource: {
				repositoryId: "public",
				url: "https://github.com/public/fixture",
				revision: "a".repeat(40),
			},
		},
	});
	const request: ExecutionInitialSupervisorInput = {
		version: 1,
		operation: "reserve",
		startId: "a".repeat(64),
		requestHash: "b".repeat(64),
		initialDescriptorHash: "c".repeat(64),
		actor,
		initialAgentHash,
		sourceApiUrl: "https://source.invalid/execution",
		runtimeSha256: hash(runtime),
		configSha256: hash(config),
		configByteLength: Buffer.byteLength(config),
		startIssuedAt: now,
		startExpiresAt: now + 30000,
		issuedAt: now,
		expiresAt: now + 3000,
		challenge: Buffer.alloc(32, 1).toString("base64url"),
		stagingId: "12345678-1234-4234-8234-123456789abc",
	};
	const invoke = (
		operation: ExecutionInitialSupervisorInput["operation"],
		patch: Partial<ExecutionInitialSupervisorInput> = {},
		uid = "0",
	) => {
		const t = Date.now(),
			q = { ...request, operation, issuedAt: t, expiresAt: t + 3000, ...patch };
		return spawnSync(
			"docker",
			[
				"exec",
				"--user",
				uid,
				id,
				"/usr/local/bin/node",
				"--no-addons",
				"--use-openssl-ca",
				"-e",
				executionInitialSupervisorSource,
				Buffer.from(canonical(q)).toString("base64url"),
			],
			{ encoding: "utf8", timeout: 8000, maxBuffer: 65536 },
		);
	};
	const call = (
		operation: ExecutionInitialSupervisorInput["operation"],
		patch: Partial<ExecutionInitialSupervisorInput> = {},
	) => {
		const r = invoke(operation, patch);
		if (r.status !== 0) {
			throw Error(r.stderr);
		}
		return parseExecutionInitialSupervisorObservation(JSON.parse(r.stdout));
	};
	const stage = () =>
		run(
			`require('node:fs').writeFileSync('/home/user/.ploy-phantom-staging/'+${JSON.stringify(request.stagingId)}+'/0.json',${JSON.stringify(config)},{mode:0o600,flag:'wx'})`,
			"1000",
		);
	return {
		id,
		run,
		request,
		config,
		invoke,
		call,
		stage,
		close: () => docker("stop", "-t", "0", id),
	};
}
