import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test, afterEach } from "vitest";

import { executionSignedBytes } from "@meetploy/sandbox-core";

import {
	EXECUTION_GUEST_BOOTSTRAP_SOURCE,
	EXECUTION_GUEST_BOOTSTRAP_SHA256,
} from "./execution-guest-bootstrap.js";
import { EXECUTION_GUEST_JOURNAL_SOURCE } from "./execution-guest-journal.js";

const base = "/run/ploy/execution-controller";
const enabled = process.env.RUN_EXECUTION_GUEST_KERNEL_TESTS === "1";
const runtime = String.raw`import fs from 'node:fs';import net from 'node:net';fs.readFileSync(3);fs.closeSync(3);const socket=new net.Socket({fd:4,readable:true,writable:true});let text='';socket.on('data',c=>{text+=c;if(text.includes('\n'))socket.write('PUBLIC-SYNTHETIC-AFTER-START\n')});setInterval(()=>{},1000);`;
const runtimeSha = createHash("sha256").update(runtime).digest("hex");
const driver = String.raw`
import fs from 'node:fs';import net from 'node:net';import {createHash,randomUUID} from 'node:crypto';import {RootGuestBootstrap} from './guest-bootstrap.mjs';
const base='/run/ploy/execution-controller',now=Date.now(),start=fs.readFileSync('/proc/self/stat','utf8').split(') ')[1].split(' ')[19];
const fixture=JSON.parse(fs.readFileSync(base+'/fixture.json','utf8'));
const controller={organizationId:'org',projectId:'project',allocationId:'allocation',attemptId:'attempt',epoch:2,bootId:'runner-boot',physicalId:'_ploy:private-execution:v2:physical',scopeHash:'a'.repeat(64),recipeSha256:createHash('sha256').update(fs.readFileSync(base+'/controller.mjs')).digest('hex'),absoluteDeadline:now+90000,rootBootId:randomUUID(),controllerInstanceId:randomUUID(),pid:process.pid,processStart:start};
fs.writeFileSync(base+'/state.json',JSON.stringify(controller),{flag:'wx',mode:0o400});
const actor={tenantId:'tenant',taskId:'task',attemptId:'attempt',epoch:2,bootId:'runner-boot',conversationId:'conversation',savedSessionIdHash:'7'.repeat(64),executionExpiresAt:controller.absoluteDeadline};
const expected={journal:{controller,applicationRuntimeSha256:fixture.runtimeSha,bootstrapSha256:fixture.bootstrapSha},actor,apiOrigin:'https://127.0.0.1:1'};
const config={version:1,authorityClass:'root-control-only-config',apiOrigin:expected.apiOrigin,token:'PUBLIC-SYNTHETIC-METADATA-NO-PROVIDER',binding:{...actor,applicationRuntimeSha256:fixture.runtimeSha,trust:{}}};
let kernel;try{kernel=new RootGuestBootstrap(JSON.stringify(expected))}catch(e){fs.writeFileSync(base+'/fixture-error',String(e.stack));throw e}const handles=new Map();let count=0,hint='';
const server=net.createServer({allowHalfOpen:true},socket=>{let text='';socket.on('data',c=>text+=c);socket.on('end',async()=>{try{const r=JSON.parse(text);let result;if(r.mode==='prepare'||r.mode==='reserve'){const cfg={...config,...(r.patch??{})},bytes=r.corrupt?Buffer.from('wrong'):fs.readFileSync(base+'/fixture-runtime.mjs'),privateConfig=Buffer.from(JSON.stringify(cfg));const descriptor=r.getterDescriptor?{get toString(){throw Error('GETTER_EXECUTED')}}:JSON.stringify(r.descriptor);let h;const fsync=fs.fsyncSync;if(r.failReserve)fs.fsyncSync=()=>{throw Error('SYNTHETIC_RESERVATION_FSYNC_FAILURE')};try{h=r.mode==='reserve'?kernel.reserveBootstrap(descriptor,bytes,privateConfig):kernel.prepare(descriptor,bytes,privateConfig)}finally{fs.fsyncSync=fsync;} if(r.mutate){bytes.fill(0);privateConfig.fill(0);} const id=String(++count);handles.set(id,h);result={handle:id}}else if(r.mode==='cancel'){kernel.cancelReserved(handles.get(r.handle));result={ok:true}}else if(r.mode==='dispatch'){const h=r.foreign?{}:r.serialized?JSON.parse(JSON.stringify(handles.get(r.handle))):handles.get(r.handle),mkdir=fs.mkdirSync,wall=Date.now;if(r.rollback)Date.now=()=>wall()-1000;if(r.failDispatch)fs.mkdirSync=()=>{throw Error('SYNTHETIC_FIRST_SINK_FAILURE')};try{kernel.dispatchReserved(h);result={ok:true}}finally{fs.mkdirSync=mkdir;Date.now=wall;}}else if(r.mode==='spawn'){result=await kernel.spawnPaused(handles.get(r.handle))}else if(r.mode==='observe'){result=kernel.observe(handles.get(r.handle))}else if(r.mode==='start'){await kernel.releaseStart(handles.get(r.handle),Buffer.from(r.frame,'base64'));kernel.parentChannel(handles.get(r.handle)).on('data',x=>hint+=x);result={ok:true}}else if(r.mode==='hint'){result={hint}}else if(r.mode==='stop'){await kernel.stop(handles.get(r.handle));result={ok:true}}else throw Error('unsupported');socket.end(JSON.stringify({ok:true,result}));}catch(e){socket.end(JSON.stringify({ok:false,error:String(e.cause?.stack??e.stack??e.message)}));}})});
server.listen(base+'/fixture.sock',()=>{fs.chmodSync(base+'/fixture.sock',0o600);fs.writeFileSync(base+'/fixture-ready','ready',{flag:'wx',mode:0o400})});
`;
function docker(...args: string[]) {
	return execFileSync("docker", args, {
		encoding: "utf8",
		timeout: 20000,
		maxBuffer: 65536,
	}).trim();
}
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "ploy-guest-bootstrap-"));
	let id: string | undefined;
	try {
		const files = {
			"guest-journal.mjs": EXECUTION_GUEST_JOURNAL_SOURCE,
			"guest-bootstrap.mjs": EXECUTION_GUEST_BOOTSTRAP_SOURCE,
			"controller.mjs": driver,
			"fixture-runtime.mjs": runtime,
			"fixture.json": JSON.stringify({
				runtimeSha,
				bootstrapSha: EXECUTION_GUEST_BOOTSTRAP_SHA256,
			}),
		};
		for (const [name, bytes] of Object.entries(files)) {
			writeFileSync(join(dir, name), bytes, { mode: 0o400 });
		}
		id = docker(
			"run",
			"--rm",
			"--pull=never",
			"-d",
			"--network=none",
			"--memory=384m",
			"--pids-limit=64",
			"--cap-add=SYS_PTRACE",
			"--label=suneiro.owner=forge-guest-bootstrap",
			"--label=ploy.test=execution-guest-bootstrap",
			"node:22-bookworm-slim",
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		const container = id,
			exec = (...args: string[]) => docker("exec", container, ...args);
		exec("mkdir", "-p", "-m", "700", base);
		exec("chmod", "755", "/run/ploy");
		for (const name of Object.keys(files)) {
			docker("cp", join(dir, name), `${container}:${base}/${name}`);
			exec("chown", "0:0", `${base}/${name}`);
			exec("chmod", "400", `${base}/${name}`);
		}
		exec("node", "--check", `${base}/guest-bootstrap.mjs`);
		docker("exec", "-d", container, "node", `${base}/controller.mjs`, "serve");
		exec(
			"node",
			"--input-type=module",
			"-e",
			`import fs from 'node:fs';const end=Date.now()+3000;while(!fs.existsSync('${base}/fixture-ready')){if(fs.existsSync('${base}/fixture-error'))throw Error(fs.readFileSync('${base}/fixture-error','utf8'));if(Date.now()>end)throw Error('fixture not ready');await new Promise(r=>setTimeout(r,10))}`,
		);
		const call = (value: unknown) =>
			JSON.parse(
				exec(
					"node",
					"--input-type=module",
					"-e",
					`import net from 'node:net';const socket=net.createConnection('${base}/fixture.sock');let out='';socket.on('data',x=>out+=x);socket.on('end',()=>process.stdout.write(out));socket.end(Buffer.from(process.argv[1],'base64').toString())`,
					Buffer.from(JSON.stringify(value)).toString("base64"),
				),
			);
		const close = () => {
			try {
				docker("stop", "--time=1", container);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		};
		return { id: container, exec, call, close };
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
function descriptor() {
	return {
		action: "bootstrap-pinned",
		index: null,
		requestHash: "b".repeat(64),
		executionAssertionHash: "c".repeat(64),
		assertionNonceHash: "d".repeat(64),
		idempotencyHash: "e".repeat(64),
		expectedStageReceiptId: "installed-controller",
	};
}
function pinnedProgram() {
	expect(
		createHash("sha256").update(EXECUTION_GUEST_BOOTSTRAP_SOURCE).digest("hex"),
	).toBe(EXECUTION_GUEST_BOOTSTRAP_SHA256);
	expect(EXECUTION_GUEST_BOOTSTRAP_SOURCE).not.toContain("createServer");
}
async function kernelOrdering() {
	const f = fixture();
	try {
		const prepared = f.call({ mode: "prepare", descriptor: descriptor() });
		expect(prepared.ok).toBe(true);
		const handle = prepared.result.handle,
			spawned = f.call({ mode: "spawn", handle });
		expect(spawned, spawned.error).toMatchObject({ ok: true });
		expect(spawned.result).toMatchObject({
			phase: "awaiting-start",
			uid: 10001,
			gid: 10001,
			actorCount: 1,
			noNewPrivs: true,
			allCapabilitiesZero: true,
		});
		const record = JSON.parse(
			f.exec(
				"node",
				"-e",
				`process.stdout.write(require('node:fs').readFileSync('${base}/guest-private/runtime-pid.json'))`,
			),
		);
		expect(record).toMatchObject({
			pid: spawned.result.pid,
			processStart: spawned.result.processStart,
			entry: "/opt/ploy/application/paused.mjs",
			mode: "control-only",
		});
		expect(f.call({ mode: "hint" }).result.hint).toBe("");
		const frame = Buffer.concat([
			executionSignedBytes({
				version: 1,
				authorityClass: "root-control-only-start",
				applicationRuntimeSha256: runtimeSha,
				configSha256: spawned.result.configSha256,
			}),
			Buffer.from("\n"),
		]);
		expect(
			f.call({ mode: "start", handle, frame: frame.toString("base64") }).ok,
		).toBe(true);
		let hint = "";
		for (let i = 0; i < 10 && !hint; i++) {
			hint = f.call({ mode: "hint" }).result.hint;
			if (!hint) {
				await new Promise((r) => setTimeout(r, 10));
			}
		}
		expect(hint).toBe("PUBLIC-SYNTHETIC-AFTER-START\n");
		expect(f.call({ mode: "stop", handle }).ok).toBe(true);
		expect(f.call({ mode: "prepare", descriptor: descriptor() }).ok).toBe(
			false,
		);
	} finally {
		f.close();
	}
}
function preflightDenials() {
	const f = fixture();
	try {
		expect(
			f.call({ mode: "prepare", descriptor: descriptor(), corrupt: true }).ok,
		).toBe(false);
		expect(
			f.call({
				mode: "prepare",
				descriptor: descriptor(),
				patch: { apiOrigin: "https://wrong.invalid" },
			}).ok,
		).toBe(false);
		expect(
			f.call({
				mode: "prepare",
				descriptor: descriptor(),
				patch: { provider: { apiKey: "PUBLIC-SYNTHETIC-NOT-A-KEY" } },
			}).ok,
		).toBe(false);
		expect(
			f.exec(
				"node",
				"-e",
				"process.stdout.write(String(require('node:fs').existsSync('/opt/ploy/application')))",
			),
		).toBe("false");
		expect(f.call({ mode: "prepare", descriptor: descriptor() }).ok).toBe(true);
	} finally {
		f.close();
	}
}
function wrongStartCannotClaim() {
	const f = fixture();
	try {
		const prepared = f.call({ mode: "prepare", descriptor: descriptor() }),
			handle = prepared.result.handle;
		expect(f.call({ mode: "spawn", handle }).ok).toBe(true);
		expect(
			f.call({
				mode: "start",
				handle,
				frame: Buffer.from("{}\n").toString("base64"),
			}).ok,
		).toBe(false);
		expect(f.call({ mode: "hint" }).result.hint).toBe("");
		expect(f.call({ mode: "stop", handle }).ok).toBe(true);
	} finally {
		f.close();
	}
}
test(
	"fixed guest bootstrap artifact is pinned and has no mounted server",
	pinnedProgram,
);
describe.runIf(enabled)("actual fixed-UID Root guest bootstrap", () => {
	test(
		"Root PID journal and read-only config precede START; child has no privileges",
		kernelOrdering,
	);
	test(
		"artifact, origin and provider-config mismatches deny before guest writes",
		preflightDenials,
	);
	test(
		"bad START fails closed without a child claim and still permits owned cleanup",
		wrongStartCannotClaim,
	);
});
function existingActorDeniesFreshBootstrap() {
	const f = fixture();
	try {
		docker(
			"exec",
			"-d",
			"--user=10001:10001",
			f.id,
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		expect(f.call({ mode: "prepare", descriptor: descriptor() }).ok).toBe(
			false,
		);
		expect(
			f.exec(
				"node",
				"-e",
				"process.stdout.write(String(require('node:fs').existsSync('/opt/ploy/application')))",
			),
		).toBe("false");
	} finally {
		f.close();
	}
}
function pidRecordCannotBeReplaced() {
	const f = fixture();
	try {
		const prepared = f.call({ mode: "prepare", descriptor: descriptor() }),
			handle = prepared.result.handle;
		expect(f.call({ mode: "spawn", handle }).ok).toBe(true);
		f.exec(
			"node",
			"-e",
			`const fs=require('node:fs'),p='${base}/guest-private/runtime-pid.json';fs.copyFileSync(p,'/tmp/fake-pid.json');fs.unlinkSync(p);fs.symlinkSync('/tmp/fake-pid.json',p)`,
		);
		expect(f.call({ mode: "observe", handle }).ok).toBe(false);
		expect(f.call({ mode: "stop", handle }).ok).toBe(true);
	} finally {
		f.close();
	}
}
function privateConfigurationNeverBecomesAnActorPath() {
	const f = fixture();
	try {
		const prepared = f.call({ mode: "prepare", descriptor: descriptor() }),
			handle = prepared.result.handle;
		const spawned = f.call({ mode: "spawn", handle });
		expect(spawned.ok).toBe(true);
		expect(
			docker(
				"exec",
				"--user=10001:10001",
				f.id,
				"node",
				"-e",
				`try{require('node:fs').readFileSync('${base}/guest-private/control-only.json');process.exit(1)}catch(e){if(e.code!=='EACCES'&&e.code!=='EPERM')throw e}`,
			),
		).toBe("");
		const entries = JSON.parse(
			f.exec(
				"node",
				"-e",
				"const fs=require('node:fs');process.stdout.write(JSON.stringify(['paused.mjs','runtime.mjs'].map(n=>{const s=fs.lstatSync('/opt/ploy/application/'+n);return{inode:String(s.ino),links:s.nlink,uid:s.uid,writable:s.mode&146}})))",
			),
		);
		expect(entries[0].inode).not.toBe(entries[1].inode);
		expect(
			entries.every(
				(e: { links: number; uid: number; writable: number }) =>
					e.links === 1 && e.uid === 0 && e.writable === 0,
			),
		).toBe(true);
		expect(f.call({ mode: "stop", handle }).ok).toBe(true);
	} finally {
		f.close();
	}
}
test.runIf(enabled)(
	"an existing UID10001 actor denies fresh bootstrap before writes",
	existingActorDeniesFreshBootstrap,
);
test.runIf(enabled)(
	"symlink replacement of the immutable PID record denies observation",
	pidRecordCannotBeReplaced,
);
test.runIf(enabled)(
	"private config is FD-only and identical runtime copies are immutable independent inodes",
	privateConfigurationNeverBecomesAnActorPath,
);
function existingAgentDeniesFreshBootstrap() {
	const f = fixture();
	try {
		docker(
			"exec",
			"-d",
			"--user=10002:10002",
			f.id,
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		expect(f.call({ mode: "prepare", descriptor: descriptor() }).ok).toBe(
			false,
		);
		expect(
			f.exec(
				"node",
				"-e",
				"console.log(require('node:fs').existsSync('/opt/ploy/application'))",
			),
		).toBe("false");
	} finally {
		f.close();
	}
}
function additionalAgentInvalidatesPhysicalObservation() {
	const f = fixture();
	try {
		const prepared = f.call({ mode: "prepare", descriptor: descriptor() }),
			handle = prepared.result.handle;
		expect(f.call({ mode: "spawn", handle }).ok).toBe(true);
		docker(
			"exec",
			"-d",
			"--user=10002:10002",
			f.id,
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		expect(f.call({ mode: "observe", handle }).ok).toBe(false);
		expect(f.call({ mode: "stop", handle }).ok).toBe(true);
	} finally {
		f.close();
	}
}
test.runIf(enabled)(
	"an existing UID10002 agent denies fresh bootstrap before writes",
	existingAgentDeniesFreshBootstrap,
);
test.runIf(enabled)(
	"an additional UID10002 agent invalidates the single-actor observation",
	additionalAgentInvalidatesPhysicalObservation,
);
function reservedBootstrapDefersEffects() {
	const f = fixture();
	try {
		const reserved = f.call({
			mode: "reserve",
			descriptor: descriptor(),
			mutate: true,
		});
		expect(reserved, reserved.error).toMatchObject({ ok: true });
		const handle = reserved.result.handle;
		const before = JSON.parse(
			f.exec(
				"node",
				"-e",
				`const fs=require('node:fs');console.log(JSON.stringify({application:fs.existsSync('/opt/ploy/application'),config:fs.existsSync('${base}/guest-private'),journal:fs.readdirSync('${base}/guest-journal/slots')}))`,
			),
		);
		expect(before).toMatchObject({ application: false, config: false });
		expect(before.journal).toHaveLength(1);
		expect(before.journal[0]).toMatch(/\.intent$/);
		expect(f.call({ mode: "spawn", handle }).ok).toBe(false);
		expect(f.call({ mode: "dispatch", handle }).ok).toBe(true);
		expect(
			f.exec(
				"node",
				"-e",
				`const fs=require('node:fs'),crypto=require('node:crypto');console.log(crypto.createHash('sha256').update(fs.readFileSync('/opt/ploy/application/paused.mjs')).digest('hex'))`,
			),
		).toBe(runtimeSha);
		expect(f.call({ mode: "spawn", handle }).ok).toBe(true);
		expect(f.call({ mode: "stop", handle }).ok).toBe(true);
	} finally {
		f.close();
	}
}
function reservedBootstrapRejectsForeignAndReplay() {
	const f = fixture();
	try {
		const reserved = f.call({ mode: "reserve", descriptor: descriptor() });
		expect(reserved, reserved.error).toMatchObject({ ok: true });
		const handle = reserved.result.handle;
		expect(f.call({ mode: "dispatch", handle, foreign: true }).ok).toBe(false);
		expect(f.call({ mode: "dispatch", handle, serialized: true }).ok).toBe(
			false,
		);
		expect(f.call({ mode: "dispatch", handle }).ok).toBe(true);
		expect(f.call({ mode: "dispatch", handle }).ok).toBe(false);
		expect(f.call({ mode: "reserve", descriptor: descriptor() }).ok).toBe(
			false,
		);
	} finally {
		f.close();
	}
}
function reservedBootstrapCannotRetryUncertainDispatch() {
	const f = fixture();
	try {
		const reserved = f.call({ mode: "reserve", descriptor: descriptor() });
		expect(reserved, reserved.error).toMatchObject({ ok: true });
		const handle = reserved.result.handle;
		expect(f.call({ mode: "dispatch", handle, failDispatch: true }).ok).toBe(
			false,
		);
		expect(f.call({ mode: "dispatch", handle }).ok).toBe(false);
		expect(
			JSON.parse(
				f.exec(
					"node",
					"-e",
					`console.log(JSON.stringify(require('node:fs').readdirSync('${base}/guest-journal/slots')))`,
				),
			).some((name: string) => name.endsWith(".dispatched")),
		).toBe(true);
		expect(
			f.exec(
				"node",
				"-e",
				"console.log(require('node:fs').existsSync('/opt/ploy/application'))",
			),
		).toBe("false");
	} finally {
		f.close();
	}
}
function reservedBootstrapRejectsRollbackAndGetter() {
	const f = fixture();
	try {
		const bad = f.call({
			mode: "reserve",
			descriptor: descriptor(),
			getterDescriptor: true,
		});
		expect(bad.ok).toBe(false);
		expect(bad.error).not.toContain("GETTER_EXECUTED");
		const reserved = f.call({ mode: "reserve", descriptor: descriptor() });
		expect(reserved, reserved.error).toMatchObject({ ok: true });
		const handle = reserved.result.handle;
		expect(f.call({ mode: "dispatch", handle, rollback: true }).ok).toBe(false);
		expect(f.call({ mode: "dispatch", handle }).ok).toBe(false);
		expect(
			f.exec(
				"node",
				"-e",
				"console.log(require('node:fs').existsSync('/opt/ploy/application'))",
			),
		).toBe("false");
	} finally {
		f.close();
	}
}

test.runIf(enabled)(
	"reservation persists only intent and copies private bytes before any fixed sink",
	reservedBootstrapDefersEffects,
);
test.runIf(enabled)(
	"reservation dispatch rejects foreign, serialized and replayed handles",
	reservedBootstrapRejectsForeignAndReplay,
);
test.runIf(enabled)(
	"a failed first sink consumes the reservation before uncertainty",
	reservedBootstrapCannotRetryUncertainDispatch,
);
test.runIf(enabled)(
	"reservation denies descriptor getters and permanently fences clock rollback",
	reservedBootstrapRejectsRollbackAndGetter,
);
function reservationCancellationLeavesAnUnadoptableIntent() {
	const f = fixture();
	try {
		const reserved = f.call({ mode: "reserve", descriptor: descriptor() });
		expect(reserved, reserved.error).toMatchObject({ ok: true });
		const handle = reserved.result.handle;
		expect(f.call({ mode: "cancel", handle }).ok).toBe(true);
		expect(f.call({ mode: "dispatch", handle }).ok).toBe(false);
		expect(f.call({ mode: "cancel", handle }).ok).toBe(false);
		expect(f.call({ mode: "reserve", descriptor: descriptor() }).ok).toBe(
			false,
		);
		expect(
			f.exec(
				"node",
				"-e",
				"console.log(require('node:fs').existsSync('/opt/ploy/application'))",
			),
		).toBe("false");
	} finally {
		f.close();
	}
}
function reservationFsyncFailureNeverCreatesADispatchOwner() {
	const f = fixture();
	try {
		expect(
			f.call({ mode: "reserve", descriptor: descriptor(), failReserve: true })
				.ok,
		).toBe(false);
		expect(f.call({ mode: "reserve", descriptor: descriptor() }).ok).toBe(
			false,
		);
		expect(f.call({ mode: "dispatch", handle: "1" }).ok).toBe(false);
		expect(
			f.exec(
				"node",
				"-e",
				"console.log(require('node:fs').existsSync('/opt/ploy/application'))",
			),
		).toBe("false");
	} finally {
		f.close();
	}
}

test.runIf(enabled)(
	"cancelling a reservation clears its private payload and never adopts its intent",
	reservationCancellationLeavesAnUnadoptableIntent,
);
test.runIf(enabled)(
	"reservation fsync failure cannot create or reconstruct a dispatch owner",
	reservationFsyncFailureNeverCreatesADispatchOwner,
);

afterEach(async () => {
	await new Promise<void>((resolve) => setImmediate(resolve));
});
function aNewActorInvalidatesReservedDispatch() {
	const f = fixture();
	try {
		const reserved = f.call({ mode: "reserve", descriptor: descriptor() });
		expect(reserved, reserved.error).toMatchObject({ ok: true });
		const handle = reserved.result.handle;
		docker(
			"exec",
			"-d",
			"--user=10002:10002",
			f.id,
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		expect(f.call({ mode: "dispatch", handle }).ok).toBe(false);
		expect(
			f.exec(
				"node",
				"-e",
				"console.log(require('node:fs').existsSync('/opt/ploy/application'))",
			),
		).toBe("false");
		const entries = JSON.parse(
			f.exec(
				"node",
				"-e",
				`console.log(JSON.stringify(require('node:fs').readdirSync('${base}/guest-journal/slots')))`,
			),
		);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatch(/\.intent$/);
	} finally {
		f.close();
	}
}

test.runIf(enabled)(
	"an actor appearing after reservation denies dispatch before any sink or barrier",
	aNewActorInvalidatesReservedDispatch,
);
