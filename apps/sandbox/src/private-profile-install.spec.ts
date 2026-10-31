import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import {
	PRIVATE_PROFILE_HELPER_SHA256,
	PRIVATE_PROFILE_HELPER_SOURCE,
} from "./private-profile-install.js";

const enabled = process.env.RUN_PRIVATE_PROFILE_KERNEL_TESTS === "1";
function docker(...args: string[]): string {
	return execFileSync("docker", args, {
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
		timeout: 30000,
	}).trim();
}
function fixture(expiresInMs = 30_000) {
	const dir = mkdtempSync(join(tmpdir(), "ploy-profile-kernel-"));
	const helper = join(dir, "helper.mjs");
	const input = join(dir, "input.json");
	writeFileSync(helper, PRIVATE_PROFILE_HELPER_SOURCE);
	writeFileSync(
		input,
		JSON.stringify({
			leaseId: "lease",
			profileId: "profile",
			sandboxId: "sandbox",
			scopeHash: "a".repeat(64),
			expiresAt: Date.now() + expiresInMs,
			files: [
				{
					name: "auth.json",
					contentBase64: Buffer.from("dummy-profile").toString("base64"),
				},
			],
		}),
	);
	const container = docker(
		"run",
		"-d",
		"--network",
		"none",
		"--pids-limit",
		"100",
		"--label",
		"ploy.test=private-profile-kernel",
		"node:22-bookworm-slim",
		"sleep",
		"60",
	);
	docker("cp", helper, container + ":/tmp/helper.mjs");
	docker("cp", input, container + ":/tmp/input.json");
	const exec = (...args: string[]) =>
		docker(
			"exec",
			container,
			...(args[0] === "kill"
				? ["sh", "-c", 'kill "$@"', "sh", ...args.slice(1)]
				: args),
		);
	const stageInput = (value: unknown) => {
		writeFileSync(input, JSON.stringify(value));
		docker("cp", input, container + ":/tmp/input.json");
	};
	return {
		container,
		stageInput,
		exec,
		install: () =>
			JSON.parse(
				exec("node", "/tmp/helper.mjs", "install", "/tmp/input.json"),
			) as {
				kernelProof: { kind: string; denied: string[] };
				watchdog: { pid: number; uid: number };
				expiresAt: number;
			},
		cleanup: () => {
			docker("rm", "-f", container);
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
describe.skipIf(!enabled)(
	"actual Linux kernel protected profile (Docker fixture, not hosted proof)",
	() => {
		test("enforces sealed ancestors, UID/NoNewPrivs, writable state, watchdog isolation and confirmed revoke", async () => {
			const f = fixture();
			let actor: ChildProcess | undefined;
			try {
				const receipt = f.install();
				expect(receipt.kernelProof.kind).toBe("linux-kernel-root-owned-file");
				expect(receipt.kernelProof.denied).toEqual([
					"write",
					"chmod",
					"unlink",
					"rename",
					"parentRename",
					"symlink",
				]);
				expect(receipt.watchdog.uid).toBe(0);
				expect(
					f.exec(
						"stat",
						"-c",
						"%u:%g:%a",
						"/run/ploy/private-profiles/profile/auth.json",
					),
				).toBe("0:10001:440");
				expect(
					f.exec(
						"stat",
						"-c",
						"%u:%g:%a",
						"/run/ploy/private-profiles/profile",
					),
				).toBe("0:10001:550");
				const killCode = `try{process.kill(${receipt.watchdog.pid},'SIGKILL');process.exit(1)}catch(e){if(e.code!=='EPERM')throw e}`;
				f.exec(
					"node",
					"/run/ploy/controls/lease.mjs",
					"run",
					"lease",
					"node",
					"-e",
					killCode,
				);
				actor = spawn(
					"docker",
					[
						"exec",
						f.container,
						"node",
						"/run/ploy/controls/lease.mjs",
						"run",
						"lease",
						"sh",
						"-c",
						"sleep 50 & wait",
					],
					{ stdio: "ignore" },
				);
				await new Promise<void>((resolve, reject) => {
					actor?.once("spawn", resolve);
					actor?.once("error", reject);
				});
				const stopped = JSON.parse(
					f.exec("node", "/run/ploy/controls/lease.mjs", "revoke", "lease"),
				) as Record<string, unknown>;
				expect(stopped).toMatchObject({
					stopped: true,
					descendantsStopped: true,
					profileRemoved: true,
					fenceInstalled: true,
					protectionKind: "root-owned-file",
				});
				expect(() =>
					f.exec(
						"node",
						"/run/ploy/controls/lease.mjs",
						"run",
						"lease",
						"true",
					),
				).toThrow();
				expect(() =>
					f.exec("test", "-e", "/run/ploy/private-profiles/profile/auth.json"),
				).toThrow();
			} finally {
				actor?.kill();
				f.cleanup();
			}
		}, 40_000);
		test("root watchdog expires without a control-plane timer", async () => {
			const f = fixture(6000);
			try {
				const receipt = f.install();
				await new Promise((resolve) =>
					setTimeout(
						resolve,
						Math.max(0, receipt.expiresAt - Date.now() + 1000),
					),
				);
				expect(() =>
					f.exec("test", "-e", "/run/ploy/private-profiles/profile/auth.json"),
				).toThrow();
				f.exec("test", "-f", "/run/ploy/fences/lease");
				expect(() =>
					f.exec(
						"node",
						"/run/ploy/controls/lease.mjs",
						"run",
						"lease",
						"true",
					),
				).toThrow();
			} finally {
				f.cleanup();
			}
		}, 20_000);
		test("refuses hostile ancestor symlinks before any agent runs", () => {
			const f = fixture();
			try {
				f.exec("sh", "-c", "mkdir /tmp/hostile; ln -s /tmp/hostile /run/ploy");
				expect(() => f.install()).toThrow();
				expect(() =>
					f.exec("test", "-e", "/tmp/hostile/private-profiles"),
				).toThrow();
			} finally {
				f.cleanup();
			}
		}, 20_000);
		test("Docker readonly mount is a separate accurately labeled backend proof", () => {
			const dir = mkdtempSync(join(tmpdir(), "ploy-profile-ro-"));
			try {
				const file = join(dir, "auth.json");
				writeFileSync(file, "dummy-readonly-profile", { mode: 0o444 });
				const code =
					"const fs=require('fs');if(fs.readFileSync('/profile/auth.json','utf8')!=='dummy-readonly-profile')process.exit(1);for(const f of [()=>fs.writeFileSync('/profile/auth.json','x'),()=>fs.unlinkSync('/profile/auth.json'),()=>fs.renameSync('/profile/auth.json','/profile/new')]){try{f();process.exit(2)}catch(e){if(!['EROFS','EACCES','EPERM'].includes(e.code))throw e}}";
				docker(
					"run",
					"--rm",
					"--network",
					"none",
					"--user",
					"10001:10001",
					"--cap-drop",
					"ALL",
					"--security-opt",
					"no-new-privileges",
					"--mount",
					"type=bind,src=" + file + ",dst=/profile/auth.json,readonly",
					"node:22-bookworm-slim",
					"node",
					"-e",
					code,
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 20_000);
	},
);
test("kernel helper source is content addressed, not a manual verified boolean", () => {
	expect(PRIVATE_PROFILE_HELPER_SHA256).toMatch(/^[a-f0-9]{64}$/);
	expect(PRIVATE_PROFILE_HELPER_SOURCE).not.toContain("dummy-profile");
});
test.skipIf(!enabled)(
	"re-arms a lost root watchdog on resume without extending the absolute deadline or starting an actor",
	() => {
		const f = fixture();
		try {
			const initial = f.install();
			f.exec("kill", "-KILL", String(initial.watchdog.pid));
			expect(() =>
				f.exec("node", "/run/ploy/controls/lease.mjs", "run", "lease", "true"),
			).toThrow();
			const resumed = JSON.parse(
				f.exec("node", "/run/ploy/controls/lease.mjs", "resume", "lease"),
			) as { expiresAt: number; watchdog: { pid: number } };
			expect(resumed.expiresAt).toBe(initial.expiresAt);
			expect(resumed.watchdog.pid).not.toBe(initial.watchdog.pid);
			f.exec("node", "/run/ploy/controls/lease.mjs", "run", "lease", "true");
		} finally {
			f.cleanup();
		}
	},
	20_000,
);
test.skipIf(!enabled)(
	"a VM cannot install a second idle lease into the same actor UID",
	() => {
		const f = fixture();
		try {
			f.install();
			f.stageInput({
				leaseId: "other-lease",
				profileId: "other-profile",
				sandboxId: "sandbox",
				scopeHash: "b".repeat(64),
				expiresAt: Date.now() + 20000,
				files: [
					{
						name: "auth.json",
						contentBase64: Buffer.from("dummy-other-profile").toString(
							"base64",
						),
					},
				],
			});
			expect(() => f.install()).toThrow();
			expect(() =>
				f.exec(
					"test",
					"-e",
					"/run/ploy/private-profiles/other-profile/auth.json",
				),
			).toThrow();
		} finally {
			f.cleanup();
		}
	},
	20_000,
);
test.skipIf(!enabled)(
	"an actor cannot preplant or rewrite privileged process bookkeeping",
	() => {
		const f = fixture();
		try {
			f.install();
			f.exec(
				"node",
				"/run/ploy/controls/lease.mjs",
				"run",
				"lease",
				"node",
				"-e",
				"const fs=require('fs');try{fs.mkdirSync('/tmp/ploy-proc',{recursive:true,mode:0o777});fs.writeFileSync('/tmp/ploy-proc/run.sh','untrusted-control',{flag:'wx'});process.exit(42)}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e}",
			);
		} finally {
			f.cleanup();
		}
	},
	20_000,
);
test.skipIf(!enabled)(
	"the platform controller can write bookkeeping while the actor cannot",
	() => {
		const f = fixture();
		try {
			f.stageInput({
				leaseId: "lease",
				profileId: "profile",
				sandboxId: "sandbox",
				scopeHash: "a".repeat(64),
				expiresAt: Date.now() + 20000,
				controlUid: 1000,
				controlGid: 1000,
				files: [
					{
						name: "auth.json",
						contentBase64: Buffer.from("dummy-controller-profile").toString(
							"base64",
						),
					},
				],
			});
			f.install();
			docker(
				"exec",
				"--user",
				"1000:1000",
				f.container,
				"node",
				"-e",
				"require('fs').writeFileSync('/tmp/ploy-proc/controller','trusted-control')",
			);
			expect(f.exec("stat", "-c", "%u:%g:%a", "/tmp/ploy-proc")).toBe(
				"1000:1000:700",
			);
			f.exec(
				"node",
				"/run/ploy/controls/lease.mjs",
				"run",
				"lease",
				"node",
				"-e",
				"try{require('fs').writeFileSync('/tmp/ploy-proc/controller','untrusted');process.exit(42)}catch(e){if(e.code!=='EACCES')throw e}",
			);
		} finally {
			f.cleanup();
		}
	},
	20_000,
);
