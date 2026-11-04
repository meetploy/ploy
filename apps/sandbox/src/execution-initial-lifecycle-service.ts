import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
	executionRegistrationPublicTrust,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionAttemptMatchesAllocation,
	shellQuote,
} from "@meetploy/sandbox-core";
import { initialLifecycleHoldsAllocation } from "@meetploy/sandbox-core/initial-journal";
import {
	executionInitialLifecycleCarrierSchema,
	executionInitialLifecycleRequestSchema,
	executionInitialLifecycleRequestHash,
	parseExecutionInitialLifecycleCarrier,
	signExecutionInitialLifecycleResponse,
	verifyExecutionInitialLifecycleRequest,
} from "@meetploy/sandbox-core/initial-lifecycle";
import {
	EXECUTION_INITIAL_STATE_PATH,
	signExecutionInitialStateRequest,
	verifyExecutionInitialStateResponse,
} from "@meetploy/sandbox-core/initial-state";

import { isBoatFileWriteAck } from "./boat-file-write-ack.js";
import { BoatRuntime, createBoatApi } from "./boat-runtime.js";
import { createPrivatePlatformExecutionProvisioner } from "./execution-allocation-service.js";
import { EXECUTION_CONTROLLER_HELPER_SHA256 } from "./execution-controller-install.js";
import { executionControllerObservationSchema } from "./execution-controller-runtime.js";
import {
	buildInitialSupervisorCommand,
	parseInitialSupervisorResult,
} from "./execution-initial-supervisor-call.js";
import { executionLedgerStore as store } from "./execution-ledger-store.js";
import { assertOriginalNativeHandleScope } from "./execution-original-native-scope.js";
import { platformSigner } from "./execution-registration.js";
import { assertNativeResourceOwnerGrowth } from "./execution-resource-owner-preflight.js";

import type { ExecutionInitialSupervisorInput } from "./execution-initial-supervisor.js";
import type {
	ExecutionAttemptRecord,
	ExecutionAllocationRecord,
	ExecutionLedgerScope,
	TrustedExecutionIssuer,
} from "@meetploy/sandbox-core";
import type { ExecutionInitialJournal } from "@meetploy/sandbox-core/initial-journal";
import type {
	ExecutionInitialLifecycleRequest,
	ExecutionInitialLifecycleSelector,
	ExecutionInitialStartCommitment,
	ExecutionInitialLifecycleCarrier,
} from "@meetploy/sandbox-core/initial-lifecycle";
import type { ExecutionInitialStateFacts } from "@meetploy/sandbox-core/initial-state";

type RequestData = ExecutionInitialLifecycleRequest;

interface Frame {
	request: RequestData;
	enteredWall: number;
	enteredMono: number;
	lastWall: number;
	lastMono: number;
	invalid: boolean;
	mutationEntered: boolean;
	witnessHash?: string;
	witnessWindow?: {
		issuedAt: number;
		expiresAt: number;
		startedMono: number;
		budget: number;
	};
	signal: AbortSignal;
	carrier?: ExecutionInitialLifecycleCarrier;
	scope?: ExecutionLedgerScope;
	initial?: ExecutionInitialLifecycleSelector;
	issuer: TrustedExecutionIssuer;
	row?: ExecutionAttemptRecord;
	allocation?: ExecutionAllocationRecord;
	facts?: ExecutionInitialStateFacts;
}
interface Owner {
	bootId: string;
	selectorHash: string;
	invalid: boolean;
}
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_INITIAL_UNAVAILABLE");
}
function same(a: unknown, b: unknown) {
	return (
		executionCanonicalHash("initial-host-compare", a) ===
		executionCanonicalHash("initial-host-compare", b)
	);
}
function unsigned<T extends { signature: string }>(value: T) {
	const { signature: _signature, ...body } = value;
	return body;
}
function commitment(
	request: Extract<RequestData, { action: "start" }>,
): ExecutionInitialStartCommitment {
	return {
		requestHash: executionInitialLifecycleRequestHash(request),
		configSha256: request.configSha256,
		configByteLength: request.configByteLength,
	};
}
function checkWindow(frame: Frame): void {
	const wall = Date.now(),
		mono = performance.now(),
		elapsed = mono - frame.enteredMono;
	if (
		frame.invalid ||
		frame.signal.aborted ||
		!Number.isSafeInteger(wall) ||
		!Number.isFinite(mono) ||
		wall < frame.lastWall ||
		mono < frame.lastMono ||
		wall < frame.request.issuedAt ||
		wall >= frame.request.expiresAt ||
		elapsed < 0 ||
		elapsed >= frame.request.expiresAt - frame.enteredWall ||
		((frame.request.action === "start" ||
			frame.request.action === "provision") &&
			frame.initial &&
			wall >= frame.initial.subject.executionExpiresAt)
	) {
		frame.invalid = true;
		return unavailable();
	}
	frame.lastWall = wall;
	frame.lastMono = mono;
}
function remaining(frame: Frame) {
	checkWindow(frame);
	return Math.max(
		1,
		Math.floor(
			Math.min(
				frame.request.expiresAt - Date.now(),
				frame.request.expiresAt -
					frame.enteredWall -
					(performance.now() - frame.enteredMono),
			),
		),
	);
}
async function boundedText(
	response: Response | Request,
	max: number,
	signal: AbortSignal,
): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) {
		return unavailable();
	}
	let bytes = 0;
	const chunks: Uint8Array[] = [];
	const abort = () => {
		void reader.cancel().catch(() => undefined);
	};
	signal.addEventListener("abort", abort, { once: true });
	try {
		for (;;) {
			if (signal.aborted) {
				return unavailable();
			}
			const next = await reader.read();
			if (signal.aborted) {
				return unavailable();
			}
			if (next.done) {
				break;
			}
			bytes += next.value.length;
			if (bytes > max) {
				return unavailable();
			}
			chunks.push(next.value);
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(
			Buffer.concat(chunks),
		);
	} finally {
		signal.removeEventListener("abort", abort);
		if (bytes > max) {
			void reader.cancel().catch(() => undefined);
		}
		reader.releaseLock();
	}
}
function authenticate(
	request: RequestData,
	issuer: TrustedExecutionIssuer,
): void {
	const trust = executionRegistrationPublicTrust(issuer),
		{ keys: _keys, ...project } = trust;
	const keys = trust.keys.filter(
		(key) =>
			key.status === "active" &&
			key.role === "backend-response" &&
			key.issuerId === request.issuerId &&
			key.issuerRevision === request.issuerRevision &&
			key.keyId === request.keyId &&
			key.keyRevision === request.keyRevision &&
			key.registryRevision === request.registryRevision,
	);
	if (
		request.issuerId !== issuer.id ||
		!same(request.project, project) ||
		keys.length !== 1 ||
		!verifyExecutionSignature(
			unsigned(request),
			request.signature,
			keys[0].publicKey,
		)
	) {
		return unavailable();
	}
}
/** Actual server composition ONLY: no caller owner, store, clock, transport, executable or permission callback. Unmounted. */
export function createPrivateExecutionInitialLifecycleService() {
	if (arguments.length !== 0) {
		return unavailable();
	}
	const bootId = randomUUID(),
		owners = new Map<string, Owner>(),
		active = new AsyncLocalStorage<Frame>();
	const lockHeld = (frame: Frame) => {
		const assertion = store.assertAllocationLock;
		if (!frame.scope || typeof assertion !== "function") {
			return unavailable();
		}
		Reflect.apply(assertion, store, [frame.scope]);
	};
	async function readIssuer(frame: Frame) {
		const p = frame.request.project;
		const issuer = await store.issuer(
			p.organizationId,
			p.projectId,
			p.allocationIssuerId,
		);
		checkWindow(frame);
		if (!issuer) {
			return unavailable();
		}
		authenticate(frame.request, issuer);
		if (
			frame.request.action === "provision" ||
			frame.request.action === "start"
		) {
			await store.assertResourceOwnerGrant({
				organizationId: issuer.organizationId,
				projectId: issuer.projectId,
				issuerId: issuer.id,
			});
			checkWindow(frame);
		}
		return issuer;
	}
	async function rows(frame: Frame, custody = false) {
		if (!frame.scope || !frame.initial) {
			return unavailable();
		}
		lockHeld(frame);
		const allocation = await store.allocation(frame.scope);
		lockHeld(frame);
		const row = await store.attempt(
			frame.scope,
			frame.initial.subject.attemptId,
		);
		lockHeld(frame);
		if (!allocation || !row) {
			return unavailable();
		}
		const parent = executionAllocationRecordSchema.parse(allocation),
			value = executionAttemptRecordSchema.parse(row);
		if (
			!executionAttemptMatchesAllocation(parent, value) ||
			value.epoch !== 1 ||
			!same(value.binding.source, frame.initial.subject) ||
			parent.issuerId !== frame.issuer.id ||
			value.journal.rootTransport ||
			(value.journal.controlClaims?.length ?? 0) > 0 ||
			value.journal.recoveryAdmissionV3
		) {
			return unavailable();
		}
		if (
			!custody &&
			(frame.request.action === "provision" || frame.request.action === "start")
		) {
			const allowed =
				frame.request.action === "provision"
					? ["reserved", "allocating", "controller-ready"]
					: ["controller-ready", "starting"];
			const journal = value.journal.initialLifecycle,
				owner = owners.get(frame.initial.startId);
			const ownProgress =
				frame.mutationEntered &&
				owner?.bootId === bootId &&
				!owner.invalid &&
				journal?.ownerBootId === bootId &&
				initialLifecycleHoldsAllocation(value) &&
				(frame.request.action === "provision"
					? journal.provision.state === "intent" &&
						executionInitialLifecycleRequestHash(journal.provision.request) ===
							executionInitialLifecycleRequestHash(frame.request)
					: journal.start !== undefined &&
						["intent", "reserved", "installed"].includes(journal.start.state) &&
						executionInitialLifecycleRequestHash(journal.start.request) ===
							executionInitialLifecycleRequestHash(frame.request));
			if (
				(parent.status !== "open" &&
					!(parent.status === "held" && ownProgress)) ||
				parent.currentAttemptId !== value.id ||
				!value.active ||
				!allowed.includes(value.status) ||
				Object.entries(value.journal.slots).some(
					([name, slot]) =>
						!["create", "controller-install"].includes(name) ||
						slot?.state === "unknown" ||
						slot?.state === "failed",
				)
			) {
				return unavailable();
			}
		}
		frame.allocation = parent;
		frame.row = value;
		return value;
	}
	async function sourceState(
		frame: Frame,
	): Promise<ExecutionInitialStateFacts> {
		if (
			!frame.initial ||
			!["start", "provision"].includes(frame.request.action)
		) {
			return unavailable();
		}
		checkWindow(frame);
		lockHeld(frame);
		const issuer = await readIssuer(frame);
		const signer = await platformSigner(issuer, "growth");
		checkWindow(frame);
		if (!signer) {
			return unavailable();
		}
		const issuedAt = Date.now(),
			queryMono = performance.now(),
			expiresAt = Math.min(
				issuedAt + 250,
				frame.request.expiresAt,
				frame.initial.subject.executionExpiresAt,
			);
		const queryBudget = Math.min(250, expiresAt - issuedAt, remaining(frame));
		const querySignal = AbortSignal.any([
			frame.signal,
			AbortSignal.timeout(Math.max(1, Math.floor(queryBudget))),
		]);
		const assertQuery = () => {
			checkWindow(frame);
			const wall = Date.now(),
				elapsed = performance.now() - queryMono;
			if (
				querySignal.aborted ||
				wall < issuedAt ||
				wall >= expiresAt ||
				!Number.isFinite(elapsed) ||
				elapsed < 0 ||
				elapsed >= queryBudget
			) {
				return unavailable();
			}
		};
		const query = signExecutionInitialStateRequest(
			{
				version: 1,
				authorityClass: "platform-initial-state-request",
				purpose: "execution-initial",
				audience: `phantom:initial-state:${issuer.backendDeploymentId}:v1`,
				platformIssuerId: signer.issuerId,
				keyId: signer.keyId,
				keyRevision: signer.keyRevision,
				registryRevision: signer.registryRevision,
				backendDeploymentId: issuer.backendDeploymentId,
				intent: frame.request.action,
				initial: frame.initial,
				nonce: randomBytes(32).toString("base64url"),
				issuedAt,
				expiresAt,
				...(frame.request.action === "start"
					? { originalStartCommitment: commitment(frame.request) }
					: {}),
			},
			signer.privateKey,
		);
		const response = await fetch(
			new URL(
				EXECUTION_INITIAL_STATE_PATH,
				issuer.publicMetadata.backendOrigin,
			),
			{
				method: "POST",
				redirect: "error",
				cache: "no-store",
				headers: { "content-type": "application/json" },
				body: executionSignedBytes(query).toString("utf8"),
				signal: querySignal,
			},
		);
		assertQuery();
		if (!response.ok) {
			return unavailable();
		}
		const body = await boundedText(response, 65536, querySignal);
		assertQuery();
		const current = await readIssuer(frame);
		assertQuery();
		if (!same(current, issuer)) {
			return unavailable();
		}
		const observed = verifyExecutionInitialStateResponse(body, query, {
			trust: executionRegistrationPublicTrust(current),
			now: Date.now(),
			sourceOrigin: current.publicMetadata.backendOrigin,
		});
		if (
			(frame.request.action === "provision" &&
				observed.facts.phase !== "registered") ||
			(frame.request.action === "start" &&
				observed.facts.phase === "registered")
		) {
			return unavailable();
		}
		assertQuery();
		frame.witnessWindow = {
			issuedAt,
			expiresAt,
			startedMono: queryMono,
			budget: queryBudget,
		};
		frame.facts = observed.facts;
		frame.initial = observed.facts.initial;
		frame.witnessHash = executionCanonicalHash(
			"execution-initial-state-response",
			observed,
		);
		return observed.facts;
	}
	async function authorizeSdk(frame: Frame) {
		checkWindow(frame);
		lockHeld(frame);
		const issuer = await readIssuer(frame);
		if (!same(issuer, frame.issuer)) {
			return unavailable();
		}
		const row = await rows(frame);
		checkWindow(frame);
		if (
			frame.request.action === "provision" ||
			frame.request.action === "start"
		) {
			const owner = owners.get(frame.initial!.startId);
			if (
				!owner ||
				owner.invalid ||
				owner.bootId !== bootId ||
				owner.selectorHash !==
					executionCanonicalHash("initial-host-selector", frame.initial) ||
				row.journal.initialLifecycle?.ownerBootId !== bootId
			) {
				return unavailable();
			}
			const facts = await sourceState(frame);
			checkWindow(frame);
			if (frame.request.action === "start" && facts.phase !== "starting") {
				return unavailable();
			}
			if (
				!same(facts.authorization, frame.request.authorization) ||
				(frame.request.action === "start" &&
					facts.initialAgentHash !== frame.request.initialAgentHash)
			) {
				return unavailable();
			}
		}
	}
	const api = createBoatApi().withPreMiddleware(async (context) => {
		const frame = active.getStore();
		if (!frame) {
			return unavailable();
		}
		await authorizeSdk(frame);
		if (frame.request.action === "read" || frame.request.action === "stop") {
			const row = await rows(frame);
			const deletion = row.journal.initialLifecycle?.stop?.deletion;
			const statusRead =
				deletion &&
				context.init.method === "GET" &&
				new URL(context.url).pathname.endsWith(
					`/deletion-operations/${encodeURIComponent(deletion.operationId)}`,
				);
			await assertOriginalNativeHandleScope({
				handle: row.providerHandle,
				organizationId: row.journal.creation?.recipe.providerOrg,
				...(statusRead
					? { acceptedDeletionOperationId: deletion.operationId }
					: {}),
			});
			checkWindow(frame);
		}
		assertWitness(frame);
		return {
			url: context.url,
			init: {
				...context.init,
				signal: AbortSignal.any([
					frame.signal,
					...(context.init.signal ? [context.init.signal] : []),
					AbortSignal.timeout(remaining(frame)),
				]),
			},
		};
	});
	const runtime = new BoatRuntime({ api }),
		provisioner = createPrivatePlatformExecutionProvisioner(runtime);
	async function persist(
		frame: Frame,
		journal: ExecutionInitialJournal,
		patch: Partial<ExecutionAttemptRecord> = {},
		custody = false,
	) {
		if (!custody) {
			checkWindow(frame);
		}
		const row = await rows(frame, custody);
		const next = executionAttemptRecordSchema.parse({
			...row,
			...patch,
			casRevision: row.casRevision + 1,
			journal: { ...row.journal, initialLifecycle: journal },
		});
		await store.updateAttempt(
			frame.scope!,
			row.casRevision,
			next,
			custody ? undefined : () => checkWindow(frame),
		);
		frame.row = next;
		if (!custody) {
			checkWindow(frame);
		}
		return next;
	}
	async function rootCall(
		frame: Frame,
		operation: ExecutionInitialSupervisorInput["operation"],
	) {
		const row = await rows(frame),
			journal = row.journal.initialLifecycle,
			start = journal?.start;
		if (!journal || !start || !row.providerHandle) {
			return unavailable();
		}
		const original = start.request,
			issuedAt = Date.now();
		const input: ExecutionInitialSupervisorInput = {
			version: 1,
			operation,
			startId: original.initial.startId,
			requestHash: executionInitialLifecycleRequestHash(original),
			initialDescriptorHash: original.initial.initialDescriptorHash,
			actor: {
				taskId: original.initial.subject.taskId,
				attemptId: original.initial.subject.attemptId,
				epoch: 1,
				bootId: original.initial.subject.bootId,
				conversationId: original.initial.subject.conversationId,
				executionExpiresAt: original.initial.subject.executionExpiresAt,
			},
			initialAgentHash: original.initialAgentHash,
			sourceApiUrl: journal.source.apiUrl,
			runtimeSha256: original.initial.subject.applicationRuntimeSha256,
			configSha256: original.configSha256,
			configByteLength: original.configByteLength,
			startIssuedAt: original.issuedAt,
			startExpiresAt: original.expiresAt,
			issuedAt,
			expiresAt: Math.min(
				issuedAt + 3000,
				frame.request.expiresAt,
				...(operation === "observe"
					? []
					: [original.expiresAt, original.initial.subject.executionExpiresAt]),
			),
			challenge: randomBytes(32).toString("base64url"),
			stagingId: start.stagingId,
		};
		const command = buildInitialSupervisorCommand(input);
		await authorizeSdk(frame);
		const exec = runtime.exec;
		assertWitness(frame);
		const result = await Reflect.apply(exec, runtime, [
			row.providerHandle,
			command,
			{ timeoutMs: remaining(frame) },
		]);
		checkWindow(frame);
		return parseInitialSupervisorResult(result, input, Date.now());
	}
	async function controllerReady(frame: Frame) {
		const row = await rows(frame),
			evidence = row.journal.controllerReadyEvidence;
		if (
			!row.providerHandle ||
			!evidence ||
			row.binding.platformControllerSha256 !==
				EXECUTION_CONTROLLER_HELPER_SHA256
		) {
			return unavailable();
		}
		const s = evidence.subject,
			input = {
				organizationId: row.organizationId,
				projectId: row.projectId,
				allocationId: row.allocationId,
				attemptId: row.id,
				epoch: row.epoch,
				bootId: row.bootId,
				physicalId: row.physicalSandboxId,
				scopeHash: row.assignedScopeHash,
				recipeSha256: row.binding.platformControllerSha256,
				absoluteDeadline: s.executionExpiresAt,
				rootBootId: s.rootBootId,
				controllerInstanceId: s.controllerInstanceId,
				challenge: randomBytes(32).toString("hex"),
				challengeIssuedAt: Date.now(),
			};
		const command = `/usr/bin/printf '%s' ${shellQuote(JSON.stringify(input))} | /usr/bin/sudo -n /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node /run/ploy/execution-controller/controller.mjs observe`;
		await authorizeSdk(frame);
		const result = await runtime.exec(row.providerHandle, command, {
			timeoutMs: remaining(frame),
		});
		checkWindow(frame);
		if (
			result.exitCode !== 0 ||
			result.truncated ||
			result.stderr ||
			Buffer.byteLength(result.stdout) > 16384
		) {
			return unavailable();
		}
		const observation = executionControllerObservationSchema.parse(
			parseExecutionJson(result.stdout),
		);
		for (const [key, value] of Object.entries(input)) {
			if (
				key !== "challengeIssuedAt" &&
				!same(value, observation[key as keyof typeof observation])
			) {
				return unavailable();
			}
		}
		if (
			observation.observedAt < input.challengeIssuedAt ||
			observation.observedAt > Date.now()
		) {
			return unavailable();
		}
		return {
			state: "controller-ready" as const,
			controllerReadyEvidence: evidence,
			noAgentObservedAt: observation.observedAt,
		};
	}
	async function teardown(
		frame: Frame,
		journal: ExecutionInitialJournal,
		allowDelete: boolean,
	) {
		const row = await rows(frame);
		if (!row.providerHandle || !journal.stop) {
			return unavailable();
		}
		if (!allowDelete && !journal.stop.deletion) {
			return {
				state: "unknown" as const,
				reason: "cleanup-unconfirmed" as const,
			};
		}
		const receipt = await runtime.destroyTracked(
			row.providerHandle,
			journal.stop.deletion,
			async (deletion) => {
				const current = await rows(frame),
					saved = current.journal.initialLifecycle!;
				if (
					deletion.provider !== "boat" ||
					deletion.handle !== current.providerHandle
				) {
					return unavailable();
				}
				const stop = {
					...saved.stop!,
					deletion: { ...deletion, provider: "boat" as const },
					state:
						deletion.status === "completed"
							? ("completed" as const)
							: ("pending" as const),
				};
				await persist(
					frame,
					{ ...saved, stop },
					deletion.status === "completed"
						? { status: "erased", active: false }
						: { status: "erasing" },
					true,
				);
			},
		);
		checkWindow(frame);
		if (receipt.status !== "completed" || !receipt.completedAt) {
			return {
				state: "unknown" as const,
				reason: "cleanup-unconfirmed" as const,
			};
		}
		return {
			state: "teardown-confirmed" as const,
			erasure: {
				providerOperationId: receipt.operationId,
				completedAt: receipt.completedAt,
				deletionReceiptHash: executionCanonicalHash(
					"execution-initial-deletion-receipt",
					receipt,
				),
			},
		};
	}
	async function execute(frame: Frame): Promise<unknown> {
		const request = frame.request;
		if (request.action === "describe") {
			return {
				state: "software-description",
				executionAuthorized: false,
				rootOutcome: "unobserved",
				software: {
					protocolVersion: 1,
					implemented: true,
					provision: true,
					start: true,
					read: true,
					stop: true,
					stableProcessIds: true,
					protectedSdkCarrier: true,
					publicRepositoriesOnly: true,
					applicationRuntimeSha256: null,
					agentFamilies: ["claude", "codex", "opencode"],
				},
			};
		}
		if (!frame.scope || !frame.initial) {
			return unavailable();
		}
		if (request.action === "provision") {
			await store.withAllocationLock(frame.scope, async () => {
				const row = await rows(frame);
				checkWindow(frame);
				if (
					row.journal.initialLifecycle ||
					owners.has(frame.initial!.startId)
				) {
					return unavailable();
				}
				const facts = await sourceState(frame);
				verifyExecutionInitialLifecycleRequest(request, {
					trust: executionRegistrationPublicTrust(frame.issuer),
					now: Date.now(),
					initial: frame.initial,
					authorization: facts.authorization,
				});
				const journal: ExecutionInitialJournal = {
					version: 1,
					ownerBootId: bootId,
					source: {
						initialAgentHash: facts.initialAgentHash,
						apiUrl: facts.apiUrl,
						publicSource: facts.publicSource,
						witnessHash: frame.witnessHash!,
					},
					provision: { request, state: "intent" },
				};
				frame.mutationEntered = true;
				await persist(frame, journal);
				owners.set(frame.initial!.startId, {
					bootId,
					selectorHash: executionCanonicalHash(
						"initial-host-selector",
						frame.initial,
					),
					invalid: false,
				});
			});
			await provisioner.provision(frame.scope, frame.initial.subject.attemptId);
			checkWindow(frame);
			return await store.withAllocationLock(frame.scope, async () => {
				const row = await rows(frame),
					saved = row.journal.initialLifecycle!;
				const observation = await controllerReady(frame);
				await persist(frame, {
					...saved,
					provision: { ...saved.provision, state: "committed" },
				});
				return observation;
			});
		}
		if (request.action === "start") {
			await store.withAllocationLock(frame.scope, async () => {
				const row = await rows(frame),
					journal = row.journal.initialLifecycle,
					owner = owners.get(frame.initial!.startId);
				if (
					!journal ||
					!same(journal.provision.request.initial, frame.initial) ||
					!owner ||
					owner.invalid ||
					journal.ownerBootId !== bootId ||
					journal.start ||
					journal.stop ||
					journal.provision.state !== "committed"
				) {
					return unavailable();
				}
			});
			// Original request deadline keeps running; native observation precedes the fresh Source witness.
			await assertNativeResourceOwnerGrowth(
				frame.scope,
				frame.initial.subject.attemptId,
			);
			checkWindow(frame);
		}
		return await store.withAllocationLock(frame.scope, async () => {
			const row = await rows(frame),
				journal = row.journal.initialLifecycle;
			if (!journal || !same(journal.provision.request.initial, frame.initial)) {
				return unavailable();
			}
			const originalStartCommitment = journal.start
				? commitment(journal.start.request)
				: null;
			if (request.action === "read" || request.action === "stop") {
				verifyExecutionInitialLifecycleRequest(request, {
					trust: executionRegistrationPublicTrust(frame.issuer),
					now: Date.now(),
					initial: frame.initial,
					// An absent Host slot does not adopt the caller's intended START.
					originalStartCommitment: journal.start
						? originalStartCommitment
						: request.originalStartCommitment,
				});
			}
			if (request.action === "read") {
				if (journal.stop?.deletion) {
					return await teardown(frame, journal, false);
				}
				const owner = owners.get(frame.initial!.startId);
				if (!owner || owner.invalid || journal.ownerBootId !== bootId) {
					return { state: "unknown", reason: "owner-unavailable" };
				}
				if (!journal.start) {
					return {
						state: "not-started",
						controller: await controllerReady(frame),
					};
				}
				const observed = await rootCall(frame, "observe");
				return observed.phase === "started"
					? {
							state: "supervisor-running",
							stagingCleanup: "confirmed",
							processObservedAt: observed.observedAt,
						}
					: observed.phase === "exited"
						? {
								state: "supervisor-stopped",
								processObservedAt: observed.observedAt,
							}
						: { state: "unknown", reason: "unobserved" };
			}
			if (request.action === "stop") {
				if (journal.stop) {
					return await teardown(frame, journal, false);
				}
				frame.mutationEntered = true;
				await persist(frame, {
					...journal,
					stop: { request, state: "intent" },
				});
				return await teardown(
					frame,
					frame.row!.journal.initialLifecycle!,
					true,
				);
			}
			const owner = owners.get(frame.initial!.startId);
			if (
				!owner ||
				owner.invalid ||
				journal.ownerBootId !== bootId ||
				journal.start ||
				journal.stop ||
				journal.provision.state !== "committed"
			) {
				return unavailable();
			}
			const facts = await sourceState(frame);
			if (
				facts.phase !== "starting" ||
				!same(journal.source.publicSource, facts.publicSource) ||
				journal.source.initialAgentHash !== facts.initialAgentHash ||
				journal.source.apiUrl !== facts.apiUrl
			) {
				return unavailable();
			}
			verifyExecutionInitialLifecycleRequest(request, {
				trust: executionRegistrationPublicTrust(frame.issuer),
				now: Date.now(),
				initial: frame.initial,
				authorization: facts.authorization,
				initialAgentHash: facts.initialAgentHash,
			});
			frame.carrier = parseExecutionInitialLifecycleCarrier(frame.carrier, {
				apiUrl: facts.apiUrl,
				publicSource: facts.publicSource,
				initialAgentHash: facts.initialAgentHash,
			});
			if (!("config" in frame.carrier)) {
				return unavailable();
			}
			frame.mutationEntered = true;
			await persist(frame, {
				...journal,
				start: { request, stagingId: randomUUID(), state: "intent" },
			});
			const reserved = await rootCall(frame, "reserve");
			if (reserved.phase !== "reserved") {
				return unavailable();
			}
			await persist(frame, {
				...frame.row!.journal.initialLifecycle!,
				start: {
					...frame.row!.journal.initialLifecycle!.start!,
					state: "reserved",
				},
			});
			const current = await rows(frame),
				stage = current.journal.initialLifecycle!.start!;
			// Secret config delivery is ONE SDK dispatch, even for an explicitly retryable502.
			await authorizeSdk(frame);
			const write = api.writeFile;
			assertWitness(frame);
			const fileWriteRequest = {
				path: `/home/user/.ploy-phantom-staging/${stage.stagingId}/0.json`,
				content:
					frame.carrier && "config" in frame.carrier
						? frame.carrier.config
						: unavailable(),
				encoding: "utf8" as const,
			};
			try {
				const acknowledgement = await Reflect.apply(write, api, [
					{
						sandboxId: current.providerHandle!,
						fileWriteRequest,
					},
					{
						signal: AbortSignal.any([
							frame.signal,
							AbortSignal.timeout(remaining(frame)),
						]),
					},
				]);
				if (
					!isBoatFileWriteAck(
						acknowledgement,
						fileWriteRequest.path,
						fileWriteRequest.encoding,
						fileWriteRequest.content,
					)
				) {
					throw new ExecutionAuthorityError(
						"EXECUTION_INITIAL_DELIVERY_UNKNOWN",
					);
				}
			} catch {
				throw new ExecutionAuthorityError("EXECUTION_INITIAL_DELIVERY_UNKNOWN");
			}
			checkWindow(frame);
			const installed = await rootCall(frame, "install");
			if (installed.phase !== "installed") {
				return unavailable();
			}
			await persist(frame, {
				...frame.row!.journal.initialLifecycle!,
				start: { ...stage, state: "installed" },
			});
			const started = await rootCall(frame, "start");
			if (started.phase !== "started" || !started.process) {
				return unavailable();
			}
			await persist(
				frame,
				{
					...frame.row!.journal.initialLifecycle!,
					start: {
						...stage,
						state: "started",
						observationHash: executionCanonicalHash(
							"initial-root-observation",
							started,
						),
						process: started.process,
					},
				},
				{ status: "starting" },
			);
			return {
				state: "supervisor-running",
				stagingCleanup: "confirmed",
				processObservedAt: started.observedAt,
			};
		});
	}
	async function markUnknown(frame: Frame) {
		if (
			!frame.mutationEntered ||
			!frame.scope ||
			!frame.initial ||
			!["provision", "start", "stop"].includes(frame.request.action)
		) {
			return;
		}
		const owner = owners.get(frame.initial.startId);
		if (owner) {
			owner.invalid = true;
		}
		try {
			await store.withAllocationLock(frame.scope, async () => {
				const row = await rows(frame, true),
					saved = row.journal.initialLifecycle;
				if (!saved) {
					return;
				}
				const next =
					frame.request.action === "start" && saved.start
						? { ...saved, start: { ...saved.start, state: "tainted" as const } }
						: frame.request.action === "provision"
							? {
									...saved,
									provision: { ...saved.provision, state: "unknown" as const },
								}
							: saved.stop && saved.stop.state !== "completed"
								? {
										...saved,
										stop: { ...saved.stop, state: "unknown" as const },
									}
								: saved;
				await persist(
					frame,
					next,
					row.status === "erased" ? {} : { status: "unknown" },
					true,
				);
			});
		} catch {
			/* Existing intent remains an unknown hold; never dispatch a replacement. */
		}
	}
	async function reply(frame: Frame, result: unknown) {
		checkWindow(frame);
		const issuer = await readIssuer(frame),
			signer = await platformSigner(
				issuer,
				frame.request.action === "read" || frame.request.action === "stop"
					? "cleanup"
					: "growth",
			);
		checkWindow(frame);
		if (!signer) {
			return unavailable();
		}
		const request = frame.request,
			issuedAt = Date.now();
		let originalStartCommitment:
			| ExecutionInitialStartCommitment
			| null
			| undefined;
		if (request.action === "start") {
			originalStartCommitment = commitment(request);
		} else if (request.action === "provision") {
			originalStartCommitment = null;
		} else if (request.action !== "describe") {
			const actualStart = frame.row?.journal.initialLifecycle?.start;
			originalStartCommitment = actualStart
				? commitment(actualStart.request)
				: null;
		}
		const body = signExecutionInitialLifecycleResponse(
			{
				version: 1,
				authorityClass: "platform-initial-lifecycle-response",
				purpose: "execution-initial",
				audience: `backend-execution-initial:${issuer.backendDeploymentId}:v1`,
				platformIssuerId: signer.issuerId,
				keyId: signer.keyId,
				keyRevision: signer.keyRevision,
				registryRevision: signer.registryRevision,
				project: request.project,
				requestHash: executionInitialLifecycleRequestHash(request),
				nonce: request.nonce,
				observedAt: issuedAt,
				issuedAt,
				expiresAt: request.expiresAt,
				action: request.action,
				...(request.action === "describe"
					? {}
					: { initial: frame.initial, originalStartCommitment }),
				result,
			},
			signer.privateKey,
		);
		checkWindow(frame);
		return Response.json(body);
	}
	return Object.freeze({
		async handle(request: Request): Promise<Response> {
			const enteredWall = Date.now(),
				enteredMono = performance.now();
			let frame: Frame | undefined;
			let carrier: ExecutionInitialLifecycleCarrier | undefined;
			let expired = false,
				settled = false,
				timer: ReturnType<typeof setTimeout> | undefined;
			const cancelled = new AbortController();
			let finishDeadline!: (response: Response) => void;
			const deadline = new Promise<Response>((resolve) => {
				finishDeadline = resolve;
			});
			const failure = () =>
				Response.json(
					{ code: "EXECUTION_INITIAL_UNAVAILABLE" },
					{ status: 503 },
				);
			const expire = () => {
				if (settled || expired) {
					return;
				}
				expired = true;
				carrier = undefined;
				if (frame) {
					frame.invalid = true;
					frame.carrier = undefined;
					if (frame.mutationEntered && frame.initial) {
						const owner = owners.get(frame.initial.startId);
						if (owner) {
							owner.invalid = true;
						}
					}
				}
				cancelled.abort();
				finishDeadline(failure());
				// Never unlock/release an in-flight SQL lease here: its actual callback must unwind.
			};
			const assertEntry = () => {
				if (expired || cancelled.signal.aborted) {
					return unavailable();
				}
			};
			const arm = (absolute: number) => {
				if (timer) {
					clearTimeout(timer);
				}
				assertEntry();
				const left = Math.min(
					absolute - Date.now(),
					absolute - enteredWall - (performance.now() - enteredMono),
				);
				if (!Number.isFinite(left) || left <= 0) {
					expire();
					return unavailable();
				}
				timer = setTimeout(expire, Math.max(1, Math.ceil(left)));
			};
			request.signal.addEventListener("abort", expire, { once: true });
			if (request.signal.aborted) {
				expire();
			}
			const work = (async () => {
				try {
					arm(enteredWall + 3000);
					if (
						request.method !== "POST" ||
						new URL(request.url).pathname !== "/execution-backends/initial"
					) {
						return unavailable();
					}
					carrier = executionInitialLifecycleCarrierSchema.parse(
						parseExecutionJson(
							await boundedText(request, 131072, cancelled.signal),
						),
					);
					assertEntry();
					const incoming = executionInitialLifecycleRequestSchema.parse(
							carrier.request,
						),
						p = incoming.project;
					arm(Math.min(enteredWall + 3000, incoming.expiresAt));
					const issuer = await store.issuer(
						p.organizationId,
						p.projectId,
						p.allocationIssuerId,
					);
					assertEntry();
					if (!issuer) {
						return unavailable();
					}
					authenticate(incoming, issuer);
					arm(incoming.expiresAt);
					frame = {
						request: incoming,
						enteredWall,
						enteredMono,
						lastWall: enteredWall,
						lastMono: enteredMono,
						invalid: false,
						mutationEntered: false,
						issuer,
						signal: cancelled.signal,
						carrier,
					};
					carrier = undefined;
					checkWindow(frame);
					if (incoming.action !== "describe") {
						frame.scope = {
							organizationId: p.organizationId,
							projectId: p.projectId,
							allocationId: incoming.initial.subject.allocationId,
						};
						const allocation = await store.allocation(frame.scope);
						checkWindow(frame);
						if (!allocation) {
							return unavailable();
						}
						const parent = executionAllocationRecordSchema.parse(allocation);
						if (
							!same(parent.binding.initial, incoming.initial.subject) ||
							incoming.initial.registrationReceiptId !==
								parent.binding.initial.originalAdmissionReceiptId
						) {
							return unavailable();
						}
						frame.initial = incoming.initial;
					}
					const held = frame;
					return await active.run(held, async () => {
						try {
							const result = await execute(held);
							return await reply(held, result);
						} catch {
							await markUnknown(held);
							return await reply(
								held,
								held.mutationEntered
									? { state: "unknown", reason: "acknowledgement-lost" }
									: {
											state: "unavailable",
											reason: "current-authorization-denied",
										},
							);
						}
					});
				} catch {
					return failure();
				} finally {
					carrier = undefined;
					if (frame) {
						frame.carrier = undefined;
					}
				}
			})();
			try {
				return await Promise.race([work, deadline]);
			} finally {
				settled = true;
				if (timer) {
					clearTimeout(timer);
				}
				request.signal.removeEventListener("abort", expire);
			}
		},
	});
}
function assertWitness(frame: Frame): void {
	checkWindow(frame);
	if (
		frame.request.action !== "provision" &&
		frame.request.action !== "start"
	) {
		return;
	}
	const window = frame.witnessWindow,
		wall = Date.now(),
		elapsed = window ? performance.now() - window.startedMono : Infinity;
	if (
		!window ||
		wall < window.issuedAt ||
		wall >= window.expiresAt ||
		!Number.isFinite(elapsed) ||
		elapsed < 0 ||
		elapsed >= window.budget
	) {
		return unavailable();
	}
}
