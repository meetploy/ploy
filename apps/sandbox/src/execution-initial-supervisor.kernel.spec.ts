import { setImmediate } from "node:timers/promises";

import { describe, expect, it, afterEach } from "vitest";

import { executionInitialSupervisorSha256 } from "./execution-initial-supervisor.js";
import {
	kernelFixture,
	canonical,
	hash,
} from "./testing/execution-initial-supervisor.fixture.js";
// Synchronous Docker probes must release the worker loop so Vitest can drain IPC.
afterEach(async () => {
	await setImmediate();
});

const enabled =
	process.env.RUN_EXECUTION_INITIAL_SUPERVISOR_KERNEL_TESTS === "1";
describe.runIf(enabled)(
	"initial supervisor actual owned network-none Linux (synthetic, not provider proof)",
	() => {
		it("reserves SDK0700, installs Root0600, cleans staging, starts exact Root supervisor and UID10001 agent; observes after expiry", () => {
			const f = kernelFixture();
			try {
				const reserved = f.call("reserve");
				expect(reserved.phase).toBe("reserved");
				expect(reserved.sourceSha256).toBe(executionInitialSupervisorSha256);
				expect(f.invoke("reserve").status).not.toBe(0);
				expect(
					f.run(
						"const fs=require('node:fs'),s=fs.statSync('/home/user/.ploy-phantom-staging/'+" +
							JSON.stringify(f.request.stagingId) +
							");console.log([s.uid,s.gid,s.mode&511].join(':'))",
					),
				).toBe("1000:1000:448");
				f.stage();
				expect(f.invoke("install", {}, "10001").status).not.toBe(0);
				expect(f.invoke("install", {}, "10002").status).not.toBe(0);
				expect(f.call("install").phase).toBe("installed");
				expect(f.invoke("install").status).not.toBe(0);
				expect(
					f.run(
						"const fs=require('node:fs'),s=fs.statSync('/var/lib/phantom/task.json');console.log([s.uid,s.gid,s.mode&511].join(':'))",
					),
				).toBe("0:0:384");
				expect(
					f.run(
						"const fs=require('node:fs');console.log(fs.existsSync('/home/user/.ploy-phantom-staging/'+" +
							JSON.stringify(f.request.stagingId) +
							"))",
					),
				).toBe("false");
				expect(() =>
					f.run(
						"require('node:fs').readFileSync('/var/lib/phantom/task.json')",
						"10001",
					),
				).toThrow();
				const started = f.call("start");
				expect(started.phase).toBe("started");
				expect(started.process?.pid).toBe(started.process?.pgid);
				expect(f.invoke("start").status).not.toBe(0);
				f.run(
					"const fs=require('node:fs');const p='/var/lib/phantom/initial-runtime/intent.json',i=JSON.parse(fs.readFileSync(p));i.wall=0;i.mono=0;fs.writeFileSync(p,JSON.stringify(i));",
				);
				expect(f.call("observe").phase).toBe("started");
				expect(
					f.run(
						"const fs=require('node:fs');console.log(fs.readdirSync('/proc').filter(p=>/^\\d+$/.test(p)).some(p=>{try{return /^Uid:\\s+10001\\s/m.test(fs.readFileSync('/proc/'+p+'/status','utf8'))}catch{return false}}))",
					),
				).toBe("true");
			} finally {
				f.close();
			}
		}, 30000);
		for (const kind of [
			"symlink",
			"fifo",
			"tamper",
			"hardlink",
			"cleanup",
		] as const) {
			it(
				"refuses SDK " + kind + " without an install receipt",
				() => {
					const f = kernelFixture();
					try {
						f.call("reserve");
						const path =
							"/home/user/.ploy-phantom-staging/" +
							f.request.stagingId +
							"/0.json";
						if (kind === "symlink") {
							f.run(
								"require('node:fs').symlinkSync('/etc/passwd'," +
									JSON.stringify(path) +
									")",
								"1000",
							);
						} else if (kind === "fifo") {
							f.run(
								"require('node:child_process').execFileSync('mkfifo',[" +
									JSON.stringify(path) +
									"])",
								"1000",
							);
						} else {
							f.stage();
							if (kind === "tamper") {
								f.run(
									"require('node:fs').appendFileSync(" +
										JSON.stringify(path) +
										",'x')",
									"1000",
								);
							}
							if (kind === "hardlink") {
								f.run(
									"require('node:fs').linkSync(" +
										JSON.stringify(path) +
										"," +
										JSON.stringify(path + ".link") +
										")",
									"1000",
								);
							}
							if (kind === "cleanup") {
								f.run(
									"require('node:fs').writeFileSync(" +
										JSON.stringify(path + ".extra") +
										",'public')",
									"1000",
								);
							}
						}
						const r = f.invoke("install");
						expect(r.status).not.toBe(0);
						expect(r.stderr).toBe("EXECUTION_INITIAL_SUPERVISOR_UNKNOWN");
						expect(r.stdout).toBe("");
						expect(
							f.run(
								"console.log(require('node:fs').existsSync('/var/lib/phantom/initial-runtime/installed.json'))",
							),
						).toBe("false");
					} finally {
						f.close();
					}
				},
				30000,
			);
		}
		for (const kind of [
			"reboot",
			"rollback",
			"expired",
			"mono-expired",
		] as const) {
			it(
				"retains original cross-process budget: " + kind,
				() => {
					const f = kernelFixture();
					try {
						f.call("reserve");
						f.stage();
						f.run(
							"const fs=require('node:fs'),p='/var/lib/phantom/initial-runtime/intent.json',i=JSON.parse(fs.readFileSync(p));" +
								{
									reboot: "i.boot='not-this-boot';",
									rollback: "i.wall=Date.now()+5000;",
									expired: "i.wall-=31000;",
									"mono-expired": "i.mono-=31000;",
								}[kind] +
								"fs.writeFileSync(p,JSON.stringify(i));",
						);
						expect(f.invoke("install").status).not.toBe(0);
						expect(
							f.invoke("install", {
								startIssuedAt: Date.now(),
								startExpiresAt: Date.now() + 30000,
							}).status,
						).not.toBe(0);
					} finally {
						f.close();
					}
				},
				30000,
			);
		}
		it("never adopts PID reuse or a missing receipt and never retries a durable barrier", () => {
			const f = kernelFixture();
			try {
				f.call("reserve");
				f.stage();
				f.call("install");
				const s = f.call("start");
				expect(s.process).not.toBeNull();
				f.run(
					"const fs=require('node:fs'),p='/var/lib/phantom/initial-runtime/started.json',s=JSON.parse(fs.readFileSync(p));s.process.startTicks='1';fs.writeFileSync(p,JSON.stringify(s));",
				);
				expect(f.call("observe").phase).toBe("exited");
				f.run(
					"require('node:fs').unlinkSync('/var/lib/phantom/initial-runtime/started.json')",
				);
				expect(f.call("observe").phase).toBe("unknown");
				expect(f.invoke("start").status).not.toBe(0);
			} finally {
				f.close();
			}
		}, 30000);
	},
);

describe.runIf(enabled)(
	"initial supervisor independent precondition probes",
	() => {
		it("does not renew an expired original budget with a fresh helper call", () => {
			const f = kernelFixture();
			try {
				f.request.startExpiresAt = Date.now() + 1800;
				f.call("reserve");
				f.stage();
				f.run(
					"Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0," +
						Math.max(0, f.request.startExpiresAt - Date.now() + 50) +
						")",
				);
				expect(f.invoke("install").status).not.toBe(0);
				expect(f.call("observe").phase).toBe("reserved");
			} finally {
				f.close();
			}
		});
		for (const uid of ["10001", "10002"]) {
			it("refuses reserve with actual existing agent UID " + uid, () => {
				const f = kernelFixture();
				try {
					f.run(
						"const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{uid:" +
							uid +
							",gid:" +
							uid +
							",detached:true,stdio:'ignore'});c.unref()",
					);
					expect(f.invoke("reserve").status).not.toBe(0);
				} finally {
					f.close();
				}
			});
		}
		for (const kind of [
			"runtime",
			"inventory",
			"node-link",
			"root-argv",
		] as const) {
			it(
				"refuses altered protected recipe or prior normal runtime: " + kind,
				() => {
					const f = kernelFixture();
					try {
						if (kind === "runtime") {
							f.run(
								"require('node:fs').appendFileSync('/opt/phantom/runtime/index.mjs','//changed')",
							);
						}
						if (kind === "inventory") {
							f.run(
								"const fs=require('node:fs'),p='/var/lib/phantom/recipe-inventory.json',v=JSON.parse(fs.readFileSync(p));v.schemaVersion=2;fs.writeFileSync(p,JSON.stringify(v))",
							);
						}
						if (kind === "node-link") {
							f.run(
								"const fs=require('node:fs');fs.unlinkSync('/usr/local/bin/node');fs.copyFileSync('/opt/phantom/node-v24.14.0/bin/node','/usr/local/bin/node')",
							);
						}
						if (kind === "root-argv") {
							f.run(
								"const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)','/opt/phantom/runtime/index.mjs'],{detached:true,stdio:'ignore'});c.unref()",
							);
						}
						expect(f.invoke("reserve").status).not.toBe(0);
					} finally {
						f.close();
					}
				},
			);
		}
		for (const kind of [
			"endpoint",
			"agent",
			"uid",
			"env",
			"paused",
			"duplicate",
		] as const) {
			it("validates fixed essential normal config: " + kind, () => {
				const f = kernelFixture();
				try {
					const v = JSON.parse(f.config);
					if (kind === "endpoint") {
						v.apiUrl = "https://source.invalid";
					}
					if (kind === "agent") {
						v.agent.model = "DIFFERENT-MODEL";
					}
					if (kind === "uid") {
						v.uid = 10002;
					}
					if (kind === "env") {
						v.env = { TOKEN: "PUBLIC-NOT-SECRET" };
					}
					if (kind === "paused") {
						v.paused = true;
					}
					const b =
						kind === "duplicate"
							? canonical(v).replace('"uid":10001', '"uid":10001,"uid":10001')
							: canonical(v);
					f.request.configSha256 = hash(b);
					f.request.configByteLength = Buffer.byteLength(b);
					f.call("reserve");
					f.stage();
					f.run(
						"require('node:fs').writeFileSync('/home/user/.ploy-phantom-staging/'+" +
							JSON.stringify(f.request.stagingId) +
							"+'/0.json'," +
							JSON.stringify(b) +
							")",
						"1000",
					);
					expect(f.invoke("install").status).not.toBe(0);
				} finally {
					f.close();
				}
			});
		}
	},
);

it.runIf(enabled)(
	"rejects actual Node22 mislabeled as approved Node24.14",
	() => {
		const f = kernelFixture(true);
		try {
			expect(f.invoke("reserve").status).not.toBe(0);
		} finally {
			f.close();
		}
	},
);

it.runIf(enabled)(
	"accepts SDK0644 only inside SDK0700 stage and still installs Root0600",
	() => {
		const f = kernelFixture();
		try {
			f.call("reserve");
			f.stage();
			f.run(
				"require('node:fs').chmodSync('/home/user/.ploy-phantom-staging/'+" +
					JSON.stringify(f.request.stagingId) +
					"+'/0.json',0o644)",
				"1000",
			);
			expect(f.call("install").phase).toBe("installed");
		} finally {
			f.close();
		}
	},
);

function sdkIsolationTest() {
	const f = kernelFixture();
	try {
		f.call("reserve");
		f.stage();
		const path =
			"/home/user/.ploy-phantom-staging/" + f.request.stagingId + "/0.json";
		f.run(
			"require('node:fs').chmodSync(" + JSON.stringify(path) + ",0o644)",
			"1000",
		);
		for (const uid of ["10001", "10002"]) {
			expect(
				f.run(
					"try{require('node:fs').readFileSync(" +
						JSON.stringify(path) +
						");process.exitCode=2}catch(e){if(e.code!=='EACCES')throw e;console.log('denied')}",
					uid,
				),
			).toBe("denied");
		}
		expect(f.call("install").phase).toBe("installed");
		for (const uid of ["1000", "10001", "10002"]) {
			expect(
				f.run(
					"try{require('node:fs').readFileSync('/var/lib/phantom/task.json');process.exitCode=2}catch(e){if(e.code!=='EACCES')throw e;console.log('denied')}",
					uid,
				),
			).toBe("denied");
		}
	} finally {
		f.close();
	}
}
it.runIf(enabled)(
	"denies nonSDK stage traversal and all nonRoot config reads",
	sdkIsolationTest,
);
function sdkWritableTest() {
	const f = kernelFixture();
	try {
		f.call("reserve");
		f.stage();
		f.run(
			"require('node:fs').chmodSync('/home/user/.ploy-phantom-staging/'+" +
				JSON.stringify(f.request.stagingId) +
				"+'/0.json',0o666)",
			"1000",
		);
		expect(f.invoke("install").status).not.toBe(0);
	} finally {
		f.close();
	}
}
it.runIf(enabled)(
	"refuses group or other writable SDK source",
	sdkWritableTest,
);

function partialInstallObservationTest() {
	const f = kernelFixture();
	try {
		f.call("reserve");
		f.stage();
		f.run(
			"require('node:fs').writeFileSync('/home/user/.ploy-phantom-staging/'+" +
				JSON.stringify(f.request.stagingId) +
				"+'/extra','public')",
			"1000",
		);
		expect(f.invoke("install").status).not.toBe(0);
		const o = f.call("observe");
		expect(o.phase).toBe("unknown");
		expect(o.configSha256).toBe(f.request.configSha256);
		expect(f.invoke("start").status).not.toBe(0);
	} finally {
		f.close();
	}
}
it.runIf(enabled)(
	"observes partial unreceipted config as unknown, never reserved",
	partialInstallObservationTest,
);

function expiredStartedObservationTest() {
	const f = kernelFixture();
	try {
		f.request.startExpiresAt = Date.now() + 5000;
		f.call("reserve");
		f.stage();
		f.call("install");
		const started = f.call("start");
		const wait = String(
			Math.max(0, f.request.startExpiresAt - Date.now() + 50),
		);
		f.run(
			"Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0," + wait + ")",
		);
		const observed = f.call("observe");
		expect(observed.phase).toBe("started");
		expect(observed.process).toEqual(started.process);
		expect(f.invoke("start").status).not.toBe(0);
	} finally {
		f.close();
	}
}
it.runIf(enabled)(
	"observes actual started process after original deadline without renewing it",
	expiredStartedObservationTest,
);
