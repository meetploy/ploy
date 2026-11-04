import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXECUTION_GUEST_JOURNAL_SOURCE } from "./execution-guest-journal.js";

const base = "/run/ploy/execution-controller";
const driver = String.raw`
import fs from 'node:fs';import net from 'node:net';import {createHash,randomUUID} from 'node:crypto';import {RootGuestJournal} from './journal.mjs';
const base='/run/ploy/execution-controller';
const controller={organizationId:'org',projectId:'project',allocationId:'allocation',attemptId:'attempt',epoch:2,bootId:'runner-boot',physicalId:'_ploy:private-execution:v2:physical',scopeHash:'a'.repeat(64),recipeSha256:createHash('sha256').update(fs.readFileSync(base+'/controller.mjs')).digest('hex'),absoluteDeadline:Date.now()+90000,rootBootId:randomUUID(),controllerInstanceId:randomUUID(),pid:process.pid,processStart:fs.readFileSync('/proc/self/stat','utf8').split(') ')[1].split(' ')[19]};
fs.writeFileSync(base+'/state.json',JSON.stringify(controller),{flag:'wx',mode:0o400});
const context={controller,applicationRuntimeSha256:'b'.repeat(64),bootstrapSha256:'c'.repeat(64)};let journal=new RootGuestJournal(context);const handles=new Map();let n=0;
const server=net.createServer({allowHalfOpen:true},socket=>{let text='';socket.on('data',c=>text+=c);socket.on('end',()=>{try{const r=JSON.parse(text);let result;if(r.mode==='reserve'){const h=journal.reserve(r.value);const id=String(++n);handles.set(id,h);result={handle:id}}else if(r.mode==='dispatch'){journal.markDispatched(handles.get(r.handle));result={ok:true}}else if(r.mode==='commit'){journal.commit(handles.get(r.handle),r.receiptHash);result={ok:true}}else if(r.mode==='read'){result=journal.read(r.value)}else if(r.mode==='reopen'){journal=new RootGuestJournal(context);result={ok:true}}else if(r.mode==='constructor-type'){let ran=false,rejected=false;try{new RootGuestJournal({...context,applicationRuntimeSha256:{toString(){ran=true;return 'b'.repeat(64)}}})}catch{rejected=true}result={ran,rejected}}else if(r.mode==='fail-sync'){const original=fs.fsyncSync;fs.fsyncSync=(...args)=>{fs.fsyncSync=original;throw Error('PUBLIC synthetic fsync fault')};result={ok:true}}else throw Error('unknown');socket.end(JSON.stringify({ok:true,result}));}catch{socket.end(JSON.stringify({ok:false}));}})});server.listen(base+'/fixture.sock',()=>{fs.chmodSync(base+'/fixture.sock',0o600);fs.writeFileSync(base+'/ready','ready',{flag:'wx',mode:0o400})});
`;
function docker(...args: string[]) {
	return execFileSync("docker", args, {
		encoding: "utf8",
		timeout: 15000,
		maxBuffer: 65536,
	}).trim();
}
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "ploy-guest-independent-"));
	let id: string | undefined;
	const cleanup = () => {
		try {
			if (id) {
				docker("stop", "--time=1", id);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	try {
		writeFileSync(join(dir, "journal.mjs"), EXECUTION_GUEST_JOURNAL_SOURCE, {
			mode: 0o400,
		});
		writeFileSync(join(dir, "controller.mjs"), driver, { mode: 0o400 });
		id = docker(
			"run",
			"--rm",
			"--pull=never",
			"-d",
			"--network=none",
			"--memory=256m",
			"--pids-limit=64",
			"--label=ploy.test=guest-journal-ploy-independent",
			"node:22-bookworm-slim",
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		const container = id,
			exec = (...args: string[]) => docker("exec", container, ...args);
		exec("mkdir", "-p", "-m", "700", base);
		exec("chmod", "755", "/run/ploy");
		docker("cp", join(dir, "journal.mjs"), `${container}:${base}/journal.mjs`);
		docker(
			"cp",
			join(dir, "controller.mjs"),
			`${container}:${base}/controller.mjs`,
		);
		exec("chown", "0:0", `${base}/journal.mjs`, `${base}/controller.mjs`);
		exec("chmod", "400", `${base}/journal.mjs`, `${base}/controller.mjs`);
		docker("exec", "-d", container, "node", `${base}/controller.mjs`, "serve");
		exec(
			"node",
			"--input-type=module",
			"-e",
			`import fs from 'node:fs';const end=Date.now()+3000;while(!fs.existsSync('${base}/ready')){if(Date.now()>end)throw Error('fixture not ready');await new Promise(r=>setTimeout(r,10))}`,
		);
		const call = (value: unknown) =>
			JSON.parse(
				exec(
					"node",
					"--input-type=module",
					"-e",
					`import net from 'node:net';const s=net.createConnection('${base}/fixture.sock');let out='';s.on('data',c=>out+=c);s.on('end',()=>process.stdout.write(out));s.end(Buffer.from(process.argv[1],'base64').toString());`,
					Buffer.from(JSON.stringify(value)).toString("base64"),
				),
			) as {
				ok: boolean;
				result?: {
					handle?: string;
					state?: string;
					ran?: boolean;
					rejected?: boolean;
				};
			};
		return { call, exec, cleanup };
	} catch (error) {
		cleanup();
		throw error;
	}
}
function descriptor() {
	return {
		action: "bootstrap-pinned",
		index: null,
		requestHash: "a".repeat(64),
		executionAssertionHash: "b".repeat(64),
		assertionNonceHash: "c".repeat(64),
		idempotencyHash: "d".repeat(64),
		expectedStageReceiptId: "prior",
	};
}
function journalIndependentTests() {
	it("Ploy independent: non-string hash inputs are rejected without executing coercion callbacks", () => {
		const f = fixture();
		try {
			const result = f.call({ mode: "constructor-type" });
			expect(result.ok).toBe(true);
			expect(result.result?.rejected).toBe(true);
			expect(result.result?.ran).toBe(false);
		} finally {
			f.cleanup();
		}
	}, 40000);
	it("Ploy independent: a failed receipt fsync cannot later be read or reopened as committed", () => {
		const f = fixture();
		try {
			const reserved = f.call({ mode: "reserve", value: descriptor() });
			expect(reserved.ok).toBe(true);
			const handle = reserved.result!.handle;
			expect(f.call({ mode: "dispatch", handle }).ok).toBe(true);
			expect(f.call({ mode: "fail-sync" }).ok).toBe(true);
			expect(
				f.call({ mode: "commit", handle, receiptHash: "e".repeat(64) }).ok,
			).toBe(false);
			expect(
				f.call({
					mode: "read",
					value: { action: "bootstrap-pinned", index: null },
				}).ok,
			).toBe(false);
			expect(f.call({ mode: "reopen" }).ok).toBe(false);
		} finally {
			f.cleanup();
		}
	}, 40000);
	it("Ploy independent: a tampered slot permanently invalidates its old live handle even after byte restoration", () => {
		const f = fixture();
		try {
			const reserved = f.call({ mode: "reserve", value: descriptor() });
			expect(reserved.ok).toBe(true);
			const handle = reserved.result!.handle;
			f.exec(
				"node",
				"--input-type=module",
				"-e",
				`import fs from 'node:fs';const p='${base}/guest-journal/slots/bootstrap-pinned.intent',text=fs.readFileSync(p,'utf8');fs.writeFileSync('${base}/backup',text,{mode:0o400});const v=JSON.parse(text);v.descriptor.requestHash='f'.repeat(64);fs.writeFileSync(p,JSON.stringify(v));`,
			);
			expect(f.call({ mode: "dispatch", handle }).ok).toBe(false);
			f.exec(
				"node",
				"--input-type=module",
				"-e",
				`import fs from 'node:fs';fs.writeFileSync('${base}/guest-journal/slots/bootstrap-pinned.intent',fs.readFileSync('${base}/backup','utf8'));`,
			);
			expect(f.call({ mode: "dispatch", handle }).ok).toBe(false);
			expect(f.call({ mode: "reopen" }).ok).toBe(false);
		} finally {
			f.cleanup();
		}
	}, 40000);
}
describe.skipIf(process.env.RUN_EXECUTION_GUEST_KERNEL_TESTS !== "1")(
	"independent ACTUAL Linux journal uncertainty/integrity oracles",
	journalIndependentTests,
);
