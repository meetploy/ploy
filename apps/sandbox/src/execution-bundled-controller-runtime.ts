import { createHash, randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import {
	ExecutionAuthorityError,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionAttemptMatchesAllocation,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	shellQuote,
} from "@meetploy/sandbox-core";

import { executionControllerBundleMaterial } from "./execution-controller-bundle.js";
import { executionControllerObservationSchema } from "./execution-controller-runtime.js";
import {
	executionGuestControllerInstallSchema,
	executionGuestControllerPublicBootstrapSchema,
} from "./execution-guest-controller-main.js";

import type { BoatRuntime } from "./boat-runtime.js";
import type { ExecutionControllerBundle } from "./execution-controller-bundle.js";
import type { ExecutionControllerObservation } from "./execution-controller-runtime.js";
import type {
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
} from "@meetploy/sandbox-core";

const node =
	"/usr/bin/sudo -n /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin node";
const transport = "/home/user/.ploy/env";
function unknown(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROLLER_UNKNOWN");
}
function inputFor(
	allocationRaw: ExecutionAllocationRecord,
	attemptRaw: ExecutionAttemptRecord,
	bundle: ExecutionControllerBundle,
	publicBootstrap: unknown,
) {
	const allocation = executionAllocationRecordSchema.parse(allocationRaw),
		attempt = executionAttemptRecordSchema.parse(attemptRaw),
		material = executionControllerBundleMaterial(bundle);
	executionSignedBytes(publicBootstrap);
	if (
		!executionAttemptMatchesAllocation(allocation, attempt) ||
		allocation.currentAttemptId !== attempt.id ||
		allocation.status === "closed" ||
		!attempt.active ||
		!attempt.providerHandle ||
		attempt.binding.platformControllerSha256 !== material.sha256 ||
		attempt.journal.slots.create?.state !== "committed" ||
		attempt.binding.source.executionExpiresAt !==
			allocation.originalExecutionExpiresAt
	) {
		return unknown();
	}
	return executionGuestControllerInstallSchema.parse({
		version: 1,
		authorityClass: "root-controller-bootstrap",
		assignment: {
			organizationId: attempt.organizationId,
			projectId: attempt.projectId,
			allocationId: allocation.id,
			attemptId: attempt.id,
			epoch: attempt.epoch,
			bootId: attempt.bootId,
			physicalId: attempt.physicalSandboxId,
			scopeHash: attempt.assignedScopeHash,
			recipeSha256: material.sha256,
			absoluteDeadline: allocation.originalExecutionExpiresAt,
		},
		publicBootstrap:
			executionGuestControllerPublicBootstrapSchema.parse(publicBootstrap),
		challenge: "0".repeat(64),
		challengeIssuedAt: 0,
	});
}
/** Distinct semantic install commitment: full approved bundle + actual existing handle/assignment + protected PUBLIC bootstrap bytes. Never changes a legacy hash domain. */
export function executionBundledControllerInstallRequestHash(
	allocation: ExecutionAllocationRecord,
	attempt: ExecutionAttemptRecord,
	bundle: ExecutionControllerBundle,
	publicBootstrap: unknown,
): string {
	const input = inputFor(allocation, attempt, bundle, publicBootstrap);
	return executionCanonicalHash("platform-bundled-controller-install", {
		assignment: input.assignment,
		bundle: { ...bundle },
		provider: attempt.provider,
		providerHandle: attempt.providerHandle,
		publicBootstrapSha256: createHash("sha256")
			.update(executionSignedBytes(input.publicBootstrap))
			.digest("hex"),
	});
}
const bootstrapSource = String.raw`
const fs=require('node:fs'),crypto=require('node:crypto'),cp=require('node:child_process');
function fail(){throw Error('EXECUTION_CONTROLLER_UNKNOWN')}
if(process.platform!=='linux'||process.getuid()!==0||process.getgid()!==0||process.argv.length!==4)fail();process.umask(0o077);
const [sourceFile,inputFile,inputHash]=process.argv.slice(1);
const prefix='/home/user/.ploy/env/',id='[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
if(!(new RegExp('^'+prefix.replaceAll('.','\\.')+id+'\\.controller\\.mjs$')).test(sourceFile)||!(new RegExp('^'+prefix.replaceAll('.','\\.')+id+'\\.controller\\.json$')).test(inputFile)||!(/^[a-f0-9]{64}$/).test(inputHash))fail();
function open(file){const parts=file.split('/').filter(Boolean),name=parts.pop(),flags=fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW;let dir=fs.openSync('/',flags);try{for(const part of parts){const next=fs.openSync('/proc/self/fd/'+dir+'/'+part,flags);fs.closeSync(dir);dir=next}return fs.openSync('/proc/self/fd/'+dir+'/'+name,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW)}finally{fs.closeSync(dir)}}
function read(file,max){const fd=open(file);try{const before=fs.fstatSync(fd);if(!before.isFile()||before.nlink!==1||before.size<1||before.size>max)fail();const b=Buffer.alloc(max+1);let n=0,c;while((c=fs.readSync(fd,b,n,b.length-n,null))>0){n+=c;if(n>max)fail()}const after=fs.fstatSync(fd);if(before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||after.nlink!==1||n!==before.size)fail();return b.subarray(0,n)}finally{fs.closeSync(fd)}}
const source=read(sourceFile,1048576),input=read(inputFile,65536);
if(source.length!==EXPECTED_BYTES||crypto.createHash('sha256').update(source).digest('hex')!==EXPECTED_SOURCE||crypto.createHash('sha256').update(input).digest('hex')!==inputHash)fail();
const deadline=JSON.parse(input.toString('utf8')).assignment?.absoluteDeadline,entered=Date.now(),mono=performance.now();
if(!Number.isSafeInteger(deadline)||deadline<=entered)fail();
function current(){if(Date.now()<entered||Date.now()>=deadline||performance.now()<mono||performance.now()-mono>=deadline-entered)fail()}
function check(path){const s=fs.lstatSync(path);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==0||s.gid!==0||(s.mode&0o022)!==0)fail()}
for(const path of ['/','/run'])check(path);
current();try{fs.mkdirSync('/run/ploy',{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}check('/run/ploy');current();fs.mkdirSync('/run/ploy/execution-controller-bootstrap',{mode:0o500});
function write(file,body){current();const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o400);try{fs.fchownSync(fd,0,0);fs.writeFileSync(fd,body);fs.fchmodSync(fd,0o400);fs.fsyncSync(fd);current()}finally{fs.closeSync(fd)}}
write('/run/ploy/execution-controller-bootstrap/controller.mjs',source);write('/run/ploy/execution-controller-bootstrap/input.json',input);
for(const path of ['/run/ploy','/run/ploy/execution-controller-bootstrap']){current();const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}}
current();const result=cp.spawnSync(process.execPath,['/run/ploy/execution-controller-bootstrap/controller.mjs','install'],{input,env:{PATH:'/usr/local/bin:/usr/bin:/bin'},encoding:'utf8',maxBuffer:32768,timeout:Math.max(1,Math.min(10000,deadline-Date.now())),killSignal:'SIGKILL'});current();if(result.error||result.signal||result.status!==0)fail();process.stdout.write(result.stdout);
`;
/** Fixed provider IO port ONLY. Caller must own actual current locks, issuer/Source admission and protected public bootstrap; this is not an authenticated endpoint, factory or permit. */
export class PrivateBoatBundledControllerRuntime {
	readonly #bootstrap: unknown;
	public constructor(
		private readonly runtime: Pick<
			BoatRuntime,
			"name" | "inspectState" | "writeFile" | "exec"
		>,
		private readonly bundle: ExecutionControllerBundle,
		publicBootstrap: unknown,
	) {
		executionControllerBundleMaterial(bundle);
		executionSignedBytes(publicBootstrap);
		this.#bootstrap =
			executionGuestControllerPublicBootstrapSchema.parse(publicBootstrap);
	}
	public async install(
		allocation: ExecutionAllocationRecord,
		attempt: ExecutionAttemptRecord,
		originalWindow?: ControllerIoWindow,
	): Promise<ExecutionControllerObservation> {
		const window = originalInstallWindow(
			originalWindow,
			Date.now(),
			performance.now(),
		);
		const startedWall = window.wall,
			startedMono = window.mono;
		const input = inputFor(allocation, attempt, this.bundle, this.#bootstrap),
			material = executionControllerBundleMaterial(this.bundle),
			intent = attempt.journal.slots["controller-install"];
		if (
			this.runtime.name !== "boat" ||
			attempt.provider !== "boat" ||
			attempt.status !== "allocating" ||
			!intent ||
			intent.state !== "intent" ||
			intent.requestHash !==
				executionBundledControllerInstallRequestHash(
					allocation,
					attempt,
					this.bundle,
					this.#bootstrap,
				)
		) {
			return unknown();
		}
		const deadline = Math.min(
			startedWall + 30000,
			input.assignment.absoluteDeadline,
		);
		let closed = false;
		const check = () => {
			const now = Date.now(),
				elapsed = performance.now() - startedMono;
			if (
				closed ||
				!Number.isSafeInteger(now) ||
				now < startedWall ||
				now >= deadline ||
				!Number.isFinite(elapsed) ||
				elapsed < 0 ||
				elapsed >= deadline - startedWall
			) {
				return unknown();
			}
			const remaining = Math.min(
				deadline - now,
				deadline - startedWall - elapsed,
			);
			if (remaining < 1) {
				return unknown();
			}
			return Math.min(20000, remaining);
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			check();
			const operation = async () => {
				const handle = attempt.providerHandle!;
				const inspect = this.runtime.inspectState;
				check();
				if (
					(await Reflect.apply(inspect, this.runtime, [handle])) !== "running"
				) {
					return unknown();
				}
				check();
				const sourceFile = `${transport}/${randomUUID()}.controller.mjs`,
					inputFile = `${transport}/${randomUUID()}.controller.json`;
				input.challenge = randomBytes(32).toString("hex");
				input.challengeIssuedAt = Date.now();
				const inputBytes = executionSignedBytes(input),
					inputHash = createHash("sha256").update(inputBytes).digest("hex");
				const writeSource = this.runtime.writeFile;
				check();
				await Reflect.apply(writeSource, this.runtime, [
					handle,
					sourceFile,
					material.source,
				]);
				check();
				const writeInput = this.runtime.writeFile;
				check();
				await Reflect.apply(writeInput, this.runtime, [
					handle,
					inputFile,
					inputBytes.toString("utf8"),
				]);
				check();
				const program = `const EXPECTED_SOURCE=${JSON.stringify(material.sha256)},EXPECTED_BYTES=${material.bytes};${bootstrapSource}`;
				const execute = this.runtime.exec;
				check();
				const result = await Reflect.apply(execute, this.runtime, [
					handle,
					`${node} -e ${shellQuote(program)} ${shellQuote(sourceFile)} ${shellQuote(inputFile)} ${shellQuote(inputHash)}`,
					{ timeoutMs: check() },
				]);
				check();
				if (
					result.exitCode !== 0 ||
					result.truncated ||
					Buffer.byteLength(result.stdout) > 16384
				) {
					return unknown();
				}
				const observed = executionControllerObservationSchema.parse(
					parseExecutionJson(result.stdout.trim()),
				);
				if (
					Object.entries(input.assignment).some(
						([key, value]) => observed[key as keyof typeof observed] !== value,
					) ||
					observed.challenge !== input.challenge ||
					observed.observedAt < input.challengeIssuedAt - 1000 ||
					observed.observedAt > Date.now() + 1000 ||
					observed.rootBootId === observed.controllerInstanceId
				) {
					return unknown();
				}
				check();
				return observed;
			};
			const timeout = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => {
						closed = true;
						reject(new ExecutionAuthorityError("EXECUTION_CONTROLLER_UNKNOWN"));
					},
					Math.max(
						0,
						Math.min(
							deadline - Date.now(),
							deadline - startedWall - (performance.now() - startedMono),
						),
					),
				);
			});
			return await Promise.race([operation(), timeout]);
		} catch {
			return unknown();
		} finally {
			closed = true;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}
}
interface ControllerIoWindow {
	readonly wall: number;
	readonly mono: number;
}
function originalInstallWindow(
	raw: ControllerIoWindow | undefined,
	wall: number,
	mono: number,
): ControllerIoWindow {
	if (
		!Number.isSafeInteger(wall) ||
		wall < 0 ||
		!Number.isFinite(mono) ||
		mono < 0
	) {
		return unknown();
	}
	if (raw === undefined) {
		return Object.freeze({ wall, mono });
	}
	if (
		!raw ||
		Object.getPrototypeOf(raw) !== Object.prototype ||
		Reflect.ownKeys(raw).length !== 2
	) {
		return unknown();
	}
	const fields = Object.getOwnPropertyDescriptors(raw);
	if (
		Object.keys(fields).sort().join(",") !== "mono,wall" ||
		!Object.hasOwn(fields.wall, "value") ||
		!Object.hasOwn(fields.mono, "value")
	) {
		return unknown();
	}
	const originalWall = fields.wall.value as number,
		originalMono = fields.mono.value as number;
	if (
		!Number.isSafeInteger(originalWall) ||
		originalWall < 0 ||
		originalWall > wall ||
		!Number.isFinite(originalMono) ||
		originalMono < 0 ||
		originalMono > mono
	) {
		return unknown();
	}
	return Object.freeze({ wall: originalWall, mono: originalMono });
}
