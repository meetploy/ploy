import { createHash } from "node:crypto";

/** Runs as root through the provider's private file channel, never through agent argv. */
export const PRIVATE_PROFILE_HELPER_SOURCE = String.raw`
import fs from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
const ROOT='/run/ploy';
const STATE='/var/lib/ploy/agent-state';
const UID=10001;
const ID=/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const NAME=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function fail(code){throw new Error(code)}
function id(value){if(typeof value!=='string'||!ID.test(value))fail('PROFILE_INVALID');return value}
function sealDir(dir,mode=0o550,gid=UID){
 const root=fs.lstatSync('/');if(root.uid!==0||!root.isDirectory()||(root.mode&0o022)!==0)fail('PROTECTION_UNAVAILABLE');
 const parts=dir.split('/').filter(Boolean);let p='';
 for(let i=0;i<parts.length;i++){
  p+='/'+parts[i];
  try{fs.mkdirSync(p,{mode:0o755})}catch(e){if(e.code!=='EEXIST')throw e}
  const st=fs.lstatSync(p);
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==0||(st.mode&0o022)!==0)fail('PROTECTION_UNAVAILABLE');
 }
 fs.chownSync(dir,0,gid);fs.chmodSync(dir,mode);
}
function writeNew(file,content,mode=0o400,gid=0){
 const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,mode);
 try{fs.fchownSync(fd,0,gid);fs.writeFileSync(fd,content);fs.fchmodSync(fd,mode);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
}
function readState(leaseId){
 id(leaseId);const file=ROOT+'/leases/'+leaseId+'.json';
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 try{const st=fs.fstatSync(fd);if(st.uid!==0||!st.isFile()||(st.mode&0o077)!==0)fail('LEASE_INVALID');return JSON.parse(fs.readFileSync(fd,'utf8'))}finally{fs.closeSync(fd)}
}
function fenced(state){return fs.existsSync(ROOT+'/fences/'+state.leaseId)||Date.now()>=state.expiresAt}
function actorPids(){
 const pids=[];
 for(const name of fs.readdirSync('/proc')){
  if(!/^\d+$/.test(name))continue;
  try{const text=fs.readFileSync('/proc/'+name+'/status','utf8');const uid=/^Uid:\s+(\d+)/m.exec(text);const state=/^State:\s+(\S)/m.exec(text);if(Number(uid?.[1])===UID&&state?.[1]!=='Z')pids.push(Number(name))}catch(e){if(e.code!=='ENOENT'&&e.code!=='ESRCH')throw e}
 }
 return pids;
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function lockAdmission(state){
 const fd=fs.openSync(ROOT+'/admission/'+id(state.leaseId)+'.lock',fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW,0o600);
 const st=fs.fstatSync(fd);if(!st.isFile()||st.uid!==0||(st.mode&0o077)!==0){fs.closeSync(fd);fail('LEASE_INVALID')}
 const result=spawnSync('/usr/bin/flock',['-x','-w','5','3'],{stdio:['ignore','ignore','ignore',fd],timeout:6000});
 if(result.status!==0){fs.closeSync(fd);fail('REVOCATION_INCOMPLETE')}
 return ()=>{try{spawnSync('/usr/bin/flock',['-u','3'],{stdio:['ignore','ignore','ignore',fd],timeout:1000})}finally{fs.closeSync(fd)}};
}
async function revoke(state,reason='revoked'){
 const unlock=lockAdmission(state);
 try{
 const fence=ROOT+'/fences/'+id(state.leaseId);
 try{writeNew(fence,'revoked\n')}catch(e){if(e.code!=='EEXIST')throw e}
 for(let i=0;i<10;i++){
  // Kernel UID permission checks avoid root PID-reuse signaling races. The protected root watchdog owns/retries this fixed helper.
  spawnSync('/usr/bin/setpriv',['--reuid='+UID,'--regid='+UID,'--clear-groups','--no-new-privs','--bounding-set=-all','/bin/sh','-c','kill -STOP -1; kill -KILL -1'],{stdio:'ignore',env:{PATH:'/usr/bin:/bin'},timeout:250,killSignal:'SIGKILL'});
  if(actorPids().length===0){await sleep(25);if(actorPids().length===0)break}
  await sleep(10);
 }
 if(actorPids().length!==0)fail('REVOCATION_INCOMPLETE');
 const dir=ROOT+'/private-profiles/'+id(state.profileId);
 fs.rmSync(dir,{recursive:true,force:true});
 const receipt={sandboxId:state.sandboxId,leaseId:state.leaseId,scopeHash:state.scopeHash,stopped:true,descendantsStopped:true,profileRemoved:!fs.existsSync(dir),fenceInstalled:fs.existsSync(fence),protectionKind:'root-owned-file'};
 const receiptFile=ROOT+'/leases/'+state.leaseId+'.stop';
 try{writeNew(receiptFile,JSON.stringify({receipt,reason,watchdogDeadline:state.expiresAt,observedAt:Date.now(),actorCount:actorPids().length}))}catch(e){if(e.code!=='EEXIST')throw e}
 return receipt;
 }finally{unlock()}
}
function actorArgs(code){return ['--reuid='+UID,'--regid='+UID,'--clear-groups','--no-new-privs','--bounding-set=-all',process.execPath,'--input-type=module','-e',code]}
function actorEnv(state){const home=STATE+'/'+state.leaseId;return {PATH:'/usr/local/bin:/usr/bin:/bin',HOME:home,XDG_CONFIG_HOME:home+'/config',XDG_DATA_HOME:home+'/data',XDG_CACHE_HOME:home+'/cache',TMPDIR:home+'/tmp'}}
function kernelProof(dir,state){
 const file=dir+'/.kernel-proof';writeNew(file,'dummy-kernel-proof',0o440,UID);
 const code="import fs from 'node:fs';const p="+JSON.stringify(file)+";const d="+JSON.stringify(dir)+";const denied=[];const attempt=(name,f)=>{try{f();process.exit(41)}catch(e){if(!['EACCES','EPERM','EROFS'].includes(e.code))process.exit(42);denied.push(name)}};if(process.getuid()!==10001||process.getgid()!==10001||process.getgroups().some(g=>g!==10001))process.exit(43);const s=fs.readFileSync('/proc/self/status','utf8');if(!/^NoNewPrivs:\\s+1$/m.test(s)||!/^CapEff:\\s+0+$/m.test(s))process.exit(44);if(fs.readFileSync(p,'utf8')!=='dummy-kernel-proof')process.exit(45);attempt('write',()=>fs.writeFileSync(p,'changed'));attempt('chmod',()=>fs.chmodSync(p,0o600));attempt('unlink',()=>fs.unlinkSync(p));attempt('rename',()=>fs.renameSync(p,p+'.new'));attempt('parentRename',()=>fs.renameSync(d,d+'.new'));attempt('symlink',()=>fs.symlinkSync('/tmp',d+'/alias'));try{fs.writeFileSync('/tmp/ploy-proc/.actor-write','bad');process.exit(46)}catch(e){if(!['EACCES','EPERM','EROFS'].includes(e.code))throw e};fs.writeFileSync(process.env.HOME+'/writable','ok');console.log(JSON.stringify({uid:process.getuid(),noNewPrivs:true,denied}))";
 const result=spawnSync('/usr/bin/setpriv',actorArgs(code),{encoding:'utf8',env:actorEnv(state),timeout:10000,maxBuffer:4096});
 if(result.status!==0||result.error)fail('PROTECTION_UNAVAILABLE');
 const proof=JSON.parse(result.stdout);
 if(fs.readFileSync(file,'utf8')!=='dummy-kernel-proof'||proof.denied.length!==6)fail('PROTECTION_UNAVAILABLE');
 fs.unlinkSync(file);
 const parent=fs.lstatSync(dir);
 for(const name of fs.readdirSync(dir)){
  const st=fs.lstatSync(dir+'/'+name);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.uid!==0||st.gid!==UID||(st.mode&0o777)!==0o440)fail('PROTECTION_UNAVAILABLE');
 }
 if(parent.uid!==0||parent.gid!==UID||(parent.mode&0o777)!==0o550)fail('PROTECTION_UNAVAILABLE');
 return {kind:'linux-kernel-root-owned-file',sourceKind:'root-owned-file',uid:UID,agentUid:UID,agentGid:UID,noNewPrivs:true,clearedGroups:true,effectiveCapabilitiesEmpty:true,writableStateSeparated:true,platformControlWriteDenied:true,agentReadAllowed:true,agentWriteDenied:true,agentUnlinkDenied:true,agentRenameDenied:true,agentChmodDenied:true,fileUid:0,fileGid:UID,fileMode:'0440',fileLinks:1,fileSymlink:false,parentUid:0,parentGid:UID,parentMode:'0550',ancestorsRootProtected:true,denied:proof.denied};
}
async function armWatchdog(state,helper){
 const child=spawn(process.execPath,[helper,'watch',state.leaseId],{detached:true,stdio:['ignore','ignore','ignore','ipc'],env:{PATH:'/usr/bin:/bin'}});
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('PROTECTION_UNAVAILABLE'))},5000);child.once('error',()=>{clearTimeout(timer);reject(new Error('PROTECTION_UNAVAILABLE'))});child.once('exit',()=>{clearTimeout(timer);reject(new Error('PROTECTION_UNAVAILABLE'))});child.once('message',message=>{clearTimeout(timer);if(message!=='ready')return reject(new Error('PROTECTION_UNAVAILABLE'));resolve()})});
 child.disconnect();child.unref();
 const file=ROOT+'/leases/'+state.leaseId+'.watch';const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW,0o400);
 try{const st=fs.fstatSync(fd);if(!st.isFile()||st.uid!==0||st.nlink!==1||(st.mode&0o077)!==0)fail('PROTECTION_UNAVAILABLE');fs.ftruncateSync(fd,0);fs.writeFileSync(fd,String(child.pid));fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
 return child;
}
function watchdogAlive(state){
 try{const pid=Number(fs.readFileSync(ROOT+'/leases/'+state.leaseId+'.watch','utf8'));if(!Number.isSafeInteger(pid)||pid<2)return false;const status=fs.readFileSync('/proc/'+pid+'/status','utf8');const args=fs.readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0');return /^Uid:\s+0\s/m.test(status)&&args[1]===ROOT+'/controls/'+state.leaseId+'.mjs'&&args[2]==='watch'&&args[3]===state.leaseId}catch{return false}
}
function rootExecutable(file){
 for(const target of [file,fs.realpathSync(file)]){
  let p='';for(const part of target.split('/').filter(Boolean)){p+='/'+part;const st=fs.lstatSync(p);if(st.uid!==0||(!st.isSymbolicLink()&&(st.mode&0o022)!==0))fail('PROTECTION_UNAVAILABLE')}
 }
 const st=fs.statSync(file);if(!st.isFile()||st.nlink!==1)fail('PROTECTION_UNAVAILABLE');
}
function sealPlatformControl(uid,gid){
 if(!Number.isSafeInteger(uid)||!Number.isSafeInteger(gid)||uid<0||gid<0||uid===UID||gid===UID||uid>4294967294||gid>4294967294)fail('PROTECTION_UNAVAILABLE');
 const parent=fs.lstatSync('/tmp');if(!parent.isDirectory()||parent.isSymbolicLink()||parent.uid!==0||((parent.mode&0o022)!==0&&(parent.mode&0o1000)===0))fail('PROTECTION_UNAVAILABLE');
 const dir='/tmp/ploy-proc';let created=false;try{fs.mkdirSync(dir,{mode:0o700});created=true}catch(e){if(e.code!=='EEXIST')throw e}
 const st=fs.lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink()||![0,uid].includes(st.uid)||(!created&&(st.mode&0o077)!==0))fail('PROTECTION_UNAVAILABLE');
 fs.chownSync(dir,uid,gid);fs.chmodSync(dir,0o700);
}
async function install(input){
 for(const file of [process.execPath,'/usr/bin/setpriv','/usr/bin/flock','/usr/bin/env','/bin/sh'])rootExecutable(file);
 if(actorPids().length!==0)fail('PROTECTION_UNAVAILABLE');
 if(process.getuid()!==0)fail('PROTECTION_UNAVAILABLE');
 for(const value of [input.leaseId,input.profileId,input.sandboxId])id(value);
 if(typeof input.scopeHash!=='string'||!/^[a-f0-9]{64}$/.test(input.scopeHash))fail('LEASE_INVALID');
 if(!Number.isSafeInteger(input.expiresAt)||input.expiresAt<=Date.now()+1000)fail('LEASE_EXPIRED');
 if(!Array.isArray(input.files)||input.files.length<1||input.files.length>16)fail('PROFILE_INVALID');
 const names=new Set();let bytes=0;const files=[];
 for(const file of input.files){
  if(!file||typeof file.name!=='string'||!NAME.test(file.name)||names.has(file.name)||typeof file.contentBase64!=='string'||file.contentBase64.length>131072)fail('PROFILE_INVALID');
  const content=Buffer.from(file.contentBase64,'base64');if(!content.length||content.toString('base64')!==file.contentBase64)fail('PROFILE_INVALID');bytes+=content.length;names.add(file.name);files.push([file.name,content]);
 }
 if(bytes>65536)fail('PROFILE_INVALID');
 const controlUid=input.controlUid??0,controlGid=input.controlGid??0;sealPlatformControl(controlUid,controlGid);
 sealDir(ROOT,0o755,0);sealDir(ROOT+'/private-profiles');sealDir(ROOT+'/leases',0o500,0);sealDir(ROOT+'/fences',0o500,0);sealDir(ROOT+'/controls',0o500,0);sealDir(ROOT+'/admission',0o500,0);sealDir(STATE,0o711,0);
 // A VM is permanently bound to one lease, including idle/partially installed leases.
 writeNew(ROOT+'/controls/leased-sandbox',input.leaseId);
 if(fs.existsSync(ROOT+'/fences/'+input.leaseId)||fs.existsSync(ROOT+'/leases/'+input.leaseId+'.json'))fail('LEASE_REVOKED');
 const dir=ROOT+'/private-profiles/'+input.profileId;
 // Reuse is forbidden, including partial installs and pre-existing links.
 fs.mkdirSync(dir,{mode:0o700});
 const state={leaseId:input.leaseId,profileId:input.profileId,sandboxId:input.sandboxId,scopeHash:input.scopeHash,expiresAt:input.expiresAt,controlUid,controlGid};
 try{
  const home=STATE+'/'+input.leaseId;
  for(const dir of [home,...['config','data','cache','tmp','workspace'].map(name=>home+'/'+name)]){
   let created=false;try{fs.mkdirSync(dir,{mode:0o700});created=true}catch(e){if(e.code!=='EEXIST')throw e}
   if(created)fs.chownSync(dir,UID,UID);
   const st=fs.lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==UID||st.gid!==UID)fail('PROTECTION_UNAVAILABLE');fs.chmodSync(dir,0o700);
  }
  for(const [name,content]of files)writeNew(dir+'/'+name,content,0o440,UID);
  fs.chownSync(dir,0,UID);fs.chmodSync(dir,0o550);
  const proof=kernelProof(dir,state);
  writeNew(ROOT+'/leases/'+input.leaseId+'.json',JSON.stringify(state));
  const helper=ROOT+'/controls/'+input.leaseId+'.mjs';
  writeNew(helper,fs.readFileSync(new URL(import.meta.url)),0o500);
  const child=await armWatchdog(state,helper);
  if(fenced(state))fail('LEASE_EXPIRED');
  return {...state,protectionKind:'root-owned-file',kernelProof:proof,watchdog:{pid:child.pid,uid:0,absoluteExpiresAt:state.expiresAt}};
 }catch(e){await revoke(state);throw e}
}
async function main(){
 const mode=process.argv[2];
 if(process.getuid()!==0)fail('PROTECTION_UNAVAILABLE');
 if(mode==='install'){
  const file=process.argv[3];const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);let input;
  try{const st=fs.fstatSync(fd);if(!st.isFile()||st.size>100000)fail('PROFILE_INVALID');input=JSON.parse(fs.readFileSync(fd,'utf8'))}finally{fs.closeSync(fd);fs.unlinkSync(file)}
  console.log(JSON.stringify(await install(input)));return;
 }
 const state=readState(id(process.argv[3]));
 if(mode==='revoke'){console.log(JSON.stringify(await revoke(state)));return}
 if(mode==='probe'){
  console.log(JSON.stringify({leaseId:state.leaseId,scopeHash:state.scopeHash,watchdogAlive:watchdogAlive(state),actorCount:actorPids().length,profilePresent:fs.existsSync(ROOT+'/private-profiles/'+state.profileId),expiresAt:state.expiresAt}));return;
 }
 if(mode==='observe'){
  const file=ROOT+'/leases/'+state.leaseId+'.stop';
  while(!fs.existsSync(file)){if(Date.now()>state.expiresAt+5000)fail('PROTECTION_UNAVAILABLE');await sleep(50)}
  console.log(fs.readFileSync(file,'utf8'));return;
 }
 if(mode==='watch'){
  const remaining=Math.max(0,state.expiresAt-Date.now());const end=performance.now()+remaining;
  process.send?.('ready');
  while(!fenced(state)&&performance.now()<end)await sleep(Math.min(250,Math.max(1,end-performance.now())));
  await revoke(state,Date.now()>=state.expiresAt||performance.now()>=end?'absolute-expiry':'revoked');return;
 }
 if(mode==='resume'){
  if(fenced(state))fail('LEASE_REVOKED');
  if(actorPids().length!==0)fail('PROTECTION_UNAVAILABLE');
  sealPlatformControl(state.controlUid,state.controlGid);
 const proof=kernelProof(ROOT+'/private-profiles/'+id(state.profileId),state);
  const child=await armWatchdog(state,ROOT+'/controls/'+state.leaseId+'.mjs');
  if(fenced(state))fail('LEASE_REVOKED');
  console.log(JSON.stringify({...state,protectionKind:'root-owned-file',kernelProof:proof,watchdog:{pid:child.pid,uid:0,absoluteExpiresAt:state.expiresAt}}));return;
 }
 if(mode==='run'){
  if(!watchdogAlive(state))fail('PROTECTION_UNAVAILABLE');
  const unlock=lockAdmission(state);let child;
  try{
   if(fenced(state))fail('LEASE_REVOKED');
   const args=process.argv.slice(4);if(args.length===0)fail('LEASE_INVALID');
   child=spawn('/usr/bin/setpriv',['--reuid='+UID,'--regid='+UID,'--clear-groups','--no-new-privs','--bounding-set=-all','--',...args],{stdio:'inherit',env:actorEnv(state),cwd:actorEnv(state).HOME});
   let failure=false;child.once('error',()=>{failure=true});
   for(let i=0;i<500;i++){
    if(failure)fail('LEASE_INVALID');
    if(child.exitCode!==null||child.signalCode!==null)break;
    try{const text=fs.readFileSync('/proc/'+child.pid+'/status','utf8');if(Number(/^Uid:\s+(\d+)/m.exec(text)?.[1])===UID)break}catch(e){if(e.code!=='ENOENT')throw e}
    if(fenced(state)){child.kill('SIGKILL');fail('LEASE_REVOKED')}
    if(i===499){child.kill('SIGKILL');fail('LEASE_INVALID')}
    await sleep(1);
   }
   if(fenced(state)){child.kill('SIGKILL');fail('LEASE_REVOKED')}
  }finally{unlock()}
  if(child.exitCode!==null)process.exit(child.exitCode);
  if(child.signalCode!==null)process.exit(1);
  child.once('error',()=>process.exit(126));child.once('exit',(code)=>process.exit(code??1));return;
 }
 fail('LEASE_INVALID');
}
main().catch(()=>{console.error('PRIVATE_PROFILE_OPERATION_FAILED');process.exit(1)});
`;
export const PRIVATE_PROFILE_HELPER_SHA256 = createHash("sha256")
	.update(PRIVATE_PROFILE_HELPER_SOURCE)
	.digest("hex");
