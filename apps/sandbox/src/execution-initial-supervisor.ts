import { createHash } from "node:crypto";

import { z } from "zod";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const time = z.number().int().nonnegative().safe();
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const actor = z
	.object({
		taskId: id,
		attemptId: id,
		epoch: z.literal(1),
		bootId: id,
		conversationId: id,
		executionExpiresAt: time,
	})
	.strict();
const https = z
	.string()
	.max(2048)
	.refine((value) => {
		try {
			const u = new URL(value);
			return (
				u.protocol === "https:" &&
				!u.username &&
				!u.password &&
				!u.search &&
				!u.hash &&
				u.href.replace(/\/$/, "") === value
			);
		} catch {
			return false;
		}
	});
export const executionInitialSupervisorInputSchema = z
	.object({
		version: z.literal(1),
		operation: z.enum(["reserve", "install", "start", "observe"]),
		startId: hash,
		requestHash: hash,
		initialDescriptorHash: hash,
		actor,
		initialAgentHash: hash,
		sourceApiUrl: https,
		runtimeSha256: hash,
		configSha256: hash,
		configByteLength: z.number().int().min(1).max(65536),
		startIssuedAt: time,
		startExpiresAt: time,
		issuedAt: time,
		expiresAt: time,
		challenge: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
		stagingId: z
			.string()
			.regex(
				/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
			),
	})
	.strict()
	.refine(
		(v) =>
			v.startExpiresAt > v.startIssuedAt &&
			v.startExpiresAt - v.startIssuedAt <= 30000 &&
			v.startExpiresAt <= v.actor.executionExpiresAt &&
			v.expiresAt > v.issuedAt &&
			v.expiresAt - v.issuedAt <= 3000,
	);
export type ExecutionInitialSupervisorInput = z.infer<
	typeof executionInitialSupervisorInputSchema
>;
export const executionInitialSupervisorObservationSchema = z
	.object({
		version: z.literal(1),
		sourceSha256: hash,
		operation: z.enum(["reserve", "install", "start", "observe"]),
		startId: hash,
		requestHash: hash,
		initialDescriptorHash: hash,
		actor,
		initialAgentHash: hash,
		runtimeSha256: hash,
		configSha256: hash.nullable(),
		challenge: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
		issuedAt: time,
		expiresAt: time,
		observedAt: time,
		phase: z.enum(["reserved", "installed", "started", "exited", "unknown"]),
		process: z
			.object({
				pid: z.number().int().positive(),
				startTicks: z.string().regex(/^[0-9]+$/),
				pgid: z.number().int().positive(),
			})
			.strict()
			.nullable(),
	})
	.strict();
export type ExecutionInitialSupervisorObservation = z.infer<
	typeof executionInitialSupervisorObservationSchema
>;
export function parseExecutionInitialSupervisorInput(
	raw: unknown,
): ExecutionInitialSupervisorInput {
	try {
		plainData(raw);
		return executionInitialSupervisorInputSchema.parse(raw);
	} catch {
		throw new Error("EXECUTION_INITIAL_SUPERVISOR_INVALID");
	}
}
export function parseExecutionInitialSupervisorObservation(
	raw: unknown,
): ExecutionInitialSupervisorObservation {
	try {
		plainData(raw);
		return executionInitialSupervisorObservationSchema.parse(raw);
	} catch {
		throw new Error("EXECUTION_INITIAL_SUPERVISOR_INVALID");
	}
}

/** Fixed Root IO, not authority. Only the independently authenticated original Host RAM owner invokes it. */
export const executionInitialSupervisorSource = String.raw`"use strict";
(async()=>{
const fs=require('node:fs'),crypto=require('node:crypto'),cp=require('node:child_process');
const C=fs.constants,R='/opt/phantom/runtime/index.mjs',K='/var/lib/phantom/task.json',D='/var/lib/phantom/initial-runtime',N='/opt/phantom/node-v24.14.0/bin/node',I='/var/lib/phantom/recipe-inventory.json';
const fail=()=>{throw Error('EXECUTION_INITIAL_SUPERVISOR_UNKNOWN')};
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const canonical=v=>JSON.stringify(v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,JSON.parse(canonical(v[k]))])):Array.isArray(v)?v.map(x=>JSON.parse(canonical(x))):v);
const eq=(a,b)=>canonical(a)===canonical(b);
const keys=(v,ks)=>{if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join(',')!==ks.split(',').sort().join(','))fail()};
const h=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const t=v=>Number.isSafeInteger(v)&&v>=0;
const ident=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v);
const https=v=>{try{const u=new URL(v);return typeof v==='string'&&v.length<=2048&&u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash&&u.href.replace(/\/$/,'')===v}catch{return false}};
const absent=p=>{try{fs.lstatSync(p);fail()}catch(e){if(e.code!=='ENOENT')fail()}};
const protectedDir=p=>{const s=fs.lstatSync(p);if(!s.isDirectory()||s.uid!==0||s.gid!==0||(s.mode&0o022))fail()};
const parents=p=>{let q='';for(const x of p.split('/').slice(1,-1)){q+='/'+x;protectedDir(q)}};
const dirsync=p=>{const f=fs.openSync(p,C.O_RDONLY|C.O_DIRECTORY|C.O_NOFOLLOW);try{fs.fsyncSync(f)}finally{fs.closeSync(f)}};
const read=(p,max,uid,mode)=>{const f=fs.openSync(p,C.O_RDONLY|C.O_NONBLOCK|C.O_NOFOLLOW);try{const a=fs.fstatSync(f);if(!a.isFile()||a.nlink!==1||a.uid!==uid||a.gid!==uid||(mode===-1?![0o600,0o644].includes(a.mode&0o7777):(a.mode&0o7777)!==mode)||a.size>max||a.size<1)fail();const b=Buffer.alloc(a.size+1);let n=0;for(;;){const z=fs.readSync(f,b,n,b.length-n,null);if(z===0)break;n+=z;if(n>=b.length)fail()}const s=fs.fstatSync(f),l=fs.lstatSync(p);for(const k of ['dev','ino','size','mtimeMs','ctimeMs','nlink','uid','gid','mode'])if(a[k]!==s[k]||s[k]!==l[k])fail();if(n!==a.size)fail();return b.subarray(0,n)}finally{fs.closeSync(f)}};
const write=(p,v)=>{const b=Buffer.from(canonical(v)),f=fs.openSync(p,C.O_WRONLY|C.O_CREAT|C.O_EXCL|C.O_NOFOLLOW,0o600);try{fs.writeFileSync(f,b);fs.fsyncSync(f)}finally{fs.closeSync(f)}dirsync(D)};
const json=p=>JSON.parse(read(p,131072,0,0o600));
const proc=pid=>{const s=fs.readFileSync('/proc/'+pid+'/stat','utf8'),v=s.slice(s.lastIndexOf(')')+2).trim().split(/\s+/),status=fs.readFileSync('/proc/'+pid+'/status','utf8'),uid=status.match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m),gid=status.match(/^Gid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m),argv=fs.readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0').filter(Boolean);if(!uid||!gid)fail();return {pid:Number(pid),startTicks:v[19],pgid:Number(v[2]),state:v[0],uids:uid.slice(1).map(Number),gids:gid.slice(1).map(Number),argv,exe:fs.readlinkSync('/proc/'+pid+'/exe')}};
const census=()=>{for(const p of fs.readdirSync('/proc')){if(!/^\d+$/.test(p))continue;let v;try{v=proc(p)}catch(e){if(!fs.existsSync('/proc/'+p))continue;fail()}if(v.uids.some(x=>x===10001||x===10002))fail();if(v.argv.includes(R))fail()}};
const encoded=process.argv[1];if(process.argv.length!==2||typeof encoded!=='string'||encoded.length>21846||!/^[A-Za-z0-9_-]+$/.test(encoded))fail();const bytes=Buffer.from(encoded,'base64url');if(bytes.length>16384||bytes.toString('base64url')!==encoded)fail();const raw=bytes.toString('utf8'),q=JSON.parse(raw);if(canonical(q)!==raw)fail();const ei=process.execArgv.indexOf('-e');if(ei<0||typeof process.execArgv[ei+1]!=='string')fail();const sourceSha256=sha(process.execArgv[ei+1]);
keys(q,'version,operation,startId,requestHash,initialDescriptorHash,actor,initialAgentHash,sourceApiUrl,runtimeSha256,configSha256,configByteLength,startIssuedAt,startExpiresAt,issuedAt,expiresAt,challenge,stagingId');
keys(q.actor,'taskId,attemptId,epoch,bootId,conversationId,executionExpiresAt');
if(q.version!==1||!['reserve','install','start','observe'].includes(q.operation)||!['startId','requestHash','initialDescriptorHash','initialAgentHash','runtimeSha256','configSha256'].every(k=>h(q[k]))||!['taskId','attemptId','bootId','conversationId'].every(k=>ident(q.actor[k]))||q.actor.epoch!==1||!t(q.actor.executionExpiresAt)||!https(q.sourceApiUrl)||!Number.isSafeInteger(q.configByteLength)||q.configByteLength<1||q.configByteLength>65536||!['startIssuedAt','startExpiresAt','issuedAt','expiresAt'].every(k=>t(q[k]))||q.startExpiresAt<=q.startIssuedAt||q.startExpiresAt-q.startIssuedAt>30000||q.startExpiresAt>q.actor.executionExpiresAt||q.expiresAt<=q.issuedAt||q.expiresAt-q.issuedAt>3000||typeof q.challenge!=='string'||!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(q.challenge)||typeof q.stagingId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(q.stagingId))fail();
if(process.platform!=='linux'||process.version!=='v24.14.0'||process.getuid()!==0||process.geteuid()!==0||process.getgid()!==0)fail();
parents(N);const ns=fs.lstatSync(N);if(!ns.isFile()||ns.uid!==0||ns.gid!==0||ns.nlink!==1||(ns.mode&0o6022)||!(ns.mode&0o111)||fs.realpathSync(process.execPath)!==N||fs.realpathSync('/usr/local/bin/node')!==N)fail();
protectedDir('/');parents('/usr/local/bin/node');const link=fs.lstatSync('/usr/local/bin/node');if(!link.isSymbolicLink()||link.uid!==0||link.gid!==0||fs.readlinkSync('/usr/local/bin/node')!==N)fail();protectedDir('/home');parents(R);parents(K);const runtime=()=>{const b=read(R,16777216,0,0o444);if(sha(b)!==q.runtimeSha256)fail();return sha(b)};
runtime();const inventory=JSON.parse(read(I,65536,0,0o600));
if(inventory.schemaVersion!==1||inventory.sourceKind!=='boat-setup'||inventory.runtimeSha256!==q.runtimeSha256||inventory.node!=='v24.14.0'||inventory.uid!==10001||inventory.gid!==10001||inventory.noNewPrivs!==true||inventory.agentCapabilitiesEmpty!==true||inventory.journalRootPrivate!==true||inventory.providerCredentials!==false||inventory.acpInitializeOnly!==true)fail();
const boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),mono=()=>Number(process.hrtime.bigint()/1000000n),callMono=mono(),callWall=Date.now();
const fresh=()=>{const w=Date.now(),m=mono();if(w<callWall||m<callMono||w<q.issuedAt||w>=q.expiresAt||m-callMono>=q.expiresAt-callWall)fail()};fresh();
const original={...q};for(const k of ['operation','issuedAt','expiresAt','challenge'])delete original[k];
const budget=a=>{fresh();const w=Date.now(),m=mono();if(a.boot!==boot||w<a.wall||m<a.mono||w<q.startIssuedAt||w>=q.startExpiresAt||m-a.mono>=q.startExpiresAt-a.wall||Math.abs((w-a.wall)-(m-a.mono))>1000)fail()};
const S='/home/user/.ploy-phantom-staging',stage=S+'/'+q.stagingId,source=stage+'/0.json';
const sdkHome=()=>{const s=fs.lstatSync('/home/user');if(!s.isDirectory()||s.uid!==1000||s.gid!==1000||(s.mode&0o022))fail()};sdkHome();
const sdkDir=p=>{const s=fs.lstatSync(p);if(!s.isDirectory()||s.uid!==1000||s.gid!==1000||(s.mode&0o7777)!==0o700)fail()};
if(q.operation==='reserve'){
 census();absent(K);absent(D);budget({boot,wall:callWall,mono:callMono});
 fs.mkdirSync(D,{mode:0o700});dirsync('/var/lib/phantom');protectedDir(D);write(D+'/intent.json',{original,boot,wall:callWall,mono:callMono});
 const home=fs.lstatSync('/home/user');if(!home.isDirectory()||home.uid!==1000||home.gid!==1000||(home.mode&0o022))fail();
 try{fs.mkdirSync(S,{mode:0o700});fs.chownSync(S,1000,1000)}catch(e){if(e.code!=='EEXIST')fail()}sdkDir(S);
 fs.mkdirSync(stage,{mode:0o700});fs.chownSync(stage,1000,1000);sdkDir(stage);dirsync(S);fresh();
}else{protectedDir(D)}
const intent=json(D+'/intent.json');keys(intent,'original,boot,wall,mono');if(!eq(intent.original,original))fail();
if(q.operation!=='observe')budget(intent);
const config=()=>{const b=read(K,65536,0,0o600);if(b.length!==q.configByteLength||sha(b)!==q.configSha256)fail();return b};
const validate=b=>{const v=JSON.parse(b.toString('utf8'));if(canonical(v)!==b.toString('utf8'))fail();keys(v,'apiUrl,token,taskId,agent,cwd,journalDir,uid,gid,env,inference,initialExecution');if(v.apiUrl!==q.sourceApiUrl||v.taskId!==q.actor.taskId||typeof v.token!=='string'||!v.token||v.token.includes('\0')||v.cwd!=='/workspace/repo'||v.journalDir!=='/var/lib/phantom/journal'||v.uid!==10001||v.gid!==10001||v.inference!==true)fail();keys(v.env,'');const a=v.agent;if(!a||typeof a!=='object')fail();keys(a,Object.hasOwn(a,'effort')?'family,credentialSource,model,effort,plan':'family,credentialSource,model,plan');if(!['claude','codex','opencode'].includes(a.family)||a.credentialSource!=='ploy_ai'||typeof a.model!=='string'||!a.model.trim()||a.model.length>200||typeof a.plan!=='boolean'||(Object.hasOwn(a,'effort')&&(typeof a.effort!=='string'||a.effort.length>80)))fail();keys(v.initialExecution,'taskId,attemptId,epoch,bootId,conversationId,executionExpiresAt,initialAgentHash,publicSource');const {initialAgentHash,publicSource,...actual}=v.initialExecution;if(!eq(actual,q.actor)||initialAgentHash!==q.initialAgentHash||sha(canonical({domain:'ploy-execution:initial-agent:v2',value:a}))!==q.initialAgentHash)fail();keys(publicSource,'repositoryId,url,revision');if(!ident(publicSource.repositoryId)||!https(publicSource.url)||!/^[a-f0-9]{40}$/.test(publicSource.revision))fail()};
const installed=()=>{const v=json(D+'/installed.json');keys(v,'original,configSha256');if(!eq(v.original,original)||v.configSha256!==q.configSha256)fail();validate(config());absent(stage)};
if(q.operation==='install'){
 census();absent(K);absent(D+'/installed.json');sdkDir(S);sdkDir(stage);const b=read(source,65536,1000,-1);if(b.length!==q.configByteLength||sha(b)!==q.configSha256)fail();validate(b);budget(intent);
 const f=fs.openSync(K,C.O_WRONLY|C.O_CREAT|C.O_EXCL|C.O_NOFOLLOW,0o600);try{fs.writeFileSync(f,b);fs.fsyncSync(f)}finally{fs.closeSync(f)}dirsync('/var/lib/phantom');validate(config());
 fs.unlinkSync(source);absent(source);fs.rmdirSync(stage);absent(stage);dirsync(S);budget(intent);write(D+'/installed.json',{original,configSha256:q.configSha256});
}
if(q.operation==='start'){
 installed();runtime();census();absent(D+'/started.json');budget(intent);write(D+'/start-barrier.json',{original});budget(intent);
 const child=cp.spawn(process.execPath,['--no-addons','--use-openssl-ca',R,K],{detached:true,stdio:'ignore',cwd:'/',env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/root'},uid:0,gid:0});
 const pid=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('spawn',()=>resolve(child.pid))});child.unref();
 const v=proc(pid);if(v.uids.some(x=>x!==0)||v.gids.some(x=>x!==0)||v.exe!==N||v.pgid!==pid||!eq(v.argv,[N,'--no-addons','--use-openssl-ca',R,K])||v.state==='Z')fail();
 write(D+'/started.json',{original,process:{pid:v.pid,startTicks:v.startTicks,pgid:v.pgid}});fresh();
}
let phase='reserved',processInfo=null,configSha256=null;
if(fs.existsSync(K)){validate(config());configSha256=q.configSha256;phase='unknown'}
if(fs.existsSync(D+'/installed.json')){installed();configSha256=q.configSha256;phase='installed'}
if(fs.existsSync(D+'/start-barrier.json')){const b=json(D+'/start-barrier.json');keys(b,'original');if(!eq(b.original,original))fail();phase='unknown'}
if(fs.existsSync(D+'/started.json')){const s=json(D+'/started.json');keys(s,'original,process');keys(s.process,'pid,startTicks,pgid');if(!eq(s.original,original)||!Number.isSafeInteger(s.process.pid)||s.process.pid<1||!Number.isSafeInteger(s.process.pgid)||s.process.pgid!==s.process.pid||!/^[0-9]+$/.test(s.process.startTicks))fail();phase='exited';try{const v=proc(s.process.pid);if(v.startTicks===s.process.startTicks&&v.pgid===s.process.pgid&&v.uids.every(x=>x===0)&&v.gids.every(x=>x===0)&&v.exe===N&&eq(v.argv,[N,'--no-addons','--use-openssl-ca',R,K])&&v.state!=='Z'){phase='started';processInfo=s.process}}catch(e){if(fs.existsSync('/proc/'+s.process.pid))fail()}}
fresh();process.stdout.write(JSON.stringify({version:1,sourceSha256,operation:q.operation,startId:q.startId,requestHash:q.requestHash,initialDescriptorHash:q.initialDescriptorHash,actor:q.actor,initialAgentHash:q.initialAgentHash,runtimeSha256:runtime(),configSha256,challenge:q.challenge,issuedAt:q.issuedAt,expiresAt:q.expiresAt,observedAt:Date.now(),phase,process:processInfo}));
})().catch(()=>{process.stderr.write('EXECUTION_INITIAL_SUPERVISOR_UNKNOWN');process.exitCode=1});`;
export const executionInitialSupervisorSha256 = createHash("sha256")
	.update(executionInitialSupervisorSource)
	.digest("hex");
function plainData(value: unknown, depth = 0): void {
	if (depth > 12) {
		throw new Error("EXECUTION_INITIAL_SUPERVISOR_INVALID");
	}
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean" ||
		(typeof value === "number" && Number.isSafeInteger(value))
	) {
		return;
	}
	if (
		typeof value !== "object" ||
		Object.getPrototypeOf(value) !== Object.prototype
	) {
		throw new Error("EXECUTION_INITIAL_SUPERVISOR_INVALID");
	}
	const descriptors = Object.getOwnPropertyDescriptors(value);
	if (
		Reflect.ownKeys(value).length > 32 ||
		Reflect.ownKeys(value).length !== Object.keys(descriptors).length
	) {
		throw new Error("EXECUTION_INITIAL_SUPERVISOR_INVALID");
	}
	for (const field of Object.values(descriptors)) {
		if (!Object.hasOwn(field, "value") || !field.enumerable) {
			throw new Error("EXECUTION_INITIAL_SUPERVISOR_INVALID");
		}
		plainData(field.value, depth + 1);
	}
}
