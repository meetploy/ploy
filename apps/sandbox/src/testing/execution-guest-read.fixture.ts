import { execFileSync, spawnSync } from "node:child_process";
import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	sign,
	type KeyObject,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	executionRegistrationPublicTrustSchema,
	executionSignedBytes,
	type ControllerReadyEvidence,
	type ExecutionRegistrationPublicTrust,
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
	type RootBootTarget,
	type RootRecipientObservation,
	type RootTransportContext,
} from "@meetploy/sandbox-core/root-transport";

const base = "/run/ploy/execution-controller";
const recipient = fileURLToPath(
	new URL("../execution-guest-recipient.ts", import.meta.url),
);
const codec = fileURLToPath(
	new URL("../execution-root-trust-read.ts", import.meta.url),
);
const authority = fileURLToPath(
	new URL(
		"../../../../packages/sandbox-core/src/execution-authority.ts",
		import.meta.url,
	),
);
export function guestReadDocker(...args: string[]): string {
	return execFileSync("docker", args, {
		encoding: "utf8",
		timeout: 15000,
		maxBuffer: 2 * 1024 * 1024,
	}).trim();
}
function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}
export interface GuestReadFixtureReply<T = unknown> {
	ok?: boolean;
	result?: T;
	error?: string;
	transportTimeout?: boolean;
	transportMalformed?: boolean;
	transportDenied?: boolean;
}
export function guestReadResult<T>(r: GuestReadFixtureReply<T>): T {
	if (!r.ok || r.result === undefined) {
		throw Error("Guest read fixture operation unavailable");
	}
	return r.result;
}
export interface GuestReadFixtureFacts {
	target: RootBootTarget;
	origin: string;
	now: number;
	calls: number;
	authCorrect: boolean;
	canonical: boolean;
	pathCorrect: boolean;
}
export interface GuestReadReaderShape {
	keys: string[];
	json: string;
	frozen: boolean;
}
export interface GuestReadPendingResult {
	states: string[];
	reused: string;
	calls: number;
}

const driver = String.raw`import fs from 'node:fs';import net from 'node:net';import https from 'node:https';import {createHash,randomUUID} from 'node:crypto';import {execFileSync} from 'node:child_process';import {ExecutionGuestRecipient} from ${JSON.stringify(recipient)};import {rootTrustReadRequestSchema} from ${JSON.stringify(codec)};import {executionSignedBytes} from ${JSON.stringify(authority)};
const base='/run/ploy/execution-controller',root=base+'/root-transport',fixture=JSON.parse(fs.readFileSync(base+'/fixture.json','utf8')),wall=Date.now.bind(Date),monotonic=performance.now.bind(performance);let offset=0,monoOffset=0;Date.now=()=>wall()+offset;Object.defineProperty(performance,'now',{value:()=>monotonic()+monoOffset});let mode='ok',digestExpected='',calls=0,authCorrect=true,canonical=true,pathCorrect=true,recipient,reader;const responses=new Set(),reads=new Map();
const server=https.createServer({key:fs.readFileSync(base+'/'+fixture.serverCert+'.key'),cert:fs.readFileSync(base+'/'+fixture.serverCert+'.crt')},(req,res)=>{responses.add(res);res.once('close',()=>responses.delete(res));let chunks=[];req.on('data',x=>chunks.push(x));req.once('end',()=>{try{calls++;const auth=req.headers.authorization??'',match=/^Root-Transport ([A-Za-z0-9_-]{43})$/.exec(auth);authCorrect&&=!!match&&Buffer.from(match[1],'base64url').toString('base64url')===match[1]&&createHash('sha256').update(Buffer.from(match[1],'base64url')).digest('hex')===digestExpected;pathCorrect&&=req.url==='/execution-backends/root-control-trust'&&req.method==='POST';const raw=Buffer.concat(chunks).toString('utf8'),q=rootTrustReadRequestSchema.parse(JSON.parse(raw));canonical&&=executionSignedBytes(q).toString('utf8')===raw;const now=Date.now(),reply={version:1,authorityClass:'root-control-trust-response',request:q,observedAt:now,expiresAt:Math.min(q.expiresAt,now+200),trust:fixture.trust};if(mode==='hang')return;if(mode==='early'){res.writeHead(200,{'Content-Length':'1000'});res.write('{');res.socket.destroy();return;}if(mode==='redirect'){res.writeHead(302,{Location:'https://127.0.0.1:1/never-follow'});res.end();return;}if(mode==='oversize'){res.end('x'.repeat(131073));return;}if(mode==='bad-echo')reply.request={...q,nonce:Buffer.alloc(32,0x33).toString('base64url')};if(mode==='ca-swap')fs.writeFileSync('/etc/ssl/certs/ca-certificates.crt',fs.readFileSync(base+'/bad.crt'));if(mode==='rollback')offset-=10000;if(mode==='wall-expiry')offset+=300;if(mode==='mono-expiry')monoOffset+=300;res.end(executionSignedBytes(reply));}catch{res.destroy();}});});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='https://127.0.0.1:'+server.address().port,state={organizationId:'org',projectId:'project',allocationId:'allocation',attemptId:'attempt',epoch:2,bootId:'runner-boot',physicalId:'_ploy:private-execution:v2:physical',scopeHash:'a'.repeat(64),recipeSha256:createHash('sha256').update(fs.readFileSync(base+'/controller.mjs')).digest('hex'),absoluteDeadline:Date.now()+120000,rootBootId:randomUUID(),controllerInstanceId:randomUUID(),pid:process.pid,processStart:fs.readFileSync('/proc/self/stat','utf8').split(') ')[1].split(' ')[19]};fs.writeFileSync(base+'/state.json',JSON.stringify(state),{flag:'wx',mode:0o400});const target={organizationId:state.organizationId,projectId:state.projectId,allocationId:state.allocationId,attemptId:state.attemptId,epoch:state.epoch,bootId:state.bootId,physicalSandboxId:state.physicalId,assignedScopeHash:state.scopeHash,platformControllerSha256:state.recipeSha256,rootBootId:state.rootBootId,controllerInstanceId:state.controllerInstanceId,originalExecutionExpiresAt:state.absoluteDeadline};recipient=new ExecutionGuestRecipient(JSON.stringify({target,trust:fixture.trust,operatorOrigin:origin}));
const wire=net.createServer({allowHalfOpen:true},socket=>{let text='';socket.on('data',x=>text+=x);socket.on('end',async()=>{try{const q=JSON.parse(text);let result;if(q.op==='facts')result={target,origin,now:Date.now(),calls,authCorrect,canonical,pathCorrect};else if(q.op==='observe')result=recipient.observe(q.challenge);else if(q.op==='provision'){digestExpected=q.digest;result=recipient.provision(JSON.stringify(q.payload));}else if(q.op==='reader'){reader=recipient.fixedMetadataReader();result={keys:Object.keys(reader),json:JSON.stringify(reader),frozen:Object.isFrozen(reader)};}else if(q.op==='read')result=await reader.readCurrentTrust();else if(q.op==='start-read'){const id=randomUUID();reads.set(id,{state:'pending'});reader.readCurrentTrust().then(value=>reads.set(id,{state:'resolved',value}),()=>reads.set(id,{state:'rejected'}));result={id};}else if(q.op==='result')result=reads.get(q.id);else if(q.op==='pending-invalidate'){mode='hang';const before=calls,a=recipient.fixedMetadataReader(),b=recipient.fixedMetadataReader(),outcomes=[a.readCurrentTrust().then(()=>"resolved",()=>"rejected"),b.readCurrentTrust().then(()=>"resolved",()=>"rejected")];const until=performance.now()+100;while(calls<before+2&&performance.now()<until)await new Promise(r=>setTimeout(r,1));if(q.kind==='quarantine'){state.rootBootId='tampered';fs.writeFileSync(base+'/state.json',JSON.stringify(state));try{recipient.status();}catch{}}else recipient.close();const resultStates=await Promise.race([Promise.all(outcomes),new Promise(r=>setTimeout(()=>r(['STILL-PENDING']),100))]);let reused='accepted';try{await a.readCurrentTrust();}catch{reused='denied';}result={states:resultStates,reused,calls:calls-before};}else if(q.op==='mode'){mode=q.mode;result={ok:true};}else if(q.op==='close'){recipient.close();result={ok:true};}else if(q.op==='quarantine'){state.rootBootId='tampered';fs.writeFileSync(base+'/state.json',JSON.stringify(state));try{recipient.status();}catch{}result={ok:true};}else if(q.op==='fault'){const path=q.kind.startsWith('secret')?root+'/transport.secret':q.kind.startsWith('receipt')?root+'/provision.receipt':'/etc/ssl/certs/ca-certificates.crt';if(q.kind.endsWith('fifo')){fs.unlinkSync(path);execFileSync('mkfifo',[path]);fs.chmodSync(path,q.kind.startsWith('secret')?0o600:0o400);}else if(q.kind==='missing-ca')fs.unlinkSync(path);else fs.writeFileSync(path,'tampered');result={ok:true};}else throw Error('unsupported');socket.end(JSON.stringify({ok:true,result}));}catch{socket.end(JSON.stringify({ok:false,error:'UNAVAILABLE'}));}});});await new Promise(resolve=>wire.listen(base+'/fixture.sock',resolve));fs.chmodSync(base+'/fixture.sock',0o600);fs.writeFileSync(base+'/fixture-ready','ready',{mode:0o400});`;

function syntheticProvision(
	o: RootRecipientObservation,
	origin: string,
	trust: ExecutionRegistrationPublicTrust,
	privateKey: KeyObject,
) {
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
		operatorOrigin: origin,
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
	const body = {
		version: 2 as const,
		authorityClass: "platform-controller-evidence" as const,
		platformIssuerId: "platform",
		keyId: "evidence",
		keyRevision: 1,
		registryRevision: 1,
		backendDeploymentId: trust.backendDeploymentId,
		purpose: "execution-recovery" as const,
		audience: `phantom:controller-evidence:${trust.backendDeploymentId}:v2`,
		observedAt: o.observedAt,
		kind: "controller-ready" as const,
		subject,
		platformControllerSha256: o.target.platformControllerSha256,
		registrationRevision: 1,
		allocationReceiptId: "PUBLIC-SYNTHETIC-NO-PROVIDER",
		providerObservationReceiptId: "PUBLIC-SYNTHETIC-NOT-PHYSICAL",
		challengeHash: "f".repeat(64),
	};
	const ready: ControllerReadyEvidence = {
			...body,
			signature: sign(null, executionSignedBytes(body), privateKey).toString(
				"base64url",
			),
		},
		now = Math.max(Date.now(), o.observedAt),
		expiresAt = Math.min(
			o.observedAt + 30000,
			now + 20000,
			o.target.originalExecutionExpiresAt,
		),
		pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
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
			providerObservationReceiptId: "PUBLIC-SYNTHETIC-HOST-OBSERVATION",
			issuedAt: now,
			expiresAt,
		},
		pem,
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
				platformIssuerId: "platform",
				keyId: "evidence",
				keyRevision: 1,
				registryRevision: 1,
				backendDeploymentId: trust.backendDeploymentId,
				context,
				recipientEvidenceHash: rootRecipientEvidenceHash(evidence),
				envelopeHash: rootTransportProvisionEnvelopeHash(envelope),
				issuedAt: now,
				expiresAt,
			},
			pem,
		);
	return { ticket, context, payload: { envelope, evidence, grant, ready } };
}

export function guestReadFixture(
	options: { serverCert?: "good" | "bad" | "wrong-host" } = {},
) {
	const serverCert = options.serverCert ?? "good",
		dir = mkdtempSync(join(tmpdir(), "ploy-independent-guest-read-")),
		hostKey = generateKeyPairSync("ed25519");
	let id: string | undefined;
	try {
		const delegationHash = "b".repeat(64),
			trust = executionRegistrationPublicTrustSchema.parse({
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
						publicKey: hostKey.publicKey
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
		for (const name of ["good", "bad", "wrong-host"]) {
			const result = spawnSync(
				"openssl",
				[
					"req",
					"-x509",
					"-newkey",
					"rsa:2048",
					"-nodes",
					"-days",
					"1",
					"-config",
					"/dev/null",
					"-subj",
					"/CN=fixture",
					"-addext",
					name === "wrong-host"
						? "subjectAltName=DNS:localhost"
						: "subjectAltName=IP:127.0.0.1",
					"-addext",
					"basicConstraints=critical,CA:TRUE",
					"-keyout",
					join(dir, name + ".key"),
					"-out",
					join(dir, name + ".crt"),
				],
				{ encoding: "utf8" },
			);
			if (result.status !== 0) {
				throw Error("Synthetic fixture TLS certificate generation failed");
			}
		}
		const require = createRequire(import.meta.url),
			builder = createRequire(require.resolve("vite"))("esbuild") as {
				buildSync: (options: Record<string, unknown>) => void;
			};
		builder.buildSync({
			stdin: {
				contents: driver,
				resolveDir: fileURLToPath(new URL("..", import.meta.url)),
				sourcefile: "independent-guest-read-driver.ts",
			},
			outfile: join(dir, "controller.mjs"),
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node22",
			mainFields: ["module", "main"],
		});
		const bundleHash = digest(readFileSync(join(dir, "controller.mjs")));
		writeFileSync(
			join(dir, "fixture.json"),
			JSON.stringify({ trust, serverCert }),
			{ mode: 0o400 },
		);
		id = guestReadDocker(
			"run",
			"--rm",
			"--pull=never",
			"-d",
			"--network=none",
			"--memory=384m",
			"--pids-limit=64",
			"--label=suneiro.owner=independent-guest-read",
			"node:22-bookworm-slim",
			"node",
			"-e",
			"setInterval(()=>{},1000)",
		);
		const container = id,
			exec = (...args: string[]) => guestReadDocker("exec", container, ...args);
		exec("mkdir", "-p", "-m", "700", base);
		exec("chmod", "755", "/run/ploy");
		for (const name of [
			"controller.mjs",
			"fixture.json",
			"good.crt",
			"good.key",
			"bad.crt",
			"bad.key",
			"wrong-host.crt",
			"wrong-host.key",
		]) {
			guestReadDocker("cp", join(dir, name), `${container}:${base}/${name}`);
			exec("chown", "0:0", `${base}/${name}`);
			exec("chmod", "400", `${base}/${name}`);
		}
		exec("mkdir", "-p", "/etc/ssl/certs");
		exec("chmod", "755", "/etc/ssl", "/etc/ssl/certs");
		// Synthetic local-TLS key files are fixture-only; no platform/backend private signer enters Guest.
		guestReadDocker(
			"cp",
			join(dir, serverCert === "wrong-host" ? "wrong-host.crt" : "good.crt"),
			`${container}:/etc/ssl/certs/ca-certificates.crt`,
		);
		exec("chown", "0:0", "/etc/ssl/certs/ca-certificates.crt");
		exec("chmod", "644", "/etc/ssl/certs/ca-certificates.crt");
		guestReadDocker(
			"exec",
			"-d",
			container,
			"node",
			"-e",
			`const fs=require('node:fs'),fd=fs.openSync('${base}/fixture-log','wx',0o600);require('node:child_process').spawn('node',['${base}/controller.mjs','serve'],{stdio:['ignore',fd,fd],env:{PATH:'/usr/local/bin:/usr/bin:/bin'}});`,
		);
		exec(
			"node",
			"--input-type=module",
			"-e",
			`import fs from 'node:fs';const end=Date.now()+4000;while(!fs.existsSync('${base}/fixture-ready')){if(Date.now()>end)throw Error(fs.readFileSync('${base}/fixture-log','utf8'));await new Promise(r=>setTimeout(r,10));}`,
		);
		const call = <T = unknown>(
			query: Record<string, unknown>,
			uid?: number,
		): GuestReadFixtureReply<T> =>
			JSON.parse(
				guestReadDocker(
					"exec",
					...(uid === undefined ? [] : ["--user", `${uid}:${uid}`]),
					container,
					"node",
					"--input-type=module",
					"-e",
					`import net from 'node:net';let out='',done=false;const socket=net.createConnection('${base}/fixture.sock');const finish=v=>{if(done)return;done=true;clearTimeout(timer);socket.destroy();process.stdout.write(JSON.stringify(v));};const timer=setTimeout(()=>finish({transportTimeout:true}),900);socket.on('data',b=>out+=b);socket.on('end',()=>{try{finish(JSON.parse(out));}catch{finish({transportMalformed:true});}});socket.on('error',()=>finish({transportDenied:true}));socket.end(Buffer.from(process.argv[1],'base64'));`,
					Buffer.from(JSON.stringify(query)).toString("base64"),
				),
			) as GuestReadFixtureReply<T>;
		const facts = () =>
			guestReadResult(call<GuestReadFixtureFacts>({ op: "facts" }));
		const commit = () => {
			const observation = guestReadResult(
					call<RootRecipientObservation>({
						op: "observe",
						challenge: randomBytes(32).toString("base64url"),
					}),
				),
				prepared = syntheticProvision(
					observation,
					facts().origin,
					trust,
					hostKey.privateKey,
				);
			try {
				const receipt = guestReadResult(
					call<{
						state: "committed";
						provisionId: string;
						envelopeHash: string;
						ticketHash: string;
					}>({
						op: "provision",
						payload: prepared.payload,
						digest: digest(prepared.ticket),
					}),
				);
				return { receipt, context: prepared.context };
			} finally {
				prepared.ticket.fill(0);
			}
		};
		return {
			id: container,
			exec,
			call,
			facts,
			commit,
			bundleHash,
			close() {
				try {
					guestReadDocker("stop", "--time=1", container);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			},
		};
	} catch (error) {
		try {
			if (id) {
				guestReadDocker("stop", "--time=1", id);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		throw error;
	}
}
