import {
	createHash,
	generateKeyPairSync,
	randomUUID,
	randomBytes,
} from "node:crypto";
import {
	constants,
	closeSync,
	existsSync,
	fchmodSync,
	fchownSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	writeFileSync,
	readSync,
} from "node:fs";
import { request as httpsRequest } from "node:https";
import { performance } from "node:perf_hooks";
import { checkServerIdentity } from "node:tls";

import {
	executionRegistrationPublicTrustSchema,
	executionSignedBytes,
	parseExecutionJson,
} from "@meetploy/sandbox-core";
import {
	rootTransportProvisionEnvelopeHash,
	verifyPlatformRootTransportProvisionGrant,
} from "@meetploy/sandbox-core/root-provision";
import {
	openRootTransportTicket,
	platformRootRecipientEvidenceSchema,
	rootBootTargetSchema,
	rootRecipientPublicKeyHash,
	rootRecipientPublicKeySpki,
	rootTransportContextSchema,
	rootTransportEnvelopeSchema,
} from "@meetploy/sandbox-core/root-transport";

import {
	buildRootTrustReadRequest,
	verifyRootTrustReadReply,
	ROOT_TRUST_REPLY_BYTES,
} from "./execution-root-trust-read.js";

import type { RootTrustReadReply } from "./execution-root-trust-read.js";
import type {
	ControllerReadyEvidence,
	ExecutionRegistrationPublicTrust,
} from "@meetploy/sandbox-core";
import type {
	RootBootTarget,
	RootRecipientObservation,
	RootTransportContext,
} from "@meetploy/sandbox-core/root-transport";
import type { KeyObject } from "node:crypto";

const BASE = "/run/ploy/execution-controller";
const ROOT = `${BASE}/root-transport`;
const SECRET = `${ROOT}/transport.secret`;
const HELPER = `${BASE}/controller.mjs`;
function unavailable(): never {
	throw new Error("EXECUTION_GUEST_RECIPIENT_UNAVAILABLE");
}
function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}
function same(a: unknown, b: unknown): boolean {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
function protectedPath(path: string): void {
	let current = "";
	for (const part of ["/", ...path.split("/").filter(Boolean)]) {
		current =
			part === "/" ? "/" : current === "/" ? `/${part}` : `${current}/${part}`;
		const stat = lstatSync(current);
		if (stat.isSymbolicLink() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
			unavailable();
		}
	}
}
function readPrivate(path: string, mode: number, max: number): Buffer {
	protectedPath(path);
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			before.uid !== 0 ||
			before.gid !== 0 ||
			before.nlink !== 1 ||
			(before.mode & 0o777) !== mode ||
			before.size > max
		) {
			unavailable();
		}
		const bytes = Buffer.alloc(max + 1);
		let count = 0,
			part = 0;
		while (
			(part = readSync(fd, bytes, count, bytes.length - count, null)) > 0
		) {
			count += part;
			if (count > max) {
				unavailable();
			}
		}
		const after = fstatSync(fd);
		if (
			!after.isFile() ||
			after.uid !== 0 ||
			after.gid !== 0 ||
			after.nlink !== 1 ||
			(after.mode & 0o777) !== mode ||
			after.dev !== before.dev ||
			after.ino !== before.ino ||
			after.size !== before.size ||
			after.mtimeMs !== before.mtimeMs ||
			after.ctimeMs !== before.ctimeMs ||
			count !== before.size
		) {
			unavailable();
		}
		return bytes.subarray(0, count);
	} finally {
		closeSync(fd);
	}
}
function syncDirectory(path: string): void {
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
	);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
function writeNew(path: string, bytes: Uint8Array, mode: number): void {
	protectedPath(ROOT);
	const directory = lstatSync(ROOT);
	if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) {
		unavailable();
	}
	const fd = openSync(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW,
		mode,
	);
	try {
		fchownSync(fd, 0, 0);
		writeFileSync(fd, bytes);
		fchmodSync(fd, mode);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	syncDirectory(ROOT);
}
/** Unmounted kernel primitive. Trusted public-registry bootstrap and actual provider observation are separate requirements. */
export class ExecutionGuestRecipient {
	readonly #target: RootBootTarget;
	readonly #origin: string;
	readonly #trust: ExecutionRegistrationPublicTrust;
	readonly #rootPid = process.pid;
	readonly #rootStart: string;
	readonly #executionEnd: number;
	#key: KeyObject | undefined;
	readonly #spki: string;
	readonly #provisionId = randomUUID();
	#phase:
		| "created"
		| "observed"
		| "intent"
		| "committed"
		| "unknown"
		| "closed" = "created";
	#observation: RootRecipientObservation | undefined;
	#observationEnd = 0;
	#lastWall = Date.now();
	#lastMono = performance.now();

	constructor(encoded: string) {
		if (typeof encoded !== "string" || Buffer.byteLength(encoded) > 32768) {
			unavailable();
		}
		const input = parseExecutionJson(encoded) as Record<string, unknown>;
		if (
			!input ||
			typeof input !== "object" ||
			Array.isArray(input) ||
			Object.keys(input).sort().join(",") !== "operatorOrigin,target,trust"
		) {
			unavailable();
		}
		this.#target = rootBootTargetSchema.parse(input.target);
		this.#trust = executionRegistrationPublicTrustSchema.parse(input.trust);
		if (typeof input.operatorOrigin !== "string") {
			unavailable();
		}
		const origin = new URL(input.operatorOrigin);
		if (
			origin.protocol !== "https:" ||
			origin.origin !== input.operatorOrigin ||
			origin.username ||
			origin.password
		) {
			unavailable();
		}
		this.#origin = origin.origin;
		const state = parseExecutionJson(
			readPrivate(`${BASE}/state.json`, 0o400, 32768).toString("utf8"),
		) as Record<string, unknown>;
		if (state.pid !== process.pid || typeof state.processStart !== "string") {
			unavailable();
		}
		this.#rootStart = state.processStart;
		const remaining = this.#target.originalExecutionExpiresAt - Date.now();
		if (
			!Number.isSafeInteger(remaining) ||
			remaining <= 0 ||
			remaining > 86400000
		) {
			unavailable();
		}
		this.#executionEnd = performance.now() + remaining;
		this.#assertController();
		if (existsSync(ROOT)) {
			unavailable();
		}
		const bootIdentity = digest(
			executionSignedBytes({
				target: this.#target,
				pid: this.#rootPid,
				start: this.#rootStart,
			}),
		);
		if (createdRecipientBoots.has(bootIdentity)) {
			unavailable();
		}
		createdRecipientBoots.add(bootIdentity);
		this.#key = generateKeyPairSync("x25519").privateKey;
		this.#spki = rootRecipientPublicKeySpki(this.#key);
	}
	#quarantine(): never {
		this.#phase = "unknown";
		this.#key = undefined;
		this.#abortReads();
		return unavailable();
	}
	#assertController(): void {
		try {
			const now = Date.now(),
				mono = performance.now();
			if (
				process.platform !== "linux" ||
				process.getuid?.() !== 0 ||
				process.pid !== this.#rootPid ||
				now < this.#lastWall ||
				mono < this.#lastMono ||
				now >= this.#target.originalExecutionExpiresAt ||
				mono >= this.#executionEnd ||
				["unknown", "closed"].includes(this.#phase)
			) {
				unavailable();
			}
			this.#lastWall = now;
			this.#lastMono = mono;
			const state = parseExecutionJson(
				readPrivate(`${BASE}/state.json`, 0o400, 32768).toString("utf8"),
			) as Record<string, unknown>;
			const actual = {
				organizationId: state.organizationId,
				projectId: state.projectId,
				allocationId: state.allocationId,
				attemptId: state.attemptId,
				epoch: state.epoch,
				bootId: state.bootId,
				physicalSandboxId: state.physicalId,
				assignedScopeHash: state.scopeHash,
				platformControllerSha256: state.recipeSha256,
				rootBootId: state.rootBootId,
				controllerInstanceId: state.controllerInstanceId,
				originalExecutionExpiresAt: state.absoluteDeadline,
			};
			if (
				!same(actual, this.#target) ||
				state.pid !== this.#rootPid ||
				state.processStart !== this.#rootStart
			) {
				unavailable();
			}
			const status = readFileSync(`/proc/${this.#rootPid}/status`, "utf8"),
				stat = readFileSync(`/proc/${this.#rootPid}/stat`, "utf8");
			const args = readFileSync(`/proc/${this.#rootPid}/cmdline`, "utf8").split(
				"\0",
			);
			if (
				!/^Uid:\s+0\s+0\s+0\s+0\s*$/m.test(status) ||
				/^State:\s+Z/m.test(status) ||
				stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] !==
					this.#rootStart ||
				args[1] !== HELPER ||
				args[2] !== "serve" ||
				args[3] !== ""
			) {
				unavailable();
			}
			const helper = readPrivate(HELPER, 0o400, 1048576);
			if (digest(helper) !== this.#target.platformControllerSha256) {
				unavailable();
			}
		} catch {
			this.#quarantine();
		}
	}
	#assertObservationWindow(): void {
		this.#assertController();
		const o = this.#observation;
		if (
			!o ||
			Date.now() < o.observedAt ||
			Date.now() >= o.observedAt + 30000 ||
			performance.now() >= this.#observationEnd
		) {
			this.#quarantine();
		}
	}
	observe(challenge: string): RootRecipientObservation {
		this.#assertController();
		if (
			typeof challenge !== "string" ||
			Buffer.from(challenge, "base64url").length !== 32 ||
			Buffer.from(challenge, "base64url").toString("base64url") !== challenge
		) {
			unavailable();
		}
		if (this.#observation) {
			this.#assertObservationWindow();
			if (
				this.#phase !== "observed" ||
				challenge !== this.#observation.challenge
			) {
				unavailable();
			}
			return structuredClone(this.#observation);
		}
		if (this.#phase !== "created" || !this.#key) {
			unavailable();
		}
		this.#observation = {
			version: 1,
			authorityClass: "root-recipient-observation",
			challenge,
			target: this.#target,
			rootProcess: { pid: this.#rootPid, startTicks: this.#rootStart },
			recipient: {
				algorithm: "X25519",
				publicKeySpki: this.#spki,
				publicKeySha256: rootRecipientPublicKeyHash(this.#spki),
				provisionId: this.#provisionId,
			},
			observedAt: Date.now(),
		};
		this.#observationEnd = Math.min(
			this.#executionEnd,
			performance.now() + 30000,
		);
		this.#phase = "observed";
		return structuredClone(this.#observation);
	}
	provision(
		encoded: string,
		transportWindow?: RootRecipientTransportWindow,
	): {
		state: "committed";
		provisionId: string;
		envelopeHash: string;
		ticketHash: string;
	} {
		this.#assertObservationWindow();
		if (
			this.#phase !== "observed" ||
			!this.#key ||
			typeof encoded !== "string" ||
			Buffer.byteLength(encoded) > 65536
		) {
			unavailable();
		}
		const input = parseExecutionJson(encoded) as Record<string, unknown>;
		if (
			!input ||
			typeof input !== "object" ||
			Array.isArray(input) ||
			Object.keys(input).sort().join(",") !== "envelope,evidence,grant,ready"
		) {
			unavailable();
		}
		const evidence = platformRootRecipientEvidenceSchema.parse(input.evidence);
		if (!same(evidence.observation, this.#observation)) {
			unavailable();
		}
		const context = rootTransportContextSchema.parse({
			protocol: "ploy-root-transport:v1",
			purpose: "root-control-read",
			target: this.#target,
			rootProcess: { pid: this.#rootPid, startTicks: this.#rootStart },
			registration: {
				controllerRegistrationId: evidence.controllerRegistrationId,
				registrationRevision: evidence.registrationRevision,
				backendDeploymentId: this.#trust.backendDeploymentId,
			},
			recipientPublicKeySha256: rootRecipientPublicKeyHash(this.#spki),
			provisionId: this.#provisionId,
			operatorOrigin: this.#origin,
		});
		const envelope = rootTransportEnvelopeSchema.parse(input.envelope);
		const ready = input.ready as ControllerReadyEvidence;
		const startedMono = performance.now(),
			startedWall = Date.now();
		const grant = verifyPlatformRootTransportProvisionGrant(
			input.grant,
			envelope,
			context,
			evidence,
			ready,
			this.#trust,
			startedWall,
		);
		const outer = recipientTransportWindow(transportWindow);
		const expiresAt = Math.min(
			grant.expiresAt,
			evidence.expiresAt,
			outer?.expiresAt ?? Infinity,
		);
		const provisionEnd = Math.min(
			startedMono + expiresAt - startedWall,
			outer?.monotonicEnd ?? Infinity,
		);
		const assertProvisionWindow = () => {
			this.#assertObservationWindow();
			if (Date.now() >= expiresAt || performance.now() >= provisionEnd) {
				this.#quarantine();
			}
		};
		assertProvisionWindow();
		let plaintext: Buffer | undefined;
		const privateKey = this.#key;
		try {
			protectedPath(BASE);
			mkdirSync(ROOT, { mode: 0o500 });
			syncDirectory(BASE);
			writeNew(
				`${ROOT}/provision.intent`,
				executionSignedBytes({
					context,
					recipientEvidenceHash: grant.recipientEvidenceHash,
					envelopeHash: grant.envelopeHash,
					grantHash: digest(executionSignedBytes(grant)),
				}),
				0o400,
			);
			this.#phase = "intent";
			this.#key = undefined;
			assertProvisionWindow();
			plaintext = openRootTransportTicket(
				envelope,
				context,
				evidence,
				ready,
				this.#trust,
				privateKey,
				Date.now(),
			);
			if (!plaintext || plaintext.length !== 32) {
				unavailable();
			}
			assertProvisionWindow();
			writeNew(SECRET, plaintext, 0o600);
			assertProvisionWindow();
			const receipt = {
				state: "committed" as const,
				provisionId: this.#provisionId,
				envelopeHash: rootTransportProvisionEnvelopeHash(envelope),
				ticketHash: digest(plaintext),
			};
			writeNew(
				`${ROOT}/provision.receipt`,
				executionSignedBytes({ context, ...receipt }),
				0o400,
			);
			assertProvisionWindow();
			this.#committedRead = Object.freeze({
				context: rootTransportContextSchema.parse(context),
				...receipt,
			});
			this.#phase = "committed";
			return receipt;
		} catch {
			return this.#quarantine();
		} finally {
			plaintext?.fill(0);
			this.#key = undefined;
		}
	}
	status(): { state: string; provisionId: string } {
		this.#assertController();
		return { state: this.#phase, provisionId: this.#provisionId };
	}
	close(): void {
		this.#key = undefined;
		this.#phase = "closed";
		this.#abortReads();
	}

	#committedRead: CommittedRootRead | undefined;
	readonly #pendingReads = new Set<() => void>();

	#abortReads(): void {
		const pending = [...this.#pendingReads];
		this.#pendingReads.clear();
		for (const stop of pending) {
			stop();
		}
	}

	public fixedMetadataReader(): FixedGuestMetadataReader {
		if (arguments.length !== 0) {
			unavailable();
		}
		const secret = this.#readOwnerSecret();
		secret.fill(0);
		return Object.freeze({
			readCurrentTrust: async (
				...args: never[]
			): Promise<RootTrustReadReply> => {
				if (args.length !== 0) {
					unavailable();
				}
				return await this.#readCurrentTrust();
			},
		});
	}

	#readOwnerSecret(): Buffer {
		this.#assertController();
		const committed = this.#committedRead;
		if (this.#phase !== "committed" || !committed) {
			this.#quarantine();
		}
		try {
			const receipt = parseExecutionJson(
				readPrivate(`${ROOT}/provision.receipt`, 0o400, 32768).toString("utf8"),
			);
			if (!same(receipt, committed)) {
				this.#quarantine();
			}
			const secret = readPrivate(SECRET, 0o600, 32);
			if (secret.length !== 32 || digest(secret) !== committed.ticketHash) {
				secret.fill(0);
				this.#quarantine();
			}
			this.#assertController();
			return secret;
		} catch {
			return this.#quarantine();
		}
	}

	async #readCurrentTrust(): Promise<RootTrustReadReply> {
		const enteredMono = performance.now(),
			enteredWall = Date.now();
		const deadline = Math.min(
				enteredWall + 250,
				this.#target.originalExecutionExpiresAt,
			),
			end = Math.min(enteredMono + deadline - enteredWall, this.#executionEnd);
		const check = () => {
			this.#assertController();
			if (
				Date.now() < enteredWall ||
				Date.now() >= deadline ||
				performance.now() < enteredMono ||
				performance.now() >= end
			) {
				unavailable();
			}
		};
		let secret: Buffer | undefined, ca: Buffer | undefined;
		try {
			check();
			secret = this.#readOwnerSecret();
			check();
			ca = readFixedSystemCa();
			check();
			const committed = this.#committedRead;
			if (!committed) {
				unavailable();
			}
			const query = buildRootTrustReadRequest({
				version: 1,
				authorityClass: "root-control-trust-request",
				context: committed.context,
				nonce: randomBytes(32).toString("base64url"),
				issuedAt: enteredWall,
				expiresAt: deadline,
			});
			const bytes = executionSignedBytes(query),
				caHash = digest(ca);
			check();
			const raw = await new Promise<Buffer>((resolve, reject) => {
				let closed = false,
					timer: ReturnType<typeof setTimeout> | undefined,
					responseBytes = 0;
				const chunks: Buffer[] = [],
					headers: Record<string, string> = {
						Authorization: `Root-Transport ${secret!.toString("base64url")}`,
						"Content-Type": "application/json",
						"Content-Length": String(bytes.length),
					};
				const request = httpsRequest(
					new URL("/execution-backends/root-control-trust", this.#origin),
					{
						method: "POST",
						maxHeaderSize: 16384,
						agent: false,
						ca,
						rejectUnauthorized: true,
						checkServerIdentity,
						headers,
					},
				);
				const stop = () => {
					if (closed) {
						return;
					}
					closed = true;
					if (timer) {
						clearTimeout(timer);
					}
					this.#pendingReads.delete(stop);
					delete headers.Authorization;
					request.destroy();
					reject(new Error("EXECUTION_GUEST_METADATA_READ_UNAVAILABLE"));
				};
				this.#pendingReads.add(stop);
				const wake = () => {
					if (closed) {
						return;
					}
					try {
						check();
						timer = setTimeout(
							wake,
							Math.max(
								0,
								Math.min(deadline - Date.now(), end - performance.now()),
							),
						);
					} catch {
						stop();
					}
				};
				timer = setTimeout(
					wake,
					Math.max(0, Math.min(deadline - Date.now(), end - performance.now())),
				);
				request.on("error", stop);
				request.once("response", (response) => {
					response.on("error", stop);
					response.once("aborted", stop);
					if (
						response.statusCode !== 200 ||
						(response.headers["content-encoding"] !== undefined &&
							response.headers["content-encoding"] !== "identity")
					) {
						response.destroy();
						stop();
						return;
					}
					response.on("data", (chunk) => {
						if (closed) {
							return;
						}
						try {
							check();
							const part = Buffer.from(chunk);
							responseBytes += part.length;
							if (responseBytes > ROOT_TRUST_REPLY_BYTES) {
								unavailable();
							}
							chunks.push(part);
						} catch {
							response.destroy();
							stop();
						}
					});
					response.once("end", () => {
						if (closed) {
							return;
						}
						try {
							check();
							const result = Buffer.concat(chunks);
							closed = true;
							if (timer) {
								clearTimeout(timer);
							}
							this.#pendingReads.delete(stop);
							delete headers.Authorization;
							resolve(result);
						} catch {
							stop();
						}
					});
					response.once("close", () => {
						if (!response.complete) {
							stop();
						}
					});
				});
				request.once("close", () => {
					if (!closed) {
						stop();
					}
				});
				check();
				request.end(bytes);
			});
			check();
			const reply = verifyRootTrustReadReply(
				new TextDecoder("utf-8", { fatal: true }).decode(raw),
				query,
				this.#trust,
				Date.now(),
			);
			const afterSecret = this.#readOwnerSecret();
			afterSecret.fill(0);
			check();
			const afterCa = readFixedSystemCa();
			try {
				if (digest(afterCa) !== caHash) {
					unavailable();
				}
			} finally {
				afterCa.fill(0);
			}
			check();
			return reply;
		} catch {
			throw new Error("EXECUTION_GUEST_METADATA_READ_UNAVAILABLE");
		} finally {
			secret?.fill(0);
			ca?.fill(0);
		}
	}
}
const createdRecipientBoots = new Set<string>();
interface RootRecipientTransportWindow {
	expiresAt: number;
	monotonicEnd: number;
}
function recipientTransportWindow(
	raw: RootRecipientTransportWindow | undefined,
): RootRecipientTransportWindow | undefined {
	if (raw === undefined) {
		return undefined;
	}
	if (
		raw === null ||
		Object.getPrototypeOf(raw) !== Object.prototype ||
		Reflect.ownKeys(raw).length !== 2
	) {
		unavailable();
	}
	const fields = Object.getOwnPropertyDescriptors(raw);
	if (
		Object.keys(fields).sort().join(",") !== "expiresAt,monotonicEnd" ||
		!Object.hasOwn(fields.expiresAt, "value") ||
		!Object.hasOwn(fields.monotonicEnd, "value")
	) {
		unavailable();
	}
	const expiresAt = fields.expiresAt.value as number,
		monotonicEnd = fields.monotonicEnd.value as number;
	if (
		!Number.isSafeInteger(expiresAt) ||
		expiresAt < 0 ||
		!Number.isFinite(monotonicEnd) ||
		monotonicEnd < 0
	) {
		unavailable();
	}
	return { expiresAt, monotonicEnd };
}
interface CommittedRootRead {
	context: RootTransportContext;
	state: "committed";
	provisionId: string;
	envelopeHash: string;
	ticketHash: string;
}
export interface FixedGuestMetadataReader {
	readCurrentTrust: () => Promise<RootTrustReadReply>;
}
function readFixedSystemCa(): Buffer {
	const path = "/etc/ssl/certs/ca-certificates.crt",
		max = 1048576;
	protectedPath(path);
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			before.uid !== 0 ||
			before.gid !== 0 ||
			before.nlink !== 1 ||
			(before.mode & 0o022) !== 0 ||
			before.size <= 0 ||
			before.size > max
		) {
			unavailable();
		}
		const bytes = Buffer.alloc(max + 1);
		let count = 0,
			part = 0;
		while (
			(part = readSync(fd, bytes, count, bytes.length - count, null)) > 0
		) {
			count += part;
			if (count > max) {
				unavailable();
			}
		}
		const after = fstatSync(fd);
		if (
			after.uid !== 0 ||
			after.gid !== 0 ||
			after.nlink !== 1 ||
			after.dev !== before.dev ||
			after.ino !== before.ino ||
			after.size !== before.size ||
			after.mtimeMs !== before.mtimeMs ||
			after.ctimeMs !== before.ctimeMs ||
			(after.mode & 0o022) !== 0 ||
			count !== before.size
		) {
			unavailable();
		}
		const result = bytes.subarray(0, count),
			text = new TextDecoder("utf-8", { fatal: true }).decode(result);
		const certificates = text.match(
			/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g,
		);
		if (
			!certificates?.length ||
			text
				.replace(
					/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g,
					"",
				)
				.trim() !== ""
		) {
			unavailable();
		}
		return result;
	} finally {
		closeSync(fd);
	}
}
