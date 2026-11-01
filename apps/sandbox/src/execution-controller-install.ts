import { createHash } from "node:crypto";

/** Local-only allocation fixture. This is not a provider adapter or signed registration. */
export const EXECUTION_CONTROLLER_HELPER_SOURCE = String.raw`
import fs from 'node:fs';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const BASE='/run/ploy/execution-controller';
const HELPER=BASE+'/controller.mjs';
const SOCKET=BASE+'/control.sock';
const CAPS=Object.freeze({bootstrapPinned:false,executionControl:false,snapshot:false,restore:false,hostedRecovery:false});
const TUPLE=['organizationId','projectId','allocationId','attemptId','epoch','bootId','physicalId','scopeHash','recipeSha256','absoluteDeadline'];
const CHALLENGE=['challenge','challengeIssuedAt'];
const IDENTITIES=['rootBootId','controllerInstanceId'];
function fail(){throw new Error('CONTROLLER_UNKNOWN')}
function exact(value,keys){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==keys.length||keys.some(k=>!Object.hasOwn(value,k)))fail()}
function tuple(value){
 for(const key of ['organizationId','projectId','allocationId','attemptId','bootId','physicalId'])if(typeof value[key]!=='string'||!(/^[A-Za-z0-9_.:-]{1,200}$/).test(value[key]))fail();
 if(!value.physicalId.startsWith('_ploy:private-execution:v2:')||!Number.isSafeInteger(value.epoch)||value.epoch<1)fail();
 for(const key of ['recipeSha256','scopeHash'])if(typeof value[key]!=='string'||!(/^[a-f0-9]{64}$/).test(value[key]))fail();
 if(!Number.isSafeInteger(value.absoluteDeadline)||value.absoluteDeadline<0)fail();
}
function fresh(value){if(typeof value.challenge!=='string'||!(/^[a-f0-9]{64}$/).test(value.challenge)||!Number.isSafeInteger(value.challengeIssuedAt)||value.challengeIssuedAt>Date.now()+1000||Date.now()-value.challengeIssuedAt>5000)fail()}
function syncDir(dir){const fd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}}
function protectedPath(path){
 const root=fs.lstatSync('/');if(root.uid!==0||!root.isDirectory()||(root.mode&0o022)!==0)fail();
 let p='';for(const part of path.split('/').filter(Boolean)){p+='/'+part;const st=fs.lstatSync(p);if(st.isSymbolicLink()||st.uid!==0||(st.mode&0o022)!==0)fail()}
}
function sealDir(dir){
 let p='';for(const part of dir.split('/').filter(Boolean)){const parent=p||'/';p+='/'+part;try{fs.mkdirSync(p,{mode:0o755});syncDir(parent)}catch(e){if(e.code!=='EEXIST')throw e}protectedPath(p);if(!fs.lstatSync(p).isDirectory())fail()}
}
function writeNew(file,content){
 const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o400);
 try{fs.fchownSync(fd,0,0);fs.writeFileSync(fd,content);fs.fchmodSync(fd,0o400);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
 syncDir(BASE);
}
function readPrivate(file,limit=65536){
 protectedPath(file);
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 try{const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.uid!==0||(st.mode&0o077)!==0||st.size>limit)fail();return fs.readFileSync(fd,'utf8')}finally{fs.closeSync(fd)}
}
function sourceHash(source){return createHash('sha256').update(source).digest('hex')}
function actorPids(){
 const pids=[];
 for(const name of fs.readdirSync('/proc')){
  if(!(/^\d+$/).test(name))continue;
  try{const text=fs.readFileSync('/proc/'+name+'/status','utf8');const uids=/^Uid:\s+(.*)$/m.exec(text);if(uids?.[1].trim().split(/\s+/).some(uid=>Number(uid)===10001)&&!(/^State:\s+Z/m).test(text))pids.push(Number(name))}catch(e){if(e.code!=='ENOENT'&&e.code!=='ESRCH')throw e}
 }
 return pids;
}
function processIdentity(pid){
 const status=fs.readFileSync('/proc/'+pid+'/status','utf8');
 if(!(/^Uid:\s+0\s+0\s+0\s+0\s*$/m).test(status)||(/^State:\s+Z/m).test(status))fail();
 const args=fs.readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0');if(args[1]!==HELPER||args[2]!=='serve'||args[3]!=='')fail();
 const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');return stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];
}
function same(actual,expected,keys){if(keys.some(k=>actual[k]!==expected[k]))fail()}
async function boundedJSON(stream,limit=16384){
 return await new Promise((resolve,reject)=>{
  let bytes=0;const chunks=[];const timer=setTimeout(()=>{stream.destroy();reject(new Error('CONTROLLER_UNKNOWN'))},3000);
  const finish=()=>clearTimeout(timer);
  stream.on('data',chunk=>{bytes+=Buffer.byteLength(chunk);if(bytes>limit){finish();stream.destroy();reject(new Error('CONTROLLER_UNKNOWN'));return}chunks.push(Buffer.from(chunk))});
  stream.once('end',()=>{finish();try{const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));const parsed=JSON.parse(text);if(JSON.stringify(parsed)!==text)fail();resolve(parsed)}catch(e){reject(e)}});
  stream.once('error',e=>{finish();reject(e)});
 });
}
async function serve(){
 if(!process.send||fileURLToPath(import.meta.url)!==HELPER)fail();
 const input=JSON.parse(readPrivate(BASE+'/intent.json'));exact(input,TUPLE);tuple(input);
 if(input.recipeSha256!==sourceHash(readPrivate(HELPER))||actorPids().length!==0)fail();
 const remaining=input.absoluteDeadline-Date.now();if(remaining<=0||remaining>86400000)fail();
 const end=performance.now()+remaining;
 const state={...input,rootBootId:randomUUID(),controllerInstanceId:randomUUID(),pid:process.pid,processStart:processIdentity(process.pid)};
 writeNew(BASE+'/state.json',JSON.stringify(state));
 let count=0;
 const expired=()=>Date.now()>=state.absoluteDeadline||performance.now()>=end;
 const server=net.createServer({allowHalfOpen:true},socket=>{
  socket.on('error',()=>{});
  void (async()=>{
   const request=await boundedJSON(socket);exact(request,[...TUPLE,...CHALLENGE,...IDENTITIES]);tuple(request);fresh(request);
   same(state,request,[...TUPLE,...IDENTITIES]);
   if(expired()||actorPids().length!==0||count>=1024||processIdentity(state.pid)!==state.processStart||sourceHash(readPrivate(HELPER))!==state.recipeSha256)fail();
   writeNew(BASE+'/challenge-'+request.challenge,'used');count++;
   socket.end(JSON.stringify({state:'controller-ready',...state,challenge:request.challenge,observedAt:Date.now(),noAgent:true,runtimeCapabilities:CAPS}));
  })().catch(()=>socket.end(JSON.stringify({state:'unknown',runtimeCapabilities:CAPS})));
 });
 server.on('error',()=>process.exit(1));
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(SOCKET,resolve)});
 fs.chownSync(SOCKET,0,0);fs.chmodSync(SOCKET,0o600);syncDir(BASE);
 const timer=setInterval(()=>{if(expired())process.exit(0)},50);
 process.send('ready');process.disconnect();
 // There is intentionally no restart, re-enrollment, command execution or deadline update.
 void timer;
}
async function observe(request){
 exact(request,[...TUPLE,...CHALLENGE,...IDENTITIES]);tuple(request);fresh(request);
 const state=JSON.parse(readPrivate(BASE+'/state.json'));same(state,request,[...TUPLE,...IDENTITIES]);
 if(Date.now()>=state.absoluteDeadline||sourceHash(readPrivate(HELPER))!==state.recipeSha256||processIdentity(state.pid)!==state.processStart)fail();
 protectedPath(SOCKET);const st=fs.lstatSync(SOCKET);if(!st.isSocket()||st.uid!==0||(st.mode&0o777)!==0o600)fail();
 const socket=net.createConnection(SOCKET);socket.on('error',()=>{});
 const response=boundedJSON(socket);socket.end(JSON.stringify(request));
 const result=await response;
 if(result.state!=='controller-ready'||result.challenge!==request.challenge)fail();
 same(state,result,[...TUPLE,...IDENTITIES,'pid','processStart']);
 if(Date.now()>=state.absoluteDeadline||processIdentity(state.pid)!==state.processStart)fail();
 return result;
}
async function install(input){
 exact(input,[...TUPLE,...CHALLENGE]);tuple(input);fresh(input);
 const source=readPrivate(fileURLToPath(import.meta.url));
 protectedPath(fs.realpathSync(process.execPath));
 if(input.recipeSha256!==sourceHash(source)||input.absoluteDeadline<=Date.now()||input.absoluteDeadline-Date.now()>86400000||actorPids().length!==0)fail();
 for(const path of ['/var/lib/ploy/agent-state','/run/ploy/private-profiles','/run/ploy/controls']){try{fs.lstatSync(path);fail()}catch(e){if(e.code!=='ENOENT')throw e}}
 sealDir('/run/ploy');
 // Exclusive directory admission is permanent, including partial/unknown installs.
 fs.mkdirSync(BASE,{mode:0o500});syncDir('/run/ploy');
 const intent=Object.fromEntries(TUPLE.map(key=>[key,input[key]]));
 writeNew(BASE+'/intent.json',JSON.stringify(intent));writeNew(HELPER,source);
 const child=spawn(process.execPath,[HELPER,'serve'],{detached:true,stdio:['ignore','ignore','ignore','ipc'],env:{PATH:'/usr/bin:/bin'}});
 child.on('error',()=>{});
 await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error('CONTROLLER_UNKNOWN')),3000);
  child.once('error',()=>{clearTimeout(timer);reject(new Error('CONTROLLER_UNKNOWN'))});
  child.once('exit',()=>{clearTimeout(timer);reject(new Error('CONTROLLER_UNKNOWN'))});
  child.once('message',message=>{clearTimeout(timer);if(message!=='ready')return reject(new Error('CONTROLLER_UNKNOWN'));resolve()});
 }).finally(()=>{if(child.connected)child.disconnect();child.unref()});
 const state=JSON.parse(readPrivate(BASE+'/state.json'));
 return await observe({...input,rootBootId:state.rootBootId,controllerInstanceId:state.controllerInstanceId});
}
async function main(){
 if(process.platform!=='linux'||process.getuid()!==0||process.argv.length!==3)fail();
 process.umask(0o077);
 const mode=process.argv[2];
 if(mode==='serve'){await serve();return}
 if(mode!=='install'&&mode!=='observe')fail();
 const input=await boundedJSON(process.stdin);
 console.log(JSON.stringify(mode==='install'?await install(input):await observe(input)));
}
main().catch(()=>{console.log(JSON.stringify({state:'unknown',runtimeCapabilities:CAPS}));process.exitCode=1});
`;

export const EXECUTION_CONTROLLER_HELPER_SHA256 = createHash("sha256")
	.update(EXECUTION_CONTROLLER_HELPER_SOURCE)
	.digest("hex");
