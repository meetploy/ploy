import { createHash, randomBytes, randomUUID } from "node:crypto";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionCanonicalHash,
	parseExecutionJson,
	shellQuote,
	executionAttemptMatchesAllocation,
} from "@meetploy/sandbox-core";

import {
	EXECUTION_CONTROLLER_HELPER_SHA256,
	EXECUTION_CONTROLLER_HELPER_SOURCE,
} from "./execution-controller-install.js";

import type { BoatRuntime } from "./boat-runtime.js";
import type {
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
} from "@meetploy/sandbox-core";

const transport = "/home/user/.ploy/env";
const node =
	"/usr/bin/sudo -n /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin node";
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const assignmentSchema = z
	.object({
		organizationId: id,
		projectId: id,
		allocationId: id,
		attemptId: id,
		epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
		bootId: id,
		physicalId: id,
		scopeHash: hash,
		recipeSha256: hash,
		absoluteDeadline: time,
	})
	.strict();
export const executionControllerObservationSchema = assignmentSchema
	.extend({
		state: z.literal("controller-ready"),
		rootBootId: z.string().uuid(),
		controllerInstanceId: z.string().uuid(),
		pid: z.number().int().positive().max(4194304),
		processStart: z.string().regex(/^[0-9]{1,64}$/),
		challenge: hash,
		observedAt: time,
		noAgent: z.literal(true),
		runtimeCapabilities: z
			.object({
				bootstrapPinned: z.literal(false),
				executionControl: z.literal(false),
				snapshot: z.literal(false),
				restore: z.literal(false),
				hostedRecovery: z.literal(false),
			})
			.strict(),
	})
	.strict();
export type ExecutionControllerObservation = z.infer<
	typeof executionControllerObservationSchema
>;

/** Fixed platform bootstrap program. Input/source bytes travel only through the provider file channel. */
const bootstrapSource = String.raw`
const fs=require('node:fs'),crypto=require('node:crypto'),cp=require('node:child_process');
function fail(){throw Error('EXECUTION_CONTROLLER_UNKNOWN')}
if(process.platform!=='linux'||process.getuid()!==0||process.argv.length!==4)fail();
process.umask(0o077);
const [sourceFile,inputFile,inputHash]=process.argv.slice(1);
if(!/^\/home\/user\/\.ploy\/env\/[a-f0-9-]{36}\.controller\.mjs$/.test(sourceFile)||!/^\/home\/user\/\.ploy\/env\/[a-f0-9-]{36}\.controller\.json$/.test(inputFile))fail();
function read(file){const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.size>65536)fail();return fs.readFileSync(fd)}finally{fs.closeSync(fd)}}
const source=read(sourceFile),input=read(inputFile);
if(crypto.createHash('sha256').update(source).digest('hex')!==EXPECTED_SOURCE||crypto.createHash('sha256').update(input).digest('hex')!==inputHash)fail();
function check(path){const st=fs.lstatSync(path);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==0||(st.mode&0o022)!==0)fail()}
for(const path of ['/','/run'])check(path);
try{fs.mkdirSync('/run/ploy',{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}check('/run/ploy');
fs.mkdirSync('/run/ploy/execution-controller-bootstrap',{mode:0o500});
function write(file,body){const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o400);try{fs.fchownSync(fd,0,0);fs.writeFileSync(fd,body);fs.fchmodSync(fd,0o400);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}}
write('/run/ploy/execution-controller-bootstrap/controller.mjs',source);
write('/run/ploy/execution-controller-bootstrap/input.json',input);
for(const path of ['/run/ploy','/run/ploy/execution-controller-bootstrap']){const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}}
const result=cp.spawnSync(process.execPath,['/run/ploy/execution-controller-bootstrap/controller.mjs','install'],{input,env:{PATH:'/usr/local/bin:/usr/bin:/bin'},encoding:'utf8',maxBuffer:32768,timeout:10000,killSignal:'SIGKILL'});
if(result.error||result.signal||result.status!==0)fail();process.stdout.write(result.stdout);
`;

function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROLLER_UNKNOWN");
}
function assignment(
	allocation: ExecutionAllocationRecord,
	attempt: ExecutionAttemptRecord,
) {
	allocation = executionAllocationRecordSchema.parse(allocation);
	attempt = executionAttemptRecordSchema.parse(attempt);
	if (
		!executionAttemptMatchesAllocation(allocation, attempt) ||
		allocation.currentAttemptId !== attempt.id ||
		allocation.id !== attempt.allocationId ||
		allocation.organizationId !== attempt.organizationId ||
		allocation.projectId !== attempt.projectId ||
		allocation.status === "closed" ||
		!attempt.active ||
		attempt.status !== "allocating" ||
		!attempt.providerHandle ||
		attempt.binding.source.parentContentHash !== allocation.parentContentHash ||
		attempt.binding.source.taskOwnerId !== allocation.taskOwnerId ||
		attempt.binding.source.tenantId !== allocation.tenantId ||
		attempt.binding.source.taskId !== allocation.taskId ||
		attempt.binding.source.executionExpiresAt !==
			allocation.originalExecutionExpiresAt ||
		attempt.binding.platformControllerSha256 !==
			EXECUTION_CONTROLLER_HELPER_SHA256 ||
		attempt.journal.slots.create?.state !== "committed"
	) {
		return unavailable();
	}
	return assignmentSchema.parse({
		organizationId: attempt.organizationId,
		projectId: attempt.projectId,
		allocationId: allocation.id,
		attemptId: attempt.id,
		epoch: attempt.epoch,
		bootId: attempt.bootId,
		physicalId: attempt.physicalSandboxId,
		scopeHash: attempt.assignedScopeHash,
		recipeSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
		absoluteDeadline: allocation.originalExecutionExpiresAt,
	});
}

/** Journal this exact content BEFORE invoking the private adapter. It is not permission or a provider receipt. */
export function executionControllerInstallRequestHash(
	allocation: ExecutionAllocationRecord,
	attempt: ExecutionAttemptRecord,
): string {
	return executionCanonicalHash("platform-controller-install", {
		assignment: assignment(allocation, attempt),
		provider: attempt.provider,
		providerHandle: attempt.providerHandle,
	});
}

/** IO port only: caller must hold/revalidate the actual ledger lock and fresh signed admission.
 * No route, create/resume, authority callback, application command or availability claim. */
export class PrivateBoatExecutionControllerRuntime {
	public constructor(
		private readonly runtime: Pick<
			BoatRuntime,
			"name" | "exec" | "writeFile" | "inspectState"
		>,
	) {}
	public async install(
		allocation: ExecutionAllocationRecord,
		attempt: ExecutionAttemptRecord,
	): Promise<ExecutionControllerObservation> {
		const expected = assignment(allocation, attempt);
		const intent = attempt.journal.slots["controller-install"];
		if (
			this.runtime.name !== "boat" ||
			attempt.provider !== "boat" ||
			!intent ||
			intent.state !== "intent" ||
			intent.requestHash !==
				executionControllerInstallRequestHash(allocation, attempt)
		) {
			return unavailable();
		}
		const handle = attempt.providerHandle!;
		const checkDeadline = () => {
			const remaining = expected.absoluteDeadline - Date.now();
			if (remaining <= 0) {
				return unavailable();
			}
			return Math.min(20000, remaining);
		};
		checkDeadline();
		if ((await this.runtime.inspectState(handle)) !== "running") {
			return unavailable();
		}
		checkDeadline();
		const sourceFile = `${transport}/${randomUUID()}.controller.mjs`;
		const inputFile = `${transport}/${randomUUID()}.controller.json`;
		const challenge = randomBytes(32).toString("hex");
		const challengeIssuedAt = Date.now();
		const input = JSON.stringify({ ...expected, challenge, challengeIssuedAt });
		const inputHash = createHash("sha256").update(input).digest("hex");
		// Keep non-secret staged artifacts private until physical erasure. No cleanup
		// command may become another provider exec after expiry or uncertainty.
		try {
			await this.runtime.writeFile(
				handle,
				sourceFile,
				EXECUTION_CONTROLLER_HELPER_SOURCE,
			);
			checkDeadline();
			await this.runtime.writeFile(handle, inputFile, input);
			const program = `const EXPECTED_SOURCE=${JSON.stringify(EXECUTION_CONTROLLER_HELPER_SHA256)};${bootstrapSource}`;
			const result = await this.runtime.exec(
				handle,
				`${node} -e ${shellQuote(program)} ${shellQuote(sourceFile)} ${shellQuote(inputFile)} ${shellQuote(inputHash)}`,
				{ timeoutMs: checkDeadline() },
			);
			checkDeadline();
			if (
				result.exitCode !== 0 ||
				result.truncated ||
				Buffer.byteLength(result.stdout) > 16384
			) {
				return unavailable();
			}
			const observed = executionControllerObservationSchema.parse(
				parseExecutionJson(result.stdout.trim()),
			);
			if (
				Object.entries(expected).some(
					([field, value]) =>
						observed[field as keyof typeof observed] !== value,
				) ||
				observed.challenge !== challenge ||
				observed.observedAt < challengeIssuedAt - 1000 ||
				observed.observedAt > Date.now() + 1000 ||
				observed.rootBootId === observed.controllerInstanceId
			) {
				return unavailable();
			}
			return observed;
		} catch {
			return unavailable();
		}
	}
}
