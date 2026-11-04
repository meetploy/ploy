import { execFileSync } from "node:child_process";
import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	sign,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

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
	signPlatformRootRecipientEvidence,
	platformRootRecipientEvidenceSchema,
	sealRootTransportTicket as sealTicket,
} from "@meetploy/sandbox-core/root-transport";

import type { ControllerReadyEvidence } from "@meetploy/sandbox-core";
import type {
	RootRecipientObservation,
	RootTransportContext,
} from "@meetploy/sandbox-core/root-transport";

const enabled = process.env.RUN_EXECUTION_GUEST_KERNEL_TESTS === "1";
const base = "/run/ploy/execution-controller";
const label = "forge-guest-recipient";
const driver = String.raw`
import fs from 'node:fs';import net from 'node:net';import {createHash,randomUUID} from 'node:crypto';import {syncBuiltinESMExports} from 'node:module';import {performance} from 'node:perf_hooks';import {ExecutionGuestRecipient} from './recipient.mjs';
const base='/run/ploy/execution-controller',config=JSON.parse(fs.readFileSync(base+'/fixture.json','utf8')),wall=Date.now.bind(Date),mono=performance.now.bind(performance);let offset=0,monoOffset=0,active=false,syncCount=0,fault={};Date.now=()=>wall()+offset;Object.defineProperty(performance,'now',{value:()=>mono()+monoOffset});
const originalSync=fs.fsyncSync;fs.fsyncSync=fd=>{originalSync(fd);if(active){syncCount++;if(syncCount===fault.at){offset=fault.offset??0;if(fault.throw)throw Error('PUBLIC-SYNTHETIC-FSYNC-FAULT')}}};syncBuiltinESMExports();
const state={organizationId:'org',projectId:'project',allocationId:'allocation',attemptId:'attempt',epoch:2,bootId:'runner-boot',physicalId:'_ploy:private-execution:v2:physical',scopeHash:'a'.repeat(64),recipeSha256:createHash('sha256').update(fs.readFileSync(base+'/controller.mjs')).digest('hex'),absoluteDeadline:wall()+90000,rootBootId:randomUUID(),controllerInstanceId:randomUUID(),pid:process.pid,processStart:fs.readFileSync('/proc/self/stat','utf8').split(') ')[1].split(' ')[19]};
fs.writeFileSync(base+'/state.json',JSON.stringify(state),{flag:'wx',mode:0o400});
const target={organizationId:state.organizationId,projectId:state.projectId,allocationId:state.allocationId,attemptId:state.attemptId,epoch:state.epoch,bootId:state.bootId,physicalSandboxId:state.physicalId,assignedScopeHash:state.scopeHash,platformControllerSha256:state.recipeSha256,rootBootId:state.rootBootId,controllerInstanceId:state.controllerInstanceId,originalExecutionExpiresAt:state.absoluteDeadline};
const encoded=JSON.stringify({target,trust:config.trust,operatorOrigin:'https://ploy.invalid'});let kernel;try{kernel=new ExecutionGuestRecipient(encoded)}catch(e){fs.writeFileSync(base+'/fixture-error',String(e.stack));throw e}
const server=net.createServer({allowHalfOpen:true},socket=>{let text='';socket.on('data',c=>text+=c);socket.on('end',()=>{try{const r=JSON.parse(text);let result;if(r.mode==='observe')result=kernel.observe(r.challenge);else if(r.mode==='provision'){fault=r.fault??{};active=true;syncCount=0;try{result=kernel.provision(JSON.stringify(r.input))}finally{active=false}}else if(r.mode==='status')result=kernel.status();else if(r.mode==='recreate'){new ExecutionGuestRecipient(encoded);result={ok:true}}else if(r.mode==='clock'){offset=r.offset??0;monoOffset=r.monoOffset??0;result={ok:true}}else if(r.mode==='close'){kernel.close();result={ok:true}}else throw Error('unsupported');socket.end(JSON.stringify({ok:true,result}));}catch(e){socket.end(JSON.stringify({ok:false,error:String(e.message)}))}})});server.listen(base+'/fixture.sock',()=>{fs.chmodSync(base+'/fixture.sock',0o600);fs.writeFileSync(base+'/fixture-ready','ready',{mode:0o400})});
`;
let bundleDirectory: string | undefined;
function docker(...args: string[]): string {
	return execFileSync("docker", args, {
		encoding: "utf8",
		timeout: 20000,
		maxBuffer: 65536,
	}).trim();
}
function hash(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}
function fixture() {
	if (!bundleDirectory) {
		throw new Error("Missing recipient test bundle");
	}
	const key = generateKeyPairSync("ed25519"),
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
	const dir = mkdtempSync(join(tmpdir(), "ploy-guest-recipient-"));
	let id: string | undefined;
	try {
		const files = {
			"recipient.mjs": readFileSync(join(bundleDirectory, "recipient.mjs")),
			"controller.mjs": driver,
			"fixture.json": JSON.stringify({ trust }),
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
			`--label=suneiro.owner=${label}`,
			"--label=ploy.test=execution-guest-recipient",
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
		exec("node", "--check", `${base}/recipient.mjs`);
		docker(
			"exec",
			"-d",
			container,
			"node",
			"-e",
			`const fs=require('node:fs'),fd=fs.openSync('${base}/fixture-log','wx',0o600);require('node:child_process').spawnSync('node',['${base}/controller.mjs','serve'],{stdio:['ignore',fd,fd]})`,
		);
		exec(
			"node",
			"--input-type=module",
			"-e",
			`import fs from 'node:fs';const end=Date.now()+3000;while(!fs.existsSync('${base}/fixture-ready')){if(fs.existsSync('${base}/fixture-error'))throw Error(fs.readFileSync('${base}/fixture-error','utf8'));if(Date.now()>end)throw Error(fs.existsSync('${base}/fixture-log')?fs.readFileSync('${base}/fixture-log','utf8'):'fixture not ready');await new Promise(r=>setTimeout(r,10))}`,
		);
		const call = (value: unknown) =>
			JSON.parse(
				exec(
					"node",
					"--input-type=module",
					"-e",
					`import net from 'node:net';const s=net.createConnection('${base}/fixture.sock');let out='';s.on('data',c=>out+=c);s.on('end',()=>process.stdout.write(out));s.end(Buffer.from(process.argv[1],'base64').toString())`,
					Buffer.from(JSON.stringify(value)).toString("base64"),
				),
			);
		const observe = (challenge = Buffer.alloc(32, 1).toString("base64url")) =>
			call({ mode: "observe", challenge });
		const provision = (short = false) => {
			const response = observe();
			expect(response.ok, response.error).toBe(true);
			const o = response.result as RootRecipientObservation,
				now = Math.max(Date.now(), o.observedAt);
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
			} as ControllerReadyEvidence;
			const privatePem = key.privateKey
					.export({ type: "pkcs8", format: "pem" })
					.toString(),
				expiresAt = Math.min(
					o.observedAt + 30000,
					o.target.originalExecutionExpiresAt,
					now + (short ? 1000 : 25000),
				);
			const evidence = signRecipientEvidence(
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
				);
			const grant = signPlatformRootTransportProvisionGrant(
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
			return {
				input: { envelope, evidence, grant, ready },
				ticket,
				context,
				trust,
			};
		};
		return {
			id: container,
			call,
			observe,
			provision,
			exec,
			rootExists: () =>
				exec(
					"node",
					"-e",
					`console.log(require('node:fs').existsSync('${base}/root-transport'))`,
				) === "true",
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
describe.skipIf(!enabled)("actual Linux Root transport recipient", () => {
	beforeAll(() => {
		bundleDirectory = mkdtempSync(join(tmpdir(), "ploy-recipient-bundle-"));
		const require = createRequire(import.meta.url),
			builder = {
				buildSync(options: Record<string, unknown>): void {
					const engine = createRequire(require.resolve("vite"))("esbuild") as {
						buildSync: (options: Record<string, unknown>) => void;
					};
					engine.buildSync({ ...options, mainFields: ["module", "main"] });
				},
			};
		builder.buildSync({
			entryPoints: [
				fileURLToPath(
					new URL("./execution-guest-recipient.ts", import.meta.url),
				),
			],
			outfile: join(bundleDirectory, "recipient.mjs"),
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node22",
		});
	});
	afterAll(() => {
		if (bundleDirectory) {
			rmSync(bundleDirectory, { recursive: true, force: true });
		}
		bundleDirectory = undefined;
	});
	test("commits one exclusive Root-only ticket and exposes hash-only receipt", () => {
		const f = fixture();
		try {
			const p = f.provision(),
				r = f.call({ mode: "provision", input: p.input });
			expect(r.ok, r.error).toBe(true);
			expect(r.result).toMatchObject({
				state: "committed",
				ticketHash: hash(p.ticket),
			});
			const metadata = JSON.parse(
				f.exec(
					"node",
					"-e",
					`const f=require('node:fs'),s=f.statSync('${base}/root-transport/transport.secret');console.log(JSON.stringify({uid:s.uid,gid:s.gid,mode:s.mode&511,nlink:s.nlink,size:s.size,hash:require('node:crypto').createHash('sha256').update(f.readFileSync('${base}/root-transport/transport.secret')).digest('hex')}))`,
				),
			);
			expect(metadata).toMatchObject({
				uid: 0,
				gid: 0,
				mode: 0o600,
				nlink: 1,
				size: 32,
				hash: hash(p.ticket),
			});
			expect(JSON.stringify(r)).not.toContain(p.ticket.toString("base64url"));
			expect(f.call({ mode: "provision", input: p.input }).ok).toBe(false);
			expect(f.call({ mode: "recreate" }).ok).toBe(false);
			for (const uid of [10001, 10002]) {
				expect(() =>
					docker(
						"exec",
						"--user",
						`${uid}:${uid}`,
						f.id,
						"node",
						"-e",
						`require('node:fs').readFileSync('${base}/root-transport/transport.secret')`,
					),
				).toThrow();
			}
		} finally {
			f.close();
		}
	});
	test("public reseal with copied grant denies before intent or key consumption", () => {
		const f = fixture();
		try {
			const p = f.provision(),
				forged = structuredClone(p.input);
			forged.envelope = sealRootTransportTicket(
				randomBytes(32),
				p.context,
				p.input.evidence,
				p.input.ready,
				p.trust,
				Date.now(),
			);
			expect(f.call({ mode: "provision", input: forged }).ok).toBe(false);
			expect(f.rootExists()).toBe(false);
			expect(f.call({ mode: "status" }).result.state).toBe("observed");
			expect(f.call({ mode: "provision", input: p.input }).ok).toBe(true);
		} finally {
			f.close();
		}
	});
	test("a short signed grant expiring during the secret fsync cannot commit", () => {
		const f = fixture();
		try {
			const p = f.provision(true);
			const r = f.call({
				mode: "provision",
				input: p.input,
				fault: { at: 4, offset: 1100 },
			});
			expect(r.ok).toBe(false);
			expect(f.call({ mode: "status" }).ok).toBe(false);
		} finally {
			f.close();
		}
	});
	test("lost fsync acknowledgement permanently quarantines the provisioning id", () => {
		const f = fixture();
		try {
			const p = f.provision();
			expect(
				f.call({
					mode: "provision",
					input: p.input,
					fault: { at: 2, throw: true },
				}).ok,
			).toBe(false);
			expect(f.call({ mode: "provision", input: p.input }).ok).toBe(false);
			expect(f.call({ mode: "recreate" }).ok).toBe(false);
		} finally {
			f.close();
		}
	});
	test("first observation cannot refresh its challenge or original monotonic window", () => {
		const f = fixture();
		try {
			const o = f.observe();
			expect(o.ok).toBe(true);
			expect(f.observe().result).toEqual(o.result);
			expect(f.observe(Buffer.alloc(32, 2).toString("base64url")).ok).toBe(
				false,
			);
			f.call({ mode: "clock", monoOffset: 30000 });
			expect(f.observe().ok).toBe(false);
			expect(f.call({ mode: "recreate" }).ok).toBe(false);
		} finally {
			f.close();
		}
	});
	test("wall clock rollback quarantines even when the execution deadline is still in future", () => {
		const f = fixture();
		try {
			expect(f.observe().ok).toBe(true);
			f.call({ mode: "clock", offset: -10000 });
			expect(f.call({ mode: "status" }).ok).toBe(false);
			expect(f.rootExists()).toBe(false);
		} finally {
			f.close();
		}
	});
});
function signRecipientEvidence(input: Record<string, unknown>, key: string) {
	platformRootRecipientEvidenceSchema.parse({
		...input,
		signature: "A".repeat(86),
	});
	return signPlatformRootRecipientEvidence(input, key);
}
function sealRootTransportTicket(...args: Parameters<typeof sealTicket>) {
	// Docker's clock can lead the host by milliseconds; all synthetic issuance uses the guest observation clock.
	args[5] = Math.max(args[5], (args[2] as { issuedAt: number }).issuedAt);
	return sealTicket(...args);
}
