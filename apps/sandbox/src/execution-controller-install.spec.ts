import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import {
	EXECUTION_CONTROLLER_HELPER_SHA256,
	EXECUTION_CONTROLLER_HELPER_SOURCE,
} from "./execution-controller-install.js";

const BASE = "/run/ploy/execution-controller";
const BOOTSTRAP = "/opt/ploy-controller-fixture/helper.mjs";
const enabled = process.env.RUN_EXECUTION_CONTROLLER_KERNEL_TESTS === "1";
const capabilities = {
	bootstrapPinned: false,
	executionControl: false,
	snapshot: false,
	restore: false,
	hostedRecovery: false,
};
interface Receipt {
	state: string;
	organizationId: string;
	projectId: string;
	epoch: number;
	bootId: string;
	scopeHash: string;
	allocationId: string;
	attemptId: string;
	physicalId: string;
	recipeSha256: string;
	absoluteDeadline: number;
	rootBootId: string;
	controllerInstanceId: string;
	pid: number;
	processStart: string;
	challenge: string;
	noAgent: boolean;
	runtimeCapabilities: typeof capabilities;
}
function docker(...args: string[]): string {
	return execFileSync("docker", args, {
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
		timeout: 15000,
		maxBuffer: 65536,
	}).trim();
}
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "ploy-controller-kernel-"));
	let container: string | undefined;
	try {
		const helper = join(dir, "helper.mjs");
		writeFileSync(helper, EXECUTION_CONTROLLER_HELPER_SOURCE, { mode: 0o400 });
		container = docker(
			"run",
			"--pull=never",
			"-d",
			"--network=none",
			"--pids-limit=64",
			"--label=ploy.test=execution-controller",
			"node:22-bookworm-slim",
			"sleep",
			"120",
		);
		const id = container;
		const exec = (...args: string[]) => docker("exec", id, ...args);
		exec("mkdir", "-p", "-m", "700", "/opt/ploy-controller-fixture");
		docker("cp", helper, id + ":" + BOOTSTRAP);
		exec("chown", "0:0", BOOTSTRAP);
		exec("chmod", "400", BOOTSTRAP);
		let nonce = 0;
		const challenge = () => ({
			challenge: (++nonce).toString(16).padStart(64, "0"),
			challengeIssuedAt: Date.now(),
		});
		const assignment = (duration = 30000) => ({
			organizationId: "organization-local",
			projectId: "project-local",
			epoch: 1,
			bootId: "runner-boot-local",
			scopeHash: "a".repeat(64),
			allocationId: "allocation-local",
			attemptId: "attempt-local",
			physicalId: "_ploy:private-execution:v2:physical-local",
			recipeSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
			absoluteDeadline: Date.now() + duration,
		});
		const invoke = (mode: string, input: unknown, extra: string[] = []) =>
			spawnSync(
				"docker",
				["exec", "-i", id, "node", BOOTSTRAP, mode, ...extra],
				{
					input: typeof input === "string" ? input : JSON.stringify(input),
					encoding: "utf8",
					timeout: 10000,
					maxBuffer: 65536,
				},
			);
		const request = (mode: string, input: unknown): Receipt => {
			const result = invoke(mode, input);
			expect(result.error).toBeUndefined();
			expect(result.status, result.stderr + result.stdout).toBe(0);
			return JSON.parse(result.stdout) as Receipt;
		};
		const reject = (mode: string, input: unknown, extra: string[] = []) => {
			const result = invoke(mode, input, extra);
			expect(result.error).toBeUndefined();
			expect(result.status, result.stderr + result.stdout).toBe(1);
			expect(JSON.parse(result.stdout)).toEqual({
				state: "unknown",
				runtimeCapabilities: capabilities,
			});
		};
		const observeInput = (receipt: Receipt) => ({
			organizationId: receipt.organizationId,
			projectId: receipt.projectId,
			epoch: receipt.epoch,
			bootId: receipt.bootId,
			scopeHash: receipt.scopeHash,
			allocationId: receipt.allocationId,
			attemptId: receipt.attemptId,
			physicalId: receipt.physicalId,
			recipeSha256: receipt.recipeSha256,
			absoluteDeadline: receipt.absoluteDeadline,
			rootBootId: receipt.rootBootId,
			controllerInstanceId: receipt.controllerInstanceId,
			...challenge(),
		});
		return {
			id,
			exec,
			challenge,
			assignment,
			invoke,
			request,
			reject,
			observeInput,
			install: (duration = 30000) =>
				request("install", { ...assignment(duration), ...challenge() }),
			cleanup: () => {
				try {
					docker("rm", "-f", id);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			},
		};
	} catch (error) {
		try {
			if (container) {
				docker("rm", "-f", container);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		throw error;
	}
}

test("pins the exact self-contained helper recipe and parses as ESM", () => {
	expect(EXECUTION_CONTROLLER_HELPER_SHA256).toBe(
		createHash("sha256")
			.update(EXECUTION_CONTROLLER_HELPER_SOURCE)
			.digest("hex"),
	);
	const result = spawnSync(
		process.execPath,
		["--input-type=module", "--check"],
		{
			input: EXECUTION_CONTROLLER_HELPER_SOURCE,
			encoding: "utf8",
		},
	);
	expect(result.status, result.stderr).toBe(0);
});

describe.skipIf(!enabled)(
	"local Linux controller only (not hosted/provider evidence)",
	() => {
		test("installs only the pinned root controller and probes live generated identities", () => {
			const f = fixture();
			try {
				const receipt = f.install();
				expect(receipt).toMatchObject({
					state: "controller-ready",
					noAgent: true,
					recipeSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
					runtimeCapabilities: capabilities,
				});
				expect(receipt.rootBootId).toMatch(/^[a-f0-9-]{36}$/);
				expect(receipt.controllerInstanceId).toMatch(/^[a-f0-9-]{36}$/);
				expect(receipt.rootBootId).not.toBe(receipt.controllerInstanceId);
				expect(
					f.exec(
						"stat",
						"-c",
						"%u:%g:%a",
						BASE,
						BASE + "/controller.mjs",
						BASE + "/state.json",
						BASE + "/control.sock",
					),
				).toBe("0:0:500\n0:0:400\n0:0:400\n0:0:600");
				expect(
					f.exec(
						"node",
						"-e",
						`console.log(JSON.stringify(require('fs').readdirSync('${BASE}').sort()))`,
					),
				).toBe(
					JSON.stringify(
						[
							"challenge-" + receipt.challenge,
							"control.sock",
							"controller.mjs",
							"intent.json",
							"state.json",
						].sort(),
					),
				);
				const next = f.request("observe", f.observeInput(receipt));
				expect(next).toMatchObject({
					pid: receipt.pid,
					processStart: receipt.processStart,
					rootBootId: receipt.rootBootId,
					controllerInstanceId: receipt.controllerInstanceId,
					absoluteDeadline: receipt.absoluteDeadline,
				});
				f.exec(
					"node",
					"-e",
					"const fs=require('fs');for(const p of ['/run/ploy/private-profiles','/run/ploy/controls','/var/lib/ploy/agent-state'])if(fs.existsSync(p))process.exit(1)",
				);
			} finally {
				f.cleanup();
			}
		}, 30000);

		test("UID 10001 cannot alter helper/state/ancestors, connect IPC, or kill root", () => {
			const f = fixture();
			try {
				const receipt = f.install();
				const code = `const fs=require('fs'),net=require('net');let denied=0;const attempt=f=>{try{f();process.exit(41)}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e;denied++}};if(process.getuid()!==10001)process.exit(42);for(const name of ['controller.mjs','state.json','intent.json','control.sock']){const p='${BASE}/'+name;attempt(()=>fs.writeFileSync(p,'bad'));attempt(()=>fs.chmodSync(p,0o600));attempt(()=>fs.unlinkSync(p));attempt(()=>fs.renameSync(p,p+'.new'))}attempt(()=>fs.renameSync('${BASE}','${BASE}.new'));attempt(()=>fs.symlinkSync('/tmp','${BASE}/alias'));attempt(()=>process.kill(${receipt.pid},'SIGKILL'));const s=net.createConnection('${BASE}/control.sock');s.on('connect',()=>process.exit(43));s.on('error',e=>{if(!['EACCES','EPERM'].includes(e.code))throw e;console.log(denied+1)});`;
				expect(
					docker("exec", "--user=10001:10001", f.id, "node", "-e", code),
				).toBe("20");
				expect(f.request("observe", f.observeInput(receipt)).pid).toBe(
					receipt.pid,
				);
			} finally {
				f.cleanup();
			}
		}, 30000);

		test("rejects stale/replayed challenges, mismatched identities/tuple/hash and renewal", () => {
			const f = fixture();
			try {
				const receipt = f.install();
				const originalState = f.exec("cat", BASE + "/state.json");
				const request = f.observeInput(receipt);
				f.request("observe", request);
				f.reject("observe", request);
				f.reject("observe", {
					...f.observeInput(receipt),
					challengeIssuedAt: Date.now() - 6000,
				});
				for (const [key, value] of Object.entries({
					rootBootId: "caller-boot",
					controllerInstanceId: "caller-instance",
					allocationId: "other",
					attemptId: "other",
					physicalId: "other",
					recipeSha256: "f".repeat(64),
					absoluteDeadline: receipt.absoluteDeadline + 10000,
				})) {
					f.reject("observe", { ...f.observeInput(receipt), [key]: value });
				}
				f.reject("install", { ...f.assignment(), ...f.challenge() });
				f.reject("install", {
					...f.assignment(),
					...f.challenge(),
					rootBootId: "caller-boot",
					controllerInstanceId: "caller-instance",
				});
				expect(f.exec("cat", BASE + "/state.json")).toBe(originalState);
				expect(f.request("observe", f.observeInput(receipt)).pid).toBe(
					receipt.pid,
				);
			} finally {
				f.cleanup();
			}
		}, 40000);

		test("bounded strict stdin admits no arbitrary command, path, URL, UID or script", () => {
			const f = fixture();
			try {
				for (const extra of [
					{ command: "id" },
					{ path: "/tmp/x" },
					{ url: "https://invalid" },
					{ script: "process.exit()" },
					{ uid: 0 },
					{ files: [] },
				]) {
					f.reject("install", {
						...f.assignment(),
						...f.challenge(),
						...extra,
					});
				}
				for (const value of ["x".repeat(16385), "{", "null", "[]"]) {
					f.reject("install", value);
				}
				f.reject("install", { ...f.assignment(), ...f.challenge() }, [
					"/tmp/not-input",
				]);
				f.reject("resume", {});
				f.reject("serve", {});
				f.exec(
					"node",
					"-e",
					`if(require('fs').existsSync('${BASE}'))process.exit(1)`,
				);
			} finally {
				f.cleanup();
			}
		}, 40000);

		test("never reuses preexisting directories, files, symlinks or unsafe parents", () => {
			const setups = [
				`fs.mkdirSync('/run/ploy');fs.writeFileSync('${BASE}','sentinel')`,
				`fs.mkdirSync('/run/ploy');fs.symlinkSync('/tmp','${BASE}')`,
				`fs.mkdirSync('${BASE}',{recursive:true});fs.writeFileSync('${BASE}/controller.mjs','sentinel')`,
				`fs.mkdirSync('${BASE}',{recursive:true});fs.symlinkSync('/tmp','${BASE}/state.json')`,
				`fs.mkdirSync('${BASE}',{recursive:true});fs.symlinkSync('/tmp','${BASE}/control.sock')`,
				`fs.symlinkSync('/tmp','/run/ploy')`,
				`fs.mkdirSync('/run/ploy',{mode:0o777});fs.chmodSync('/run/ploy',0o777)`,
				`fs.mkdirSync('/run/ploy');fs.chownSync('/run/ploy',10001,10001)`,
			];
			for (const setup of setups) {
				const f = fixture();
				try {
					f.exec("node", "-e", "const fs=require('fs');" + setup);
					f.reject("install", { ...f.assignment(), ...f.challenge() });
					f.exec(
						"node",
						"-e",
						`const fs=require('fs');if(fs.existsSync('${BASE}/intent.json'))process.exit(1)`,
					);
				} finally {
					f.cleanup();
				}
			}
		}, 60000);

		test("dead controller and unknown observation cannot reinstall, restart or rebind", () => {
			const f = fixture();
			try {
				f.reject("observe", {
					...f.assignment(),
					...f.challenge(),
					rootBootId: "missing",
					controllerInstanceId: "missing",
				});
				const receipt = f.install();
				f.exec("node", "-e", `process.kill(${receipt.pid},'SIGKILL')`);
				f.reject("observe", f.observeInput(receipt));
				f.reject("install", { ...f.assignment(), ...f.challenge() });
				expect(() =>
					f.exec("node", BASE + "/controller.mjs", "serve"),
				).toThrow();
				const state = JSON.parse(
					f.exec("cat", BASE + "/state.json"),
				) as Receipt;
				expect(state.pid).toBe(receipt.pid);
				expect(state.controllerInstanceId).toBe(receipt.controllerInstanceId);
			} finally {
				f.cleanup();
			}
		}, 30000);

		test("absolute deadline expires without observers and cannot be renewed", async () => {
			const f = fixture();
			try {
				f.reject("install", { ...f.assignment(-1), ...f.challenge() });
				const receipt = f.install(4000);
				await new Promise((resolve) =>
					setTimeout(
						resolve,
						Math.max(0, receipt.absoluteDeadline - Date.now() + 200),
					),
				);
				f.reject("observe", f.observeInput(receipt));
				f.reject("install", { ...f.assignment(), ...f.challenge() });
				f.exec(
					"node",
					"-e",
					`const fs=require('fs');try{const s=fs.readFileSync('/proc/${receipt.pid}/status','utf8');if(!/^State:\\s+Z/m.test(s))process.exit(1)}catch(e){if(e.code!=='ENOENT')throw e}`,
				);
			} finally {
				f.cleanup();
			}
		}, 30000);

		test("requires a clean no-agent UID target before admission", () => {
			const f = fixture();
			try {
				f.exec(
					"sh",
					"-c",
					"setpriv --reuid=10001 --regid=10001 --clear-groups node -e 'setInterval(()=>{},1000)' >/dev/null 2>&1 &",
				);
				f.exec(
					"node",
					"-e",
					"const fs=require('fs');if(!fs.readdirSync('/proc').some(p=>{try{return /^Uid:\\s+10001\\s/m.test(fs.readFileSync('/proc/'+p+'/status','utf8'))}catch{return false}}))process.exit(1)",
				);
				f.reject("install", { ...f.assignment(), ...f.challenge() });
				f.exec(
					"node",
					"-e",
					`if(require('fs').existsSync('${BASE}'))process.exit(1)`,
				);
			} finally {
				f.cleanup();
			}
		}, 30000);
	},
);

describe.skipIf(!enabled)(
	"controller assignment and canonical boundary",
	() => {
		test("pins actual private namespace, org/project, epoch, runner boot and assigned hash", () => {
			const f = fixture();
			try {
				const receipt = f.install();
				for (const patch of [
					{ organizationId: "other" },
					{ projectId: "other" },
					{ epoch: 2 },
					{ bootId: "other" },
					{ scopeHash: "b".repeat(64) },
					{ physicalId: "legacy-public" },
				]) {
					f.reject("observe", { ...f.observeInput(receipt), ...patch });
				}
				expect(f.request("observe", f.observeInput(receipt)).rootBootId).toBe(
					receipt.rootBootId,
				);
			} finally {
				f.cleanup();
			}
		}, 30000);
		test("rejects duplicate JSON fields and dirty persisted actor state before admission", () => {
			const f = fixture();
			try {
				const input = { ...f.assignment(), ...f.challenge() };
				const duplicate = JSON.stringify(input).replace(
					'"epoch":1',
					'"epoch":1,"epoch":1',
				);
				f.reject("install", duplicate);
				f.exec("mkdir", "-p", "/var/lib/ploy/agent-state");
				f.reject("install", input);
				f.exec(
					"node",
					"-e",
					`if(require('fs').existsSync('${BASE}'))process.exit(1)`,
				);
			} finally {
				f.cleanup();
			}
		}, 30000);
	},
);
