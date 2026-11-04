import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	chmodSync,
	chownSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { performance } from "node:perf_hooks";

import { z } from "zod";

import {
	executionSignedBytes,
	parseExecutionJson,
} from "@meetploy/sandbox-core";
import { controllerReadyEvidenceSchema } from "@meetploy/sandbox-core";
import { platformRootTransportProvisionGrantSchema } from "@meetploy/sandbox-core/root-provision";
import {
	platformRootRecipientEvidenceSchema,
	rootBootTargetSchema,
	rootRecipientObservationSchema,
	rootTransportEnvelopeSchema,
} from "@meetploy/sandbox-core/root-transport";

import { ExecutionGuestRecipient } from "./execution-guest-recipient.js";

import type { Server, Socket } from "node:net";

export const EXECUTION_GUEST_RPC_SOCKET =
	"/run/ploy/execution-controller/recipient.sock";
export const EXECUTION_GUEST_RPC_REQUEST_BYTES = 65536;
export const EXECUTION_GUEST_RPC_RESPONSE_BYTES = 32768;
const nonce = z
	.string()
	.refine(
		(v) =>
			typeof v === "string" &&
			Buffer.from(v, "base64url").length === 32 &&
			Buffer.from(v, "base64url").toString("base64url") === v,
	);
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const receiptSchema = z
	.object({
		state: z.literal("committed"),
		provisionId: id,
		envelopeHash: hash,
		ticketHash: hash,
	})
	.strict();
const header = z.object({
	version: z.literal(1),
	authorityClass: z.literal("root-transport-request"),
	target: rootBootTargetSchema,
	challenge: nonce,
	issuedAt: time,
	expiresAt: time,
});
export const executionGuestRpcRequestSchema = z
	.discriminatedUnion("operation", [
		header
			.extend({
				operation: z.literal("observe"),
				payload: z.object({ recipientChallenge: nonce }).strict(),
			})
			.strict(),
		header
			.extend({
				operation: z.literal("provision"),
				payload: z
					.object({
						envelope: rootTransportEnvelopeSchema,
						evidence: platformRootRecipientEvidenceSchema,
						grant: platformRootTransportProvisionGrantSchema,
						ready: controllerReadyEvidenceSchema,
					})
					.strict(),
			})
			.strict(),
		header
			.extend({
				operation: z.literal("read-completed"),
				payload: z.object({ provisionId: id, envelopeHash: hash }).strict(),
			})
			.strict(),
	])
	.refine(
		(r) =>
			r.expiresAt > r.issuedAt &&
			r.expiresAt - r.issuedAt <= 3000 &&
			r.expiresAt <= r.target.originalExecutionExpiresAt &&
			(r.operation !== "observe" ||
				r.challenge !== r.payload.recipientChallenge),
	);
const replyHeader = z.object({
	version: z.literal(1),
	authorityClass: z.literal("root-transport-response"),
	target: rootBootTargetSchema,
	challenge: nonce,
	issuedAt: time,
	expiresAt: time,
});
export const executionGuestRpcResponseSchema = z.discriminatedUnion(
	"operation",
	[
		replyHeader
			.extend({
				operation: z.literal("observe"),
				result: z
					.object({
						state: z.literal("observed"),
						observation: rootRecipientObservationSchema,
					})
					.strict(),
			})
			.strict(),
		replyHeader
			.extend({
				operation: z.literal("provision"),
				result: z
					.object({ state: z.literal("committed"), receipt: receiptSchema })
					.strict(),
			})
			.strict(),
		replyHeader
			.extend({
				operation: z.literal("read-completed"),
				result: z.union([
					z
						.object({ state: z.literal("committed"), receipt: receiptSchema })
						.strict(),
					z.object({ state: z.literal("pending"), provisionId: id }).strict(),
				]),
			})
			.strict(),
	],
);
export const executionGuestRpcErrorSchema = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("root-transport-error"),
		state: z.literal("unknown"),
	})
	.strict();
export type ExecutionGuestRpcRequest = z.infer<
	typeof executionGuestRpcRequestSchema
>;
export type ExecutionGuestRpcResponse = z.infer<
	typeof executionGuestRpcResponseSchema
>;
const unknown = Object.freeze({
	version: 1 as const,
	authorityClass: "root-transport-error" as const,
	state: "unknown" as const,
});
function unavailable(): never {
	throw new Error("EXECUTION_GUEST_RPC_UNAVAILABLE");
}
function same(a: unknown, b: unknown): boolean {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
function canonical(raw: string, max: number): unknown {
	if (typeof raw !== "string" || Buffer.byteLength(raw) > max) {
		unavailable();
	}
	const parsed = parseExecutionJson(raw);
	if (executionSignedBytes(parsed).toString("utf8") !== raw) {
		unavailable();
	}
	return parsed;
}
function protectedSocket(): void {
	if (process.platform !== "linux" || process.getuid?.() !== 0) {
		unavailable();
	}
	let path = "";
	for (const part of EXECUTION_GUEST_RPC_SOCKET.split("/").filter(Boolean)) {
		path += "/" + part;
		const s = lstatSync(path);
		if (
			s.isSymbolicLink() ||
			s.uid !== 0 ||
			s.gid !== 0 ||
			(s.mode & 0o022) !== 0
		) {
			unavailable();
		}
		if (path === EXECUTION_GUEST_RPC_SOCKET) {
			if (!s.isSocket() || (s.mode & 0o777) !== 0o600) {
				unavailable();
			}
		} else if (!s.isDirectory()) {
			unavailable();
		}
	}
}
/** Root-boot-owned, unmounted transport primitive. Pinned public bootstrap is NOT current registry or effect authority. */
export class ExecutionGuestRpc {
	readonly #recipient: ExecutionGuestRecipient;
	readonly #target: z.infer<typeof rootBootTargetSchema>;
	readonly #seen = new Set<string>();
	#completed: z.infer<typeof receiptSchema> | undefined;
	#server: Server | undefined;
	public constructor(encodedPublicBootstrap: string) {
		this.#recipient = new ExecutionGuestRecipient(encodedPublicBootstrap);
		const input = parseExecutionJson(encodedPublicBootstrap) as {
			target: unknown;
		};
		this.#target = rootBootTargetSchema.parse(input.target);
	}
	public dispatch(
		raw: string,
		transportEnd = performance.now() + 3000,
	): string {
		try {
			const enteredMono = performance.now(),
				enteredWall = Date.now();
			const request = executionGuestRpcRequestSchema.parse(
				canonical(raw, EXECUTION_GUEST_RPC_REQUEST_BYTES),
			);
			const end = Math.min(
				transportEnd,
				enteredMono + request.expiresAt - enteredWall,
			);
			const check = () => {
				this.#recipient.status();
				if (
					Date.now() < enteredWall ||
					Date.now() < request.issuedAt ||
					Date.now() >= request.expiresAt ||
					performance.now() < enteredMono ||
					performance.now() >= end
				) {
					unavailable();
				}
			};
			check();
			if (
				!same(request.target, this.#target) ||
				this.#seen.has(request.challenge) ||
				this.#seen.size >= 4096
			) {
				unavailable();
			}
			this.#seen.add(request.challenge);
			let result: ExecutionGuestRpcResponse["result"];
			if (request.operation === "observe") {
				result = {
					state: "observed",
					observation: this.#recipient.observe(
						request.payload.recipientChallenge,
					),
				};
			} else if (request.operation === "provision") {
				const receipt = this.#recipient.provision(
					executionSignedBytes(request.payload).toString("utf8"),
					{ expiresAt: request.expiresAt, monotonicEnd: end },
				);
				this.#completed = structuredClone(receipt);
				result = { state: "committed", receipt };
			} else {
				const status = this.#recipient.status(),
					p = request.payload;
				if (status.provisionId !== p.provisionId) {
					unavailable();
				}
				if (status.state === "committed") {
					if (
						!this.#completed ||
						this.#completed.provisionId !== p.provisionId ||
						this.#completed.envelopeHash !== p.envelopeHash
					) {
						unavailable();
					}
					result = {
						state: "committed",
						receipt: structuredClone(this.#completed),
					};
				} else if (status.state === "created" || status.state === "observed") {
					result = { state: "pending", provisionId: p.provisionId };
				} else {
					unavailable();
				}
			}
			check();
			const response = executionGuestRpcResponseSchema.parse({
				version: 1,
				authorityClass: "root-transport-response",
				operation: request.operation,
				target: this.#target,
				challenge: request.challenge,
				issuedAt: request.issuedAt,
				expiresAt: request.expiresAt,
				result,
			});
			const bytes = executionSignedBytes(response);
			check();
			if (bytes.length > EXECUTION_GUEST_RPC_RESPONSE_BYTES) {
				unavailable();
			}
			return bytes.toString("utf8");
		} catch {
			return executionSignedBytes(unknown).toString("utf8");
		}
	}
	public async listen(): Promise<void> {
		this.#recipient.status();
		if (this.#server) {
			unavailable();
		}
		const server = createServer({ allowHalfOpen: true }, (socket) =>
			this.#connection(socket),
		);
		this.#server = server;
		server.on("error", () => this.close());
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(
				{
					path: EXECUTION_GUEST_RPC_SOCKET,
					readableAll: false,
					writableAll: false,
				},
				() => {
					try {
						chmodSocket();
						protectedSocket();
						resolve();
					} catch {
						reject(new Error("EXECUTION_GUEST_RPC_UNAVAILABLE"));
						this.close();
					}
				},
			);
		});
	}
	#connection(socket: Socket): void {
		const chunks: Buffer[] = [];
		let bytes = 0,
			ended = false;
		const end = performance.now() + 3000;
		const timer = setTimeout(() => {
			ended = true;
			socket.destroy();
		}, 3000);
		socket.on("error", () => {});
		socket.once("close", () => clearTimeout(timer));
		socket.on("data", (chunk) => {
			bytes += chunk.length;
			if (bytes > EXECUTION_GUEST_RPC_REQUEST_BYTES) {
				ended = true;
				socket.destroy();
				return;
			}
			chunks.push(Buffer.from(chunk));
		});
		socket.once("end", () => {
			clearTimeout(timer);
			if (ended) {
				return;
			}
			let response: string;
			try {
				response = this.dispatch(
					new TextDecoder("utf-8", { fatal: true }).decode(
						Buffer.concat(chunks),
					),
					end,
				);
			} catch {
				response = executionSignedBytes(unknown).toString("utf8");
			}
			socket.end(response);
		});
	}
	public close(): void {
		this.#recipient.close();
		this.#server?.close();
	}
}
function chmodSocket(): void {
	const stat = lstatSync(EXECUTION_GUEST_RPC_SOCKET);
	if (!stat.isSocket() || stat.isSymbolicLink() || stat.uid !== 0) {
		unavailable();
	}
	chownSync(EXECUTION_GUEST_RPC_SOCKET, 0, 0);
	chmodSync(EXECUTION_GUEST_RPC_SOCKET, 0o600);
}
/** Bridge input is public metadata/ciphertext only; no raw ticket, keys, arbitrary path or callback. */
export async function executionGuestRpcBridge(
	path: string,
	expectedSha256: string,
): Promise<ExecutionGuestRpcResponse> {
	const enteredMono = performance.now(),
		enteredWall = Date.now();
	if (
		!/^\/home\/user\/\.ploy\/env\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.recipient\.json$/.test(
			path,
		) ||
		!hash.safeParse(expectedSha256).success
	) {
		unavailable();
	}
	protectedSocket();
	let parent = "";
	for (const part of path.split("/").filter(Boolean).slice(0, -1)) {
		parent += "/" + part;
		const stat = lstatSync(parent);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			unavailable();
		}
	}
	const fd = openPublicStagedFile(path);
	let raw: Buffer;
	try {
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			before.nlink !== 1 ||
			before.size < 1 ||
			before.size > EXECUTION_GUEST_RPC_REQUEST_BYTES
		) {
			unavailable();
		}
		const bytes = Buffer.alloc(EXECUTION_GUEST_RPC_REQUEST_BYTES + 1);
		let count = 0,
			n = 0;
		while ((n = readSync(fd, bytes, count, bytes.length - count, null)) > 0) {
			count += n;
			if (count > EXECUTION_GUEST_RPC_REQUEST_BYTES) {
				unavailable();
			}
		}
		const after = fstatSync(fd);
		if (
			after.nlink !== 1 ||
			before.dev !== after.dev ||
			before.ino !== after.ino ||
			before.size !== after.size ||
			count !== before.size
		) {
			unavailable();
		}
		raw = bytes.subarray(0, count);
		if (createHash("sha256").update(raw).digest("hex") !== expectedSha256) {
			unavailable();
		}
	} finally {
		closeSync(fd);
	}
	const request = executionGuestRpcRequestSchema.parse(
		canonical(
			new TextDecoder("utf-8", { fatal: true }).decode(raw),
			EXECUTION_GUEST_RPC_REQUEST_BYTES,
		),
	);
	const budget = Math.min(3000, request.expiresAt - enteredWall);
	const available = budget - (performance.now() - enteredMono);
	if (
		available <= 0 ||
		Date.now() < enteredWall ||
		enteredWall < request.issuedAt ||
		Date.now() >= request.expiresAt
	) {
		unavailable();
	}
	return await new Promise((resolve, reject) => {
		const socket = createConnection(EXECUTION_GUEST_RPC_SOCKET),
			chunks: Buffer[] = [];
		let bytes = 0;
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error("EXECUTION_GUEST_RPC_UNAVAILABLE"));
		}, available);
		socket.on("data", (chunk) => {
			bytes += chunk.length;
			if (bytes > EXECUTION_GUEST_RPC_RESPONSE_BYTES) {
				socket.destroy();
				reject(new Error("EXECUTION_GUEST_RPC_UNAVAILABLE"));
			} else {
				chunks.push(Buffer.from(chunk));
			}
		});
		socket.once("error", () =>
			reject(new Error("EXECUTION_GUEST_RPC_UNAVAILABLE")),
		);
		socket.once("close", () => {
			clearTimeout(timer);
			reject(new Error("EXECUTION_GUEST_RPC_UNAVAILABLE"));
		});
		socket.once("end", () => {
			try {
				if (
					Date.now() < enteredWall ||
					Date.now() >= request.expiresAt ||
					performance.now() < enteredMono ||
					performance.now() - enteredMono >= budget
				) {
					unavailable();
				}
				protectedSocket();
				const reply = executionGuestRpcResponseSchema.parse(
					canonical(
						new TextDecoder("utf-8", { fatal: true }).decode(
							Buffer.concat(chunks),
						),
						EXECUTION_GUEST_RPC_RESPONSE_BYTES,
					),
				);
				if (
					reply.operation !== request.operation ||
					reply.challenge !== request.challenge ||
					reply.issuedAt !== request.issuedAt ||
					reply.expiresAt !== request.expiresAt ||
					!same(reply.target, request.target)
				) {
					unavailable();
				}
				if (
					reply.operation === "observe" &&
					request.operation === "observe" &&
					(!same(reply.result.observation.target, request.target) ||
						reply.result.observation.challenge !==
							request.payload.recipientChallenge)
				) {
					unavailable();
				}
				if (
					request.operation === "read-completed" &&
					reply.operation === "read-completed"
				) {
					if (
						reply.result.state === "pending" &&
						reply.result.provisionId !== request.payload.provisionId
					) {
						unavailable();
					}
					if (
						reply.result.state === "committed" &&
						(reply.result.receipt.provisionId !== request.payload.provisionId ||
							reply.result.receipt.envelopeHash !==
								request.payload.envelopeHash)
					) {
						unavailable();
					}
				}
				const finalWall = Date.now(),
					finalMono = performance.now();
				if (
					finalWall < enteredWall ||
					finalWall >= request.expiresAt ||
					finalMono < enteredMono ||
					finalMono - enteredMono >= budget
				) {
					unavailable();
				}
				resolve(reply);
			} catch {
				reject(new Error("EXECUTION_GUEST_RPC_UNAVAILABLE"));
			}
		});
		socket.end(raw);
	});
}
function openPublicStagedFile(path: string): number {
	const parts = path.split("/").filter(Boolean),
		file = parts.pop();
	const flags =
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
	let directory = openSync("/", flags);
	try {
		for (const part of parts) {
			const next = openSync(`/proc/self/fd/${directory}/${part}`, flags);
			const previous = directory;
			directory = next;
			closeSync(previous);
		}
		return openSync(
			`/proc/self/fd/${directory}/${file}`,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} finally {
		closeSync(directory);
	}
}
