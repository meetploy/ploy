import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import {
	EXECUTION_GUEST_JOURNAL_SOURCE,
	EXECUTION_GUEST_JOURNAL_SHA256,
} from "./execution-guest-journal.js";

const enabled = process.env.RUN_EXECUTION_GUEST_KERNEL_TESTS === "1";
const base = "/run/ploy/execution-controller";
const driver = String.raw`
import fs from 'node:fs';
import net from 'node:net';
import {createHash,randomUUID} from 'node:crypto';
import {RootGuestJournal} from './journal.mjs';
const base='/run/ploy/execution-controller';
const start=fs.readFileSync('/proc/self/stat','utf8').split(') ')[1].split(' ')[19];
const realNow=Date.now;
const controller={organizationId:'org',projectId:'project',allocationId:'allocation',attemptId:'attempt',epoch:2,bootId:'runner-boot',physicalId:'_ploy:private-execution:v2:physical',scopeHash:'a'.repeat(64),recipeSha256:createHash('sha256').update(fs.readFileSync(base+'/controller.mjs')).digest('hex'),absoluteDeadline:Date.now()+90000,rootBootId:randomUUID(),controllerInstanceId:randomUUID(),pid:process.pid,processStart:start};
fs.writeFileSync(base+'/state.json',JSON.stringify(controller),{flag:'wx',mode:0o400});
const context={controller,applicationRuntimeSha256:'b'.repeat(64),bootstrapSha256:'c'.repeat(64)};
let journal;try{journal=new RootGuestJournal(context)}catch(e){fs.writeFileSync(base+'/fixture-error',String(e.cause?.stack??e.stack));throw e}let counter=0;
const handles=new Map();
const server=net.createServer({allowHalfOpen:true},socket=>{let text='';socket.on('data',c=>text+=c);socket.on('end',()=>{try{const r=JSON.parse(text);let result;if(r.mode==='reserve'){const h=journal.reserve(r.value);const id=String(++counter);handles.set(id,h);result={handle:id}}else if(r.mode==='dispatch'){journal.markDispatched(handles.get(r.handle));result={ok:true}}else if(r.mode==='commit'){journal.commit(handles.get(r.handle),r.receiptHash);result={ok:true}}else if(r.mode==='read'){result=journal.read(r.value)}else if(r.mode==='reopen'){journal=new RootGuestJournal(context);result={ok:true}}else if(r.mode==='expire'){Date.now=()=>controller.absoluteDeadline;result={ok:true}}else if(r.mode==='rewind'){const before=realNow();Date.now=()=>before-1000;result={ok:true}}else if(r.mode==='reset-clock'){Date.now=realNow;result={ok:true}}else if(r.mode==='context'){result=context}else throw Error('unknown');socket.end(JSON.stringify({ok:true,result}));}catch{socket.end(JSON.stringify({ok:false}));}})});
server.listen(base+'/fixture.sock',()=>{fs.chmodSync(base+'/fixture.sock',0o600);fs.writeFileSync(base+'/fixture-ready','ready',{flag:'wx',mode:0o400})});
`;
function docker(...args: string[]) {
	return execFileSync("docker", args, {
		encoding: "utf8",
		timeout: 15000,
		maxBuffer: 65536,
	}).trim();
}
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "ploy-guest-journal-"));
	let id: string | undefined;
	try {
		const module = join(dir, "journal.mjs"),
			entry = join(dir, "controller.mjs");
		writeFileSync(module, EXECUTION_GUEST_JOURNAL_SOURCE, { mode: 0o400 });
		writeFileSync(entry, driver, { mode: 0o400 });
		id = docker(
			"run",
			"--rm",
			"--pull=never",
			"-d",
			"--network=none",
			"--memory=256m",
			"--pids-limit=64",
			"--label=suneiro.owner=forge-guest-journal",
			"--label=ploy.test=execution-guest-journal",
			"node:22-bookworm-slim",
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		const container = id;
		const exec = (...args: string[]) => docker("exec", container, ...args);
		exec("mkdir", "-p", "-m", "700", base);
		exec("chmod", "755", "/run/ploy");
		docker("cp", module, `${container}:${base}/journal.mjs`);
		docker("cp", entry, `${container}:${base}/controller.mjs`);
		exec("chown", "0:0", `${base}/journal.mjs`, `${base}/controller.mjs`);
		exec("chmod", "400", `${base}/journal.mjs`, `${base}/controller.mjs`);
		exec("node", "--check", `${base}/journal.mjs`);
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
					`import net from 'node:net';const socket=net.createConnection('${base}/fixture.sock');let out='';socket.on('data',c=>out+=c);socket.on('end',()=>process.stdout.write(out));socket.end(Buffer.from(process.argv[1],'base64').toString());`,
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
function intent(
	action = "bootstrap-pinned",
	index: number | null = null,
	nonce = "d",
) {
	return {
		action,
		index,
		requestHash: "e".repeat(64),
		assertionNonceHash: nonce.repeat(64),
		executionAssertionHash: "7".repeat(64),
		idempotencyHash: "f".repeat(64),
		expectedStageReceiptId: "initial-stage",
	};
}
function pinnedModule() {
	expect(
		createHash("sha256").update(EXECUTION_GUEST_JOURNAL_SOURCE).digest("hex"),
	).toBe(EXECUTION_GUEST_JOURNAL_SHA256);
	expect(EXECUTION_GUEST_JOURNAL_SOURCE).not.toContain("node:child_process");
	expect(EXECUTION_GUEST_JOURNAL_SOURCE).not.toContain("createServer");
}
function exclusiveBarrier() {
	const f = fixture();
	try {
		const a = f.call({ mode: "reserve", value: intent() });
		expect(a.ok).toBe(true);
		expect(
			f.call({
				mode: "read",
				value: { action: "bootstrap-pinned", index: null },
			}).result.state,
		).toBe("intent");
		expect(f.call({ mode: "dispatch", handle: a.result.handle }).ok).toBe(true);
		expect(
			f.call({
				mode: "read",
				value: { action: "bootstrap-pinned", index: null },
			}).result.state,
		).toBe("dispatched");
		expect(
			f.call({
				mode: "commit",
				handle: a.result.handle,
				receiptHash: "1".repeat(64),
			}).ok,
		).toBe(true);
		expect(
			f.call({
				mode: "read",
				value: { action: "bootstrap-pinned", index: null },
			}).result,
		).toMatchObject({ state: "committed", receiptHash: "1".repeat(64) });
		expect(f.call({ mode: "reserve", value: intent() }).ok).toBe(false);
		expect(f.call({ mode: "dispatch", handle: a.result.handle }).ok).toBe(
			false,
		);
	} finally {
		f.close();
	}
}
function noReconstruction() {
	const f = fixture();
	try {
		const a = f.call({ mode: "reserve", value: intent() });
		expect(f.call({ mode: "dispatch", handle: a.result.handle }).ok).toBe(true);
		expect(f.call({ mode: "reopen" }).ok).toBe(true);
		expect(
			f.call({
				mode: "commit",
				handle: a.result.handle,
				receiptHash: "1".repeat(64),
			}).ok,
		).toBe(false);
		expect(
			f.call({
				mode: "reserve",
				value: { ...intent(), assertionNonceHash: "2".repeat(64) },
			}).ok,
		).toBe(false);
		expect(
			f.call({
				mode: "read",
				value: { action: "bootstrap-pinned", index: null },
			}).result.state,
		).toBe("dispatched");
	} finally {
		f.close();
	}
}
function noNonceReplay() {
	const f = fixture();
	try {
		const a = f.call({ mode: "reserve", value: intent() });
		expect(
			f.call({
				mode: "commit",
				handle: a.result.handle,
				receiptHash: "1".repeat(64),
			}).ok,
		).toBe(false);
		expect(f.call({ mode: "reserve", value: intent("restore") }).ok).toBe(
			false,
		);
		expect(
			f.call({ mode: "read", value: { action: "restore", index: null } }).result
				.state,
		).toBe("absent");
	} finally {
		f.close();
	}
}
function protectedStorage() {
	for (const attack of ["symlink", "hardlink", "corrupt"]) {
		const f = fixture();
		try {
			f.exec(
				"node",
				"-e",
				`const fs=require('node:fs'),b='${base}/guest-journal/slots/bootstrap-pinned.intent';${attack === "symlink" ? "fs.symlinkSync('/etc/passwd',b)" : attack === "hardlink" ? "fs.linkSync('/run/ploy/execution-controller/guest-journal/context.json',b)" : "fs.writeFileSync(b,'partial',{mode:0o400})"}`,
			);
			expect(f.call({ mode: "reserve", value: intent() }).ok).toBe(false);
			expect(
				f.call({
					mode: "read",
					value: { action: "bootstrap-pinned", index: null },
				}).ok,
			).toBe(false);
			const result = spawnSync("docker", [
				"exec",
				"--user=10001:10001",
				f.id,
				"node",
				"-e",
				`const fs=require('node:fs');try{fs.writeFileSync('${base}/guest-journal/context.json','forged');process.exit(1)}catch(e){if(e.code!=='EACCES'&&e.code!=='EPERM')throw e}`,
			]);
			expect(result.status).toBe(0);
		} finally {
			f.close();
		}
	}
}
function strictBodies() {
	const f = fixture();
	try {
		for (const patch of [
			{ path: "/tmp/escape" },
			{ requestHash: "A".repeat(64) },
			{ action: "rootExec" },
			{ index: 0 },
			{ action: "transfer-chunk", index: 256 },
			{ action: "transfer-chunk", index: -1 },
		]) {
			expect(
				f.call({ mode: "reserve", value: { ...intent(), ...patch } }).ok,
			).toBe(false);
		}
		expect(
			f.call({ mode: "reserve", value: intent("transfer-chunk", 255) }).ok,
		).toBe(true);
	} finally {
		f.close();
	}
}
function helperIntegrity() {
	const f = fixture();
	try {
		f.exec(
			"node",
			"-e",
			`require('node:fs').appendFileSync('${base}/controller.mjs',String.fromCharCode(10)+'// altered')`,
		);
		expect(
			f.call({
				mode: "read",
				value: { action: "bootstrap-pinned", index: null },
			}).ok,
		).toBe(false);
	} finally {
		f.close();
	}
}
function parentIntegrity() {
	const f = fixture();
	try {
		f.exec("chmod", "777", "/run/ploy");
		expect(f.call({ mode: "reserve", value: intent() }).ok).toBe(false);
	} finally {
		f.close();
	}
}
function originalDeadline() {
	const f = fixture();
	try {
		const a = f.call({ mode: "reserve", value: intent() });
		expect(f.call({ mode: "expire" }).ok).toBe(true);
		expect(f.call({ mode: "dispatch", handle: a.result.handle }).ok).toBe(
			false,
		);
	} finally {
		f.close();
	}
}
function contextIntegrity() {
	const f = fixture();
	try {
		f.exec(
			"node",
			"-e",
			`const fs=require('node:fs'),p='${base}/guest-journal/context.json',v=JSON.parse(fs.readFileSync(p));v.applicationRuntimeSha256='1'.repeat(64);fs.writeFileSync(p,JSON.stringify(v))`,
		);
		expect(f.call({ mode: "reserve", value: intent() }).ok).toBe(false);
	} finally {
		f.close();
	}
}
function noPartialAdoption() {
	const f = fixture();
	try {
		f.exec(
			"node",
			"-e",
			`require('node:fs').unlinkSync('${base}/guest-journal/context.json')`,
		);
		expect(f.call({ mode: "reopen" }).ok).toBe(false);
	} finally {
		f.close();
	}
}
test(
	"guest journal is a pinned internal module with no execution or mounted capability",
	pinnedModule,
);
describe.runIf(enabled)("actual Linux Root-private guest journal", () => {
	test(
		"exclusive intent and dispatch barriers precede one terminal metadata receipt",
		exclusiveBarrier,
	);
	test(
		"reopen cannot reconstruct an old handle or adopt an unknown dispatch",
		noReconstruction,
	);
	test(
		"nonce replay across stages and terminal-before-dispatch deny",
		noNonceReplay,
	);
	test(
		"symlink, hardlink, corruption and unprivileged mutation deny",
		protectedStorage,
	);
	test(
		"unknown fields, paths, malformed digests, unsupported actions and chunk bounds deny",
		strictBodies,
	);
	test("changed pinned helper bytes deny journal reads", helperIntegrity);
	test("writable ancestors deny before intent", parentIntegrity);
	test("original deadline applies again at dispatch", originalDeadline);
	test(
		"changed persisted runtime context denies before intent",
		contextIntegrity,
	);
	test(
		"incomplete journal birth is never adopted on reopen",
		noPartialAdoption,
	);
});
function noClockRevival() {
	const f = fixture();
	try {
		f.call({ mode: "reserve", value: intent() });
		f.call({ mode: "rewind" });
		expect(
			f.call({
				mode: "read",
				value: { action: "bootstrap-pinned", index: null },
			}).ok,
		).toBe(false);
		f.call({ mode: "reset-clock" });
		expect(f.call({ mode: "reopen" }).ok).toBe(false);
	} finally {
		f.close();
	}
}
function boundedNonceCapacity() {
	const f = fixture();
	try {
		f.exec(
			"node",
			"-e",
			`const fs=require('node:fs');for(let i=0;i<512;i++)fs.writeFileSync('${base}/guest-journal/nonces/'+i.toString(16).padStart(64,'0'),'used',{flag:'wx',mode:0o400})`,
		);
		expect(f.call({ mode: "reserve", value: intent() }).ok).toBe(false);
		expect(
			f.call({
				mode: "read",
				value: { action: "bootstrap-pinned", index: null },
			}).result.state,
		).toBe("absent");
	} finally {
		f.close();
	}
}
test.runIf(enabled)(
	"clock rollback invalidates old and reopened journals permanently",
	noClockRevival,
);
test.runIf(enabled)(
	"nonce capacity exhaustion denies before intent creation",
	boundedNonceCapacity,
);
function noIdempotencyReplay() {
	for (const orphan of [false, true]) {
		const f = fixture();
		try {
			expect(f.call({ mode: "reserve", value: intent() }).ok).toBe(true);
			if (orphan) {
				f.exec(
					"node",
					"-e",
					`require('node:fs').unlinkSync('${base}/guest-journal/slots/bootstrap-pinned.intent')`,
				);
			}
			expect(
				f.call({ mode: "reserve", value: intent("restore", null, "2") }).ok,
			).toBe(false);
			expect(
				f.call({ mode: "read", value: { action: "restore", index: null } })
					.result.state,
			).toBe("absent");
		} finally {
			f.close();
		}
	}
}
test.runIf(enabled)(
	"idempotency cannot be reused across actions even after an orphaned initial nonce barrier",
	noIdempotencyReplay,
);
function noIntegrityRevival() {
	const f = fixture();
	try {
		const a = f.call({ mode: "reserve", value: intent() });
		const old = f.exec(
			"node",
			"-e",
			`process.stdout.write(require('node:fs').readFileSync('${base}/guest-journal/context.json'))`,
		);
		f.exec(
			"node",
			"-e",
			`const fs=require('node:fs'),p='${base}/guest-journal/context.json',v=JSON.parse(fs.readFileSync(p));v.applicationRuntimeSha256='1'.repeat(64);fs.writeFileSync(p,JSON.stringify(v))`,
		);
		expect(
			f.call({
				mode: "read",
				value: { action: "bootstrap-pinned", index: null },
			}).ok,
		).toBe(false);
		f.exec(
			"node",
			"-e",
			`require('node:fs').writeFileSync('${base}/guest-journal/context.json',Buffer.from(process.argv[1],'base64'))`,
			Buffer.from(old).toString("base64"),
		);
		expect(f.call({ mode: "dispatch", handle: a.result.handle }).ok).toBe(
			false,
		);
		expect(f.call({ mode: "reopen" }).ok).toBe(false);
	} finally {
		f.close();
	}
}
test.runIf(enabled)(
	"integrity failure quarantines old handles even after filesystem restoration",
	noIntegrityRevival,
);
function firstBarrierIntegrity() {
	const f = fixture();
	try {
		const a = f.call({ mode: "reserve", value: intent() });
		f.exec(
			"node",
			"-e",
			`require('node:fs').unlinkSync('${base}/guest-journal/nonces/'+'d'.repeat(64))`,
		);
		expect(f.call({ mode: "dispatch", handle: a.result.handle }).ok).toBe(
			false,
		);
		expect(
			f.call({
				mode: "read",
				value: { action: "bootstrap-pinned", index: null },
			}).ok,
		).toBe(false);
	} finally {
		f.close();
	}
}
test.runIf(enabled)(
	"the first durable nonce barrier must still match before dispatch",
	firstBarrierIntegrity,
);
function privateParentDrift() {
	const f = fixture();
	try {
		f.exec(
			"node",
			"-e",
			`const fs=require('node:fs');fs.mkdirSync('/tmp/guest-outside',{mode:0o777});fs.renameSync('${base}/guest-journal/nonces','${base}/guest-journal/nonces-old');fs.symlinkSync('/tmp/guest-outside','${base}/guest-journal/nonces')`,
		);
		expect(f.call({ mode: "reserve", value: intent() }).ok).toBe(false);
		expect(
			f.exec(
				"node",
				"-e",
				`process.stdout.write(String(require('node:fs').readdirSync('/tmp/guest-outside').length))`,
			),
		).toBe("0");
	} finally {
		f.close();
	}
}
test.runIf(enabled)(
	"private directory symlink drift cannot redirect a root write",
	privateParentDrift,
);
