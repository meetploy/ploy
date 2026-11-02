import { execFileSync } from "node:child_process";
import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	randomUUID,
	sign,
} from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

import {
	executionRegistrationPublicTrustSchema,
	executionSignedBytes,
} from "@meetploy/sandbox-core";
import {
	rootTransportProvisionEnvelopeHash,
	signPlatformRootTransportProvisionGrant,
} from "@meetploy/sandbox-core/root-provision";
import {
	rootRecipientEvidenceHash,
	rootRecipientObservationHash,
	sealRootTransportTicket,
	signPlatformRootRecipientEvidence,
	rootBootTargetSchema,
} from "@meetploy/sandbox-core/root-transport";

import {
	executionGuestRpcRequestSchema,
	executionGuestRpcResponseSchema,
} from "./execution-guest-rpc.js";

import type { ControllerReadyEvidence } from "@meetploy/sandbox-core";
import type {
	RootRecipientObservation,
	RootTransportContext,
} from "@meetploy/sandbox-core/root-transport";

const base = "/run/ploy/execution-controller",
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
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "ploy-guest-rpc-")),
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
	const source = fileURLToPath(
		new URL("./execution-guest-rpc.ts", import.meta.url),
	);
	const program = String.raw`import fs from 'node:fs';import net from 'node:net';import {createHash,randomUUID} from 'node:crypto';import {ExecutionGuestRpc,executionGuestRpcBridge} from ${JSON.stringify(source)};
const base='/run/ploy/execution-controller',wall=Date.now.bind(Date);let offset=0;Date.now=()=>wall()+offset;let lateOffset=0,lateReads=0,intentOffset=0,intentMonoOffset=0,monoOffset=0;const mono=performance.now.bind(performance);Object.defineProperty(performance,'now',{value:()=>mono()+monoOffset});const originalSync=fs.fsyncSync;fs.fsyncSync=fd=>{originalSync(fd);if((intentOffset||intentMonoOffset)&&fs.readlinkSync('/proc/self/fd/'+fd)===base+'/root-transport/provision.intent'){if(intentOffset)offset=intentOffset;if(intentMonoOffset)monoOffset=intentMonoOffset;intentOffset=0;intentMonoOffset=0;}};const originalStat=fs.lstatSync;fs.lstatSync=(...args)=>{const result=originalStat(...args);if(lateOffset&&args[0]===base+'/recipient.sock'&&++lateReads===2){offset=lateOffset;lateOffset=0;}return result;};(await import('node:module')).syncBuiltinESMExports();
const state={organizationId:'org',projectId:'project',allocationId:'allocation',attemptId:'attempt',epoch:2,bootId:'runner-boot',physicalId:'_ploy:private-execution:v2:physical',scopeHash:'a'.repeat(64),recipeSha256:createHash('sha256').update(fs.readFileSync(base+'/controller.mjs')).digest('hex'),absoluteDeadline:Date.now()+90000,rootBootId:randomUUID(),controllerInstanceId:randomUUID(),pid:process.pid,processStart:fs.readFileSync('/proc/self/stat','utf8').split(') ')[1].split(' ')[19]};
fs.writeFileSync(base+'/state.json',JSON.stringify(state),{flag:'wx',mode:0o400});
const target={organizationId:state.organizationId,projectId:state.projectId,allocationId:state.allocationId,attemptId:state.attemptId,epoch:state.epoch,bootId:state.bootId,physicalSandboxId:state.physicalId,assignedScopeHash:state.scopeHash,platformControllerSha256:state.recipeSha256,rootBootId:state.rootBootId,controllerInstanceId:state.controllerInstanceId,originalExecutionExpiresAt:state.absoluteDeadline};
const rpc=new ExecutionGuestRpc(JSON.stringify({target,trust:JSON.parse(fs.readFileSync(base+'/fixture.json','utf8')),operatorOrigin:'https://ploy.invalid'}));await rpc.listen();
const control=net.createServer({allowHalfOpen:true},socket=>{let text='';socket.on('data',x=>text+=x);socket.on('end',async()=>{try{const r=JSON.parse(text);let result;if(r.mode==='facts')result={target,now:Date.now()};else if(r.mode==='clock'){offset=r.offset;result={now:Date.now()}}else if(r.mode==='bridge'){lateOffset=r.lateOffset??0;lateReads=0;result=await executionGuestRpcBridge(r.path,r.hash);}else if(r.mode==='arm-intent-expiry'){intentOffset=r.monotonic?0:r.offset;intentMonoOffset=r.monotonic?r.offset:0;result={ok:true}}else if(r.mode==='close'){rpc.close();result={ok:true}}else throw Error('unsupported');socket.end(JSON.stringify({ok:true,result}));}catch{socket.end(JSON.stringify({ok:false,error:'UNKNOWN'}))}})});control.listen(base+'/fixture.sock',()=>{fs.chmodSync(base+'/fixture.sock',0o600);fs.writeFileSync(base+'/fixture-ready','ready',{mode:0o400})});`;
	let id: string | undefined;
	try {
		const require = createRequire(import.meta.url),
			builder = createRequire(require.resolve("vite"))("esbuild") as {
				buildSync: (options: Record<string, unknown>) => void;
			};
		builder.buildSync({
			stdin: {
				contents: program,
				resolveDir: fileURLToPath(new URL(".", import.meta.url)),
				sourcefile: "recipient-rpc-fixture.ts",
			},
			outfile: join(dir, "controller.mjs"),
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node22",
			mainFields: ["module", "main"],
		});
		writeFileSync(join(dir, "fixture.json"), JSON.stringify(trust), {
			mode: 0o400,
		});
		id = docker(
			"run",
			"--rm",
			"--pull=never",
			"-d",
			"--network=none",
			"--memory=384m",
			"--pids-limit=64",
			"--label=suneiro.owner=forge-guest-rpc",
			"node:22-bookworm-slim",
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		const container = id,
			exec = (...args: string[]) => docker("exec", container, ...args);
		exec("mkdir", "-p", "-m", "700", base);
		exec("chmod", "755", "/run/ploy");
		for (const name of ["controller.mjs", "fixture.json"]) {
			docker("cp", join(dir, name), `${container}:${base}/${name}`);
			exec("chown", "0:0", `${base}/${name}`);
			exec("chmod", "400", `${base}/${name}`);
		}
		docker(
			"exec",
			"-d",
			container,
			"node",
			"-e",
			`const f=require('node:fs'),fd=f.openSync('${base}/fixture-log','wx',0o600);require('node:child_process').spawnSync('node',['${base}/controller.mjs','serve'],{stdio:['ignore',fd,fd]})`,
		);
		exec(
			"node",
			"--input-type=module",
			"-e",
			`import fs from 'node:fs';const end=Date.now()+3000;while(!fs.existsSync('${base}/fixture-ready')){if(Date.now()>end)throw Error(fs.readFileSync('${base}/fixture-log','utf8'));await new Promise(r=>setTimeout(r,10))}`,
		);
		const wire = (path: string, value: string) =>
			JSON.parse(
				exec(
					"node",
					"--input-type=module",
					"-e",
					`import net from 'node:net';const s=net.createConnection(process.argv[1]);let out='';s.on('data',x=>out+=x);s.on('end',()=>process.stdout.write(out));s.on('error',()=>process.exit(1));s.end(Buffer.from(process.argv[2],'base64'));`,
					path,
					Buffer.from(value).toString("base64"),
				),
			);
		const control = (value: unknown) =>
			wire(`${base}/fixture.sock`, JSON.stringify(value));
		const facts = () => {
			const value = control({ mode: "facts" }).result;
			if (!Number.isSafeInteger(value.now)) {
				throw new Error("Invalid fixture time");
			}
			return {
				target: rootBootTargetSchema.parse(value.target),
				now: Number(value.now),
			};
		};
		const request = (
			operation: string,
			payload: unknown,
			patch: Record<string, unknown> = {},
		) => {
			const f = facts();
			return executionGuestRpcRequestSchema.parse({
				version: 1,
				authorityClass: "root-transport-request",
				operation,
				target: f.target,
				challenge: randomBytes(32).toString("base64url"),
				issuedAt: f.now,
				expiresAt: f.now + 2500,
				payload,
				...patch,
			});
		};
		const call = (r: unknown) =>
			wire(`${base}/recipient.sock`, executionSignedBytes(r).toString("utf8"));
		const observe = () => {
			const r = request("observe", {
					recipientChallenge: randomBytes(32).toString("base64url"),
				}),
				reply = executionGuestRpcResponseSchema.parse(call(r));
			if (reply.operation !== "observe") {
				throw Error("Wrong RPC response");
			}
			return reply.result.observation;
		};
		const provision = (o: RootRecipientObservation) => {
			const context: RootTransportContext = {
				protocol: "ploy-root-transport:v1",
				purpose: "root-control-read",
				target: o.target,
				rootProcess: o.rootProcess,
				registration: {
					controllerRegistrationId: "registration",
					registrationRevision: 1,
					backendDeploymentId: trust.backendDeploymentId,
				},
				recipientPublicKeySha256: o.recipient.publicKeySha256,
				provisionId: o.recipient.provisionId,
				operatorOrigin: "https://ploy.invalid",
			};
			const subject = {
				organizationId: "org",
				projectId: "project",
				trustedBackendOwnerId: "owner",
				backendPrincipalId: "backend",
				allocationIssuerId: "issuer",
				allocationId: "allocation",
				tenantId: "tenant",
				taskOwnerId: "task-owner",
				repositoryAuthorizationId: "repo",
				taskId: "task",
				conversationId: "conversation",
				attemptId: "attempt",
				epoch: 2,
				bootId: "runner-boot",
				assignedScopeHash: o.target.assignedScopeHash,
				physicalSandboxId: o.target.physicalSandboxId,
				reservationIntentHash: "c".repeat(64),
				parentContentHash: "d".repeat(64),
				parentContentRevision: 1,
				executionExpiresAt: o.target.originalExecutionExpiresAt,
				applicationRuntimeSha256: "e".repeat(64),
				controllerInstanceId: o.target.controllerInstanceId,
				rootBootId: o.target.rootBootId,
				controllerRegistrationId: "registration",
			};
			const readyBody = {
				version: 2,
				authorityClass: "platform-controller-evidence",
				platformIssuerId: "platform",
				keyId: "evidence",
				keyRevision: 1,
				registryRevision: 1,
				backendDeploymentId: trust.backendDeploymentId,
				purpose: "execution-recovery",
				audience: `phantom:controller-evidence:${trust.backendDeploymentId}:v2`,
				observedAt: o.observedAt,
				kind: "controller-ready",
				subject,
				platformControllerSha256: o.target.platformControllerSha256,
				registrationRevision: 1,
				allocationReceiptId: "allocation-receipt",
				providerObservationReceiptId: "provider-receipt",
				challengeHash: "f".repeat(64),
			};
			const ready = {
					...readyBody,
					signature: sign(
						null,
						executionSignedBytes(readyBody),
						key.privateKey,
					).toString("base64url"),
				} as ControllerReadyEvidence,
				now = Math.max(Date.now(), o.observedAt),
				expiresAt = Math.min(
					o.observedAt + 30000,
					now + 20000,
					o.target.originalExecutionExpiresAt,
				),
				privatePem = key.privateKey
					.export({ type: "pkcs8", format: "pem" })
					.toString();
			const evidence = signPlatformRootRecipientEvidence(
				{
					version: 1,
					authorityClass: "platform-root-recipient-evidence",
					purpose: "execution-root-transport",
					audience: `ploy:root-transport:${trust.backendDeploymentId}:v1`,
					platformIssuerId: "platform",
					keyId: "evidence",
					keyRevision: 1,
					registryRevision: 1,
					backendDeploymentId: trust.backendDeploymentId,
					observation: o,
					observationHash: rootRecipientObservationHash(o),
					controllerRegistrationId: "registration",
					registrationRevision: 1,
					providerObservationReceiptId: "provider-recipient-receipt",
					issuedAt: now,
					expiresAt,
				},
				privatePem,
			);
			const ticket = randomBytes(32),
				envelope = sealRootTransportTicket(
					ticket,
					context,
					evidence,
					ready,
					trust,
					now,
				),
				grant = signPlatformRootTransportProvisionGrant(
					{
						version: 1,
						authorityClass: "platform-root-transport-provision",
						purpose: "execution-root-transport",
						audience: evidence.audience,
						platformIssuerId: evidence.platformIssuerId,
						keyId: evidence.keyId,
						keyRevision: 1,
						registryRevision: 1,
						backendDeploymentId: trust.backendDeploymentId,
						context,
						recipientEvidenceHash: rootRecipientEvidenceHash(evidence),
						envelopeHash: rootTransportProvisionEnvelopeHash(envelope),
						issuedAt: now,
						expiresAt,
					},
					privatePem,
				);
			return { payload: { envelope, evidence, grant, ready }, ticket };
		};
		const stage = (r: unknown) => {
			const bytes = executionSignedBytes(r),
				path = `/home/user/.ploy/env/${randomUUID()}.recipient.json`;
			exec("mkdir", "-p", "/home/user/.ploy/env");
			exec(
				"node",
				"-e",
				`require('node:fs').writeFileSync(process.argv[1],Buffer.from(process.argv[2],'base64'),{flag:'wx',mode:0o600})`,
				path,
				bytes.toString("base64"),
			);
			return { path, hash: digest(bytes) };
		};
		return {
			id: container,
			exec,
			wire,
			control,
			facts,
			request,
			call,
			observe,
			provision,
			stage,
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
function committedRead() {
	const f = fixture();
	try {
		const observation = f.observe(),
			p = f.provision(observation);
		const encoded = Buffer.from(
			executionSignedBytes(f.request("provision", p.payload)),
		).toString("base64");
		f.exec(
			"node",
			"-e",
			`const s=require('node:net').createConnection('${base}/recipient.sock');s.on('data',()=>{});s.on('error',()=>process.exit(1));s.on('end',()=>process.exit(0));s.end(Buffer.from(process.argv[1],'base64'));`,
			encoded,
		);
		const expected = {
			provisionId: observation.recipient.provisionId,
			envelopeHash: rootTransportProvisionEnvelopeHash(p.payload.envelope),
		};
		const r = f.request("read-completed", expected),
			reply = f.call(r);
		expect(reply.result).toMatchObject({
			state: "committed",
			receipt: {
				...expected,
				state: "committed",
				ticketHash: digest(p.ticket),
			},
		});
		const receipt = reply.result.receipt;
		expect(f.call(r).state).toBe("unknown");
		expect(
			f.call(
				f.request("read-completed", {
					...expected,
					envelopeHash: "0".repeat(64),
				}),
			).state,
		).toBe("unknown");
		expect(
			f.call(f.request("read-completed", expected)).result.receipt,
		).toEqual(receipt);
		expect(JSON.stringify(reply)).not.toContain(p.ticket.toString("base64url"));
	} finally {
		f.close();
	}
}
function strictRequests() {
	const f = fixture();
	try {
		const request = f.request("observe", {
			recipientChallenge: randomBytes(32).toString("base64url"),
		});
		expect(f.call({ ...request, extra: "not-allowed" }).state).toBe("unknown");
		expect(
			f.wire(
				`${base}/recipient.sock`,
				" " + executionSignedBytes(request).toString("utf8"),
			).state,
		).toBe("unknown");
		const wrong = structuredClone(request);
		wrong.target.bootId = "different";
		expect(f.call(wrong).state).toBe("unknown");
		const first = f.call(request);
		expect(first.operation).toBe("observe");
		expect(f.call(request).state).toBe("unknown");
		expect(
			JSON.parse(
				f.exec(
					"node",
					"-e",
					`const s=require('node:fs').statSync('${base}/recipient.sock');console.log(JSON.stringify({uid:s.uid,gid:s.gid,mode:s.mode&511,socket:s.isSocket()}))`,
				),
			),
		).toEqual({ uid: 0, gid: 0, mode: 0o600, socket: true });
	} finally {
		f.close();
	}
}
function bridgeInput() {
	const f = fixture();
	try {
		const r = f.request("observe", {
				recipientChallenge: randomBytes(32).toString("base64url"),
			}),
			staged = f.stage(r);
		const reply = f.control({ mode: "bridge", ...staged });
		expect(reply.ok).toBe(true);
		expect(reply.result.challenge).toBe(r.challenge);
		const bad = f.stage(
			f.request("read-completed", {
				provisionId: reply.result.result.observation.recipient.provisionId,
				envelopeHash: "0".repeat(64),
			}),
		);
		expect(f.control({ mode: "bridge", ...bad, hash: "0".repeat(64) }).ok).toBe(
			false,
		);
		expect(
			f.control({ mode: "bridge", ...bad, path: `${base}/state.json` }).ok,
		).toBe(false);
		f.exec("ln", bad.path, `${bad.path}.link`);
		expect(f.control({ mode: "bridge", ...bad }).ok).toBe(false);
	} finally {
		f.close();
	}
}
function originalWindow() {
	const f = fixture();
	try {
		const observed = f.observe(),
			now = f.facts().now;
		const r = f.request(
			"observe",
			{ recipientChallenge: observed.challenge },
			{ issuedAt: now + 10000, expiresAt: now + 12000 },
		);
		expect(f.call(r).state).toBe("unknown");
		f.control({ mode: "clock", offset: 30000 });
		expect(
			f.call(f.request("observe", { recipientChallenge: observed.challenge }))
				.state,
		).toBe("unknown");
	} finally {
		f.close();
	}
}
function pendingIsNotCompletion() {
	const f = fixture();
	try {
		const o = f.observe();
		expect(
			f.call(
				f.request("read-completed", {
					provisionId: o.recipient.provisionId,
					envelopeHash: "0".repeat(64),
				}),
			).result,
		).toEqual({ state: "pending", provisionId: o.recipient.provisionId });
		expect(
			f.call(
				f.request("read-completed", {
					provisionId: "foreign",
					envelopeHash: "0".repeat(64),
				}),
			).state,
		).toBe("unknown");
		for (const uid of [10001, 10002]) {
			expect(() =>
				docker(
					"exec",
					"--user",
					`${uid}:${uid}`,
					f.id,
					"node",
					"-e",
					`const s=require('node:net').createConnection('${base}/recipient.sock');s.on('error',()=>process.exit(1));s.on('connect',()=>process.exit(0));`,
				),
			).toThrow();
		}
	} finally {
		f.close();
	}
}
describe.skipIf(!enabled)("fixed Root-owned recipient RPC", () => {
	test(
		"committed receipts survive a lost response without reinstall and cannot cross intent",
		committedRead,
	);
	test(
		"canonical fixed requests, scope and one-shot RPC nonces protect the Root600 socket",
		strictRequests,
	);
	test(
		"fixed public staging bridge checks SHA, path and single-link files",
		bridgeInput,
	);
	test(
		"RPC arrival cannot renew the original recipient window; future issue times deny",
		originalWindow,
	);
	test(
		"pending is not completion and both agent UIDs cannot access the Root socket",
		pendingIsNotCompletion,
	);
});
function fifoCannotBlockBridge() {
	const f = fixture();
	try {
		const path = `/home/user/.ploy/env/${randomUUID()}.recipient.json`;
		f.exec("mkdir", "-p", "/home/user/.ploy/env");
		f.exec("mkfifo", path);
		const encoded = Buffer.from(
			JSON.stringify({ mode: "bridge", path, hash: "0".repeat(64) }),
		).toString("base64");
		const result = JSON.parse(
			f.exec(
				"node",
				"-e",
				`const s=require('node:net').createConnection('${base}/fixture.sock');let out='';const timer=setTimeout(()=>{console.log(JSON.stringify({timedOut:true}));s.destroy()},500);s.on('data',x=>out+=x);s.on('end',()=>{clearTimeout(timer);console.log(out)});s.end(Buffer.from(process.argv[1],'base64'));`,
				encoded,
			),
		);
		expect(result).toEqual({ ok: false, error: "UNKNOWN" });
	} finally {
		f.close();
	}
}
test.skipIf(!enabled)(
	"public staging FIFO cannot block the Root bridge before type validation",
	fifoCannotBlockBridge,
);
function bridgeReplyDeadline() {
	const f = fixture();
	try {
		const request = f.request("observe", {
			recipientChallenge: randomBytes(32).toString("base64url"),
		});
		const staged = f.stage(request);
		expect(f.control({ mode: "bridge", ...staged, lateOffset: 3000 }).ok).toBe(
			false,
		);
	} finally {
		f.close();
	}
}
test.skipIf(!enabled)(
	"reply decode and final socket validation cannot outlive the original bridge budget",
	bridgeReplyDeadline,
);
function provisionOuterDeadline() {
	const f = fixture();
	try {
		const observation = f.observe(),
			p = f.provision(observation);
		f.control({ mode: "arm-intent-expiry", offset: 3000 });
		expect(f.call(f.request("provision", p.payload)).state).toBe("unknown");
		const result = f.call(
			f.request("read-completed", {
				provisionId: observation.recipient.provisionId,
				envelopeHash: rootTransportProvisionEnvelopeHash(p.payload.envelope),
			}),
		);
		expect(result.state).toBe("unknown");
		expect(
			f.exec(
				"node",
				"-e",
				`console.log(require('node:fs').existsSync('${base}/root-transport/transport.secret'))`,
			),
		).toBe("false");
	} finally {
		f.close();
	}
}
test.skipIf(!enabled)(
	"a provisioning intent cannot outlive the original shorter RPC window",
	provisionOuterDeadline,
);
function provisionOuterMonoDeadline() {
	const f = fixture();
	try {
		const observation = f.observe(),
			p = f.provision(observation);
		f.control({ mode: "arm-intent-expiry", offset: 3000, monotonic: true });
		expect(f.call(f.request("provision", p.payload)).state).toBe("unknown");
		const result = f.call(
			f.request("read-completed", {
				provisionId: observation.recipient.provisionId,
				envelopeHash: rootTransportProvisionEnvelopeHash(p.payload.envelope),
			}),
		);
		expect(result.state).toBe("unknown");
		expect(
			f.exec(
				"node",
				"-e",
				`console.log(require('node:fs').existsSync('${base}/root-transport/transport.secret'))`,
			),
		).toBe("false");
	} finally {
		f.close();
	}
}
test.skipIf(!enabled)(
	"a frozen wall clock cannot extend the original monotonic provisioning window",
	provisionOuterMonoDeadline,
);
