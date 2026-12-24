/**
 * Development mode support for Ploy Next.js integration.
 *
 * Provides initPloyForDev() which sets up mock DB, Queue, and Workflow
 * clients that proxy to the local Ploy API for development with `next dev`.
 */

import { encodeDbParams } from "./db-params.js";
import { createDevCache } from "./dev-cache.js";
import { installFetchRuntimeParity } from "./dev-fetch.js";
import { createEmailError } from "./email-inbound-runtime.js";
import { initializeFileStorage } from "./fs-binding-runtime.js";
import { ensurePloyHandlerRoute } from "./handler-route.js";
import { registerHandlers } from "./handler.js";
import { importPloyHandlers } from "./handlers-source.js";
import {
	readQueueDelivery,
	type QueueDeliveryFailure,
} from "./queue-delivery.js";

import type { PloyContext, PloyDevConfig, PloyEnv } from "./types.js";
import type {
	Database,
	D1DatabaseSession,
	D1ExecResult,
	DBPreparedStatement,
	DBResult,
	EmailBinding,
	EmailSendOptions,
	EmailSendResult,
	PloyAuth,
	PloyAuthPasswordSignInResult,
	PloyAuthProvider,
	PloyAuthSession,
	PloyAuthSignInResult,
	PloyAuthSignUpResult,
	PloyProviderToken,
	PloyUser,
	PloyUserSignInMethods,
	StateBinding,
	StateUpdateDoc,
	QueueBinding,
	QueueBatchMessage,
	QueueSendOptions,
	QueueSendResult,
	QueueSendBatchResult,
	WorkflowBinding,
	WorkflowExecution,
	WorkflowTriggerResult,
} from "@meetploy/types";

const PLOY_CONTEXT_SYMBOL = Symbol.for("__ploy-context__");

// Store queue processor interval for cleanup
let queueProcessorInterval: ReturnType<typeof setInterval> | null = null;

// Store workflow handler URL for use by createDevWorkflow
let workflowHandlerUrlGlobal: string | undefined;

interface WorkflowEntryDev {
	handler: (context: {
		input: unknown;
		step: unknown;
		env: unknown;
	}) => Promise<unknown>;
	onError?: (
		error: Error,
		context: { input: unknown; step: unknown; env: unknown },
	) => Promise<void>;
}

interface DevHandlers {
	message?: (event: unknown, env: unknown, ctx: unknown) => Promise<void>;
	workflows?: Record<string, WorkflowEntryDev>;
	scheduled?: (
		event: unknown,
		env: unknown,
		ctx: unknown,
	) => void | Promise<void>;
	email?: (
		message: unknown,
		env: unknown,
		ctx: unknown,
	) => void | Promise<void>;
}

/**
 * Create the app's Ploy handler route when it is missing, so queue, workflow,
 * cron, and email deliveries have somewhere to land.
 */
async function createHandlerRoute(): Promise<void> {
	try {
		const result = await ensurePloyHandlerRoute();
		if (result.status === "created") {
			// eslint-disable-next-line no-console
			console.log(
				`[Ploy] Created ${result.path ?? "the Ploy handler route"} for local queue, workflow, cron, and email delivery`,
			);
		} else if (result.status === "skipped") {
			// eslint-disable-next-line no-console
			console.warn(
				"[Ploy] No app directory found. Queue, workflow, cron, and email deliveries need a route that re-exports GET and POST from @meetploy/nextjs/handler at /ploy-handler.",
			);
		}
	} catch (error) {
		// eslint-disable-next-line no-console
		console.warn(
			`[Ploy] Could not create the Ploy handler route (${error instanceof Error ? error.message : String(error)}). Add app/ploy-handler/[[...path]]/route.ts re-exporting GET and POST from @meetploy/nextjs/handler.`,
		);
	}
}

/**
 * Find and import the user's Ploy handlers file.
 */
async function findAndImportHandlers(): Promise<DevHandlers | null> {
	const loaded = await importPloyHandlers<DevHandlers>();
	if (!loaded) {
		return null;
	}

	// eslint-disable-next-line no-console
	console.log(`[Ploy] Loaded handlers from ${loaded.path}`);
	return loaded.handlers;
}

/**
 * Create a queue processor that polls for messages and delivers them to the handler URL.
 */
function startQueueProcessor(
	queueBindings: Record<string, string>,
	apiUrl: string,
	handlerUrl: string,
): void {
	if (queueProcessorInterval) {
		return;
	}

	async function processQueues(): Promise<void> {
		for (const [bindingName, queueName] of Object.entries(queueBindings)) {
			await processQueue(bindingName, queueName);
		}
	}

	async function processQueue(
		bindingName: string,
		queueName: string,
	): Promise<void> {
		try {
			// Receive messages from the queue via mock server
			const receiveResponse = await fetch(`${apiUrl}/queue/receive`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					queueName,
					maxMessages: 10,
					visibilityTimeoutSeconds: 30,
				}),
			});

			if (!receiveResponse.ok) {
				return;
			}

			const receiveResult = (await receiveResponse.json()) as {
				success: boolean;
				messages?: Array<{
					id: string;
					payload: unknown;
					attempt: number;
					deliveryId: string;
				}>;
				error?: string;
			};

			if (!receiveResult.success || !receiveResult.messages?.length) {
				return;
			}

			// Process each message by calling the handler URL
			for (const message of receiveResult.messages) {
				let failure: QueueDeliveryFailure | null;
				try {
					const handlerResponse = await fetch(handlerUrl, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Ploy-Queue-Delivery": "true",
							"X-Ploy-Queue-Name": queueName,
							"X-Ploy-Queue-Binding": bindingName,
							"X-Ploy-Message-Id": message.id,
							"X-Ploy-Delivery-Id": message.deliveryId,
							"X-Ploy-Message-Attempt": String(message.attempt),
						},
						body: JSON.stringify(message.payload),
					});

					failure = await readQueueDelivery(handlerResponse);
				} catch (err) {
					failure = { error: err instanceof Error ? err.message : String(err) };
				}

				await fetch(`${apiUrl}/queue/${failure === null ? "ack" : "retry"}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						messageId: message.id,
						deliveryId: message.deliveryId,
						...failure,
					}),
				}).catch(() => {});
			}
		} catch {
			// Ignore errors in queue polling
		}
	}

	queueProcessorInterval = setInterval(() => {
		processQueues().catch(() => {});
	}, 1000);

	// eslint-disable-next-line no-console
	console.log(
		`[Ploy] Queue processor started, polling ${apiUrl}/queue/receive, delivering to ${handlerUrl}`,
	);
}

/**
 * Stop the queue processor.
 */
function stopQueueProcessor(): void {
	if (queueProcessorInterval) {
		clearInterval(queueProcessorInterval);
		queueProcessorInterval = null;
	}
}

function getFirstValueOrThrow<T>(
	row: Record<string, unknown>,
	colName: string,
): T | null {
	if (!(colName in row)) {
		throw new Error(`D1_ERROR: no such column: ${colName}`);
	}

	return (row[colName] as T) ?? null;
}

function getStateErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function createStateRequestError(
	action: string,
	endpoint: string,
	error: unknown,
): Error {
	const message = `State ${action} failed while calling ${endpoint}: ${getStateErrorMessage(error)}`;
	if (error instanceof Error) {
		return new Error(message, { cause: error });
	}
	return new Error(message);
}

async function requestState(
	action: string,
	apiUrl: string,
	payload: Record<string, unknown>,
): Promise<Response> {
	const endpoint = `${apiUrl}/state/${action}`;
	let response: Response;

	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
	} catch (error) {
		throw createStateRequestError(action, endpoint, error);
	}

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(
			`State ${action} failed (status ${response.status} ${response.statusText}) from ${endpoint}: ${errorText || "empty response body"}`,
		);
	}

	return response;
}

function createStreamFromArrayBuffer(buffer: ArrayBuffer): ReadableStream {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(buffer));
			controller.close();
		},
	});
}

function base64Encode(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	}
	return btoa(binary);
}

function base64Decode(value: string): Uint8Array {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

async function encodeStateValue(
	value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
): Promise<{ value: string; encoding: "text" | "base64" }> {
	if (typeof value === "string") {
		return { value, encoding: "text" };
	}

	if (value instanceof ArrayBuffer) {
		return { value: base64Encode(new Uint8Array(value)), encoding: "base64" };
	}

	if (ArrayBuffer.isView(value)) {
		return {
			value: base64Encode(
				new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
			),
			encoding: "base64",
		};
	}

	const reader = value.getReader();
	const chunks: Uint8Array[] = [];
	let totalLength = 0;

	while (true) {
		const result = await reader.read();
		if (result.done) {
			break;
		}

		const chunk =
			result.value instanceof Uint8Array
				? result.value
				: new Uint8Array(result.value);
		chunks.push(chunk);
		totalLength += chunk.byteLength;
	}

	const merged = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}

	return { value: base64Encode(merged), encoding: "base64" };
}

function decodeStateValue(
	storedValue: string | null,
	encoding: string,
	type: "text" | "json" | "arrayBuffer" | "stream",
): unknown | null {
	if (storedValue === null) {
		return null;
	}

	const bytes =
		encoding === "base64"
			? base64Decode(storedValue)
			: new TextEncoder().encode(storedValue);

	if (type === "arrayBuffer") {
		return bytes.buffer.slice(
			bytes.byteOffset,
			bytes.byteOffset + bytes.byteLength,
		) as ArrayBuffer;
	}

	if (type === "stream") {
		return createStreamFromArrayBuffer(
			bytes.buffer.slice(
				bytes.byteOffset,
				bytes.byteOffset + bytes.byteLength,
			) as ArrayBuffer,
		);
	}

	const text =
		encoding === "base64" ? new TextDecoder().decode(bytes) : storedValue;
	if (type === "json") {
		return JSON.parse(text);
	}

	return text;
}

function resolveStateExpiration(options?: {
	expiration?: number;
	expirationTtl?: number;
}): number | null {
	if (!options) {
		return null;
	}

	if (options.expiration !== undefined && options.expirationTtl !== undefined) {
		throw new Error(
			"KV put failed: specify either expiration or expirationTtl, not both",
		);
	}

	if (options.expiration !== undefined) {
		return options.expiration;
	}

	if (options.expirationTtl !== undefined) {
		return Math.floor(Date.now() / 1000) + options.expirationTtl;
	}

	return null;
}

function resolveStateGetType(
	options?:
		| "text"
		| "json"
		| "arrayBuffer"
		| "stream"
		| { type?: "text" | "json" | "arrayBuffer" | "stream"; cacheTtl?: number },
): "text" | "json" | "arrayBuffer" | "stream" {
	if (!options) {
		return "text";
	}

	if (typeof options === "string") {
		return options;
	}

	return options.type ?? "text";
}

function createDevState(stateName: string, apiUrl: string): StateBinding {
	const getSingle = async (
		key: string,
		type: "text" | "json" | "arrayBuffer" | "stream",
	): Promise<unknown> => {
		const response = await requestState("get", apiUrl, { stateName, key });
		const result = (await response.json()) as {
			value?: string | null;
			encoding?: string;
		};
		return decodeStateValue(
			result.value ?? null,
			result.encoding ?? "text",
			type,
		);
	};

	const getWithMetadataSingle = async (
		key: string,
		type: "text" | "json" | "arrayBuffer" | "stream",
	): Promise<{ value: unknown | null; metadata: unknown | null }> => {
		const response = await requestState("get-with-metadata", apiUrl, {
			stateName,
			key,
		});
		const result = (await response.json()) as {
			value?: string | null;
			encoding?: string;
			metadata?: unknown;
		};
		return {
			value: decodeStateValue(
				result.value ?? null,
				result.encoding ?? "text",
				type,
			),
			metadata: result.metadata ?? null,
		};
	};

	return {
		async get(
			keyOrKeys: string | string[],
			options?:
				| "text"
				| "json"
				| "arrayBuffer"
				| "stream"
				| {
						type?: "text" | "json" | "arrayBuffer" | "stream";
						cacheTtl?: number;
				  },
		): Promise<unknown> {
			const type = resolveStateGetType(options);
			if (Array.isArray(keyOrKeys)) {
				const entries = await Promise.all(
					keyOrKeys.map(
						async (key) => [key, await getSingle(key, type)] as const,
					),
				);
				return new Map(entries);
			}

			return await getSingle(keyOrKeys, type);
		},
		async getWithMetadata(
			key: string,
			options?:
				| "text"
				| "json"
				| "arrayBuffer"
				| "stream"
				| {
						type?: "text" | "json" | "arrayBuffer" | "stream";
						cacheTtl?: number;
				  },
		): Promise<{ value: unknown | null; metadata: unknown | null }> {
			return await getWithMetadataSingle(key, resolveStateGetType(options));
		},
		async put(
			key: string,
			value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
			options?: {
				expiration?: number;
				expirationTtl?: number;
				metadata?: unknown;
			},
		): Promise<void> {
			const encoded = await encodeStateValue(value);
			await requestState("set", apiUrl, {
				stateName,
				key,
				value: encoded.value,
				encoding: encoded.encoding,
				metadata: options?.metadata ?? null,
				expiration: resolveStateExpiration(options),
			});
		},
		async set(key: string, value: string): Promise<void> {
			await this.put(key, value);
		},
		async delete(key: string): Promise<void> {
			await requestState("delete", apiUrl, { stateName, key });
		},
		async list(options?: {
			prefix?: string;
			limit?: number;
			cursor?: string;
		}): Promise<{
			keys: Array<{ name: string; expiration?: number; metadata?: unknown }>;
			list_complete: boolean;
			cursor?: string;
		}> {
			const response = await requestState("list", apiUrl, {
				stateName,
				...options,
			});
			const raw = (await response.json()) as {
				keys: Array<{ name: string; expiration?: number; metadata?: unknown }>;
				list_complete: boolean;
				cursor?: string | null;
			};

			const normalizedCursor =
				!raw.cursor || raw.list_complete ? undefined : raw.cursor;

			return normalizedCursor
				? { ...raw, cursor: normalizedCursor }
				: { keys: raw.keys, list_complete: raw.list_complete };
		},
		async update(key: string, update: StateUpdateDoc): Promise<void> {
			await requestState("update", apiUrl, {
				stateName,
				key,
				update,
			});
		},
	} as StateBinding;
}

/**
 * Create a mock Database for local development.
 * Proxies requests to the emulator's mock server.
 */
function createDevDB(databaseId: string, apiUrl: string): Database {
	const db: Database = {
		async dump(): Promise<ArrayBuffer> {
			const response = await fetch(`${apiUrl}/db`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "dump",
				}),
			});
			if (!response.ok) {
				throw new Error(`DB dump failed: ${await response.text()}`);
			}
			return await response.arrayBuffer();
		},
		prepare(query: string): DBPreparedStatement {
			let boundParams: unknown[] = [];
			const stmt: DBPreparedStatement = {
				__db_data: { query, params: boundParams },
				bind(...values: unknown[]) {
					boundParams = encodeDbParams(values);
					stmt.__db_data = { query, params: boundParams };
					return stmt;
				},
				async run<T = unknown>(): Promise<DBResult<T>> {
					const response = await fetch(`${apiUrl}/db`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							databaseId,
							method: "prepare",
							query,
							params: boundParams,
						}),
					});
					if (!response.ok) {
						throw new Error(`DB query failed: ${await response.text()}`);
					}
					return (await response.json()) as DBResult<T>;
				},
				async all<T = unknown>(): Promise<DBResult<T>> {
					return await stmt.run<T>();
				},
				async first<T = unknown>(colName?: string): Promise<T | null> {
					const result = await stmt.run<Record<string, unknown>>();
					if (result.results.length === 0) {
						return null;
					}
					const firstRow = result.results[0];
					if (colName) {
						return getFirstValueOrThrow<T>(firstRow, colName);
					}
					return firstRow as T;
				},
				async raw<T = unknown>(options?: {
					columnNames?: boolean;
				}): Promise<T[][]> {
					const result = await stmt.run<Record<string, unknown>>();
					if (result.results.length === 0) {
						return [];
					}
					const keys = Object.keys(result.results[0]);
					const rows = result.results.map(
						(row: Record<string, unknown>) => keys.map((k) => row[k]) as T[],
					);
					if (options?.columnNames) {
						return [keys as T[], ...rows];
					}
					return rows;
				},
			};
			return stmt;
		},
		async exec(query: string): Promise<D1ExecResult> {
			const response = await fetch(`${apiUrl}/db`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "exec",
					query,
				}),
			});
			if (!response.ok) {
				throw new Error(`DB exec failed: ${await response.text()}`);
			}
			return (await response.json()) as D1ExecResult;
		},
		async batch<T = unknown>(
			statements: DBPreparedStatement[],
		): Promise<DBResult<T>[]> {
			const stmts = statements.map((statement) => {
				const data = statement.__db_data;
				if (!data) {
					throw new Error(
						"DB batch failed: statement is missing bound query data",
					);
				}
				return data;
			});
			const response = await fetch(`${apiUrl}/db`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "batch",
					statements: stmts,
				}),
			});
			if (!response.ok) {
				throw new Error(`DB batch failed: ${await response.text()}`);
			}
			return (await response.json()) as DBResult<T>[];
		},
		withSession(): D1DatabaseSession {
			return {
				prepare(query: string): DBPreparedStatement {
					return db.prepare(query);
				},
				async batch<T = unknown>(
					statements: DBPreparedStatement[],
				): Promise<DBResult<T>[]> {
					return await db.batch(statements);
				},
				getBookmark(): string | null {
					return null;
				},
			};
		},
	};

	return db;
}

/**
 * Create a mock PloyAuth binding for local development.
 * Proxies token verification to the emulator's mock server.
 */
function createDevPloyAuth(apiUrl: string): PloyAuth {
	// Emails link to the emulator's own auth pages, which work without a
	// rewrite in the app.
	const origin = new URL(apiUrl).origin;
	return {
		async signup(email, password, metadata, options) {
			const account = { email, password, metadata };
			// Like in production, the call without options sends no email.
			if (!options) {
				return await devAuthPost<PloyAuthSignUpResult>(
					apiUrl,
					"/signup",
					account,
				);
			}
			const { ip, redirect, transport } = options;
			return await devAuthPost<PloyAuthSignUpResult>(
				apiUrl,
				"/signup",
				{ ...account, redirect, transport, clientIp: ip },
				origin,
			);
		},
		async signin(email, password, options) {
			return await devAuthPost<PloyAuthPasswordSignInResult>(
				apiUrl,
				"/signin",
				{
					email,
					password,
					transport: options?.transport,
					clientIp: options?.ip,
				},
			);
		},
		async requestEmailCode(email, options) {
			const { ip, metadata, redirect } = options ?? {};
			await devAuthPost(
				apiUrl,
				"/email-code",
				{ email, metadata, redirect, clientIp: ip },
				origin,
			);
		},
		async verifyEmailCode(email, code, options) {
			return await devAuthPost<{ user: PloyUser; session: PloyAuthSession }>(
				apiUrl,
				"/email-code/verify",
				{ email, code, transport: "token", clientIp: options?.ip },
			);
		},
		async requestPasswordReset(email, options) {
			await devAuthPost(
				apiUrl,
				"/password/forgot",
				{ email, redirect: options?.redirect, clientIp: options?.ip },
				origin,
			);
		},
		async resetPassword(token, password, options) {
			await devAuthPost(apiUrl, "/password/reset", {
				token,
				password,
				clientIp: options?.ip,
			});
		},
		async getUser(token: string): Promise<PloyUser | null> {
			try {
				const response = await fetch(`${apiUrl}/auth/me`, {
					headers: {
						Authorization: `Bearer ${token}`,
					},
				});

				if (!response.ok) {
					return null;
				}

				const data = (await response.json()) as { user: PloyUser };
				return data.user;
			} catch {
				return null;
			}
		},
		async verifyToken(token: string): Promise<boolean> {
			try {
				const response = await fetch(`${apiUrl}/auth/me`, {
					headers: {
						Authorization: `Bearer ${token}`,
					},
				});
				return response.ok;
			} catch {
				return false;
			}
		},
		async getProviderToken(
			token: string,
			provider: PloyAuthProvider,
		): Promise<PloyProviderToken | null> {
			const response = await fetch(
				`${apiUrl}/auth/provider-token/${encodeURIComponent(provider)}`,
				{ headers: { Authorization: `Bearer ${token}` } },
			);
			if (response.ok) {
				return (await response.json()) as PloyProviderToken;
			}
			if ([401, 404, 409].includes(response.status)) {
				return null;
			}
			throw new Error(`Provider token request failed: ${response.status}`);
		},
		async getSignInMethods(
			userIds: string[],
		): Promise<PloyUserSignInMethods[]> {
			const response = await fetch(`${apiUrl}/auth/users/sign-in-methods`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userIds }),
			});
			if (!response.ok) {
				throw new Error(`Sign-in methods request failed: ${response.status}`);
			}
			return ((await response.json()) as { users: PloyUserSignInMethods[] })
				.users;
		},
		async signInWithIdToken(input, options) {
			const { provider, ...body } = input;
			return await devAuthPost<PloyAuthSignInResult>(
				apiUrl,
				`/oauth/${encodeURIComponent(provider)}/id-token`,
				{ ...body, clientIp: options?.ip },
			);
		},
		async refreshSession(refreshToken, options) {
			return (
				await devAuthPost<{ session: PloyAuthSession }>(apiUrl, "/token", {
					grant_type: "refresh_token",
					refresh_token: refreshToken,
					clientIp: options?.ip,
				})
			).session;
		},
		async revokeSession(token) {
			await devAuthPost(apiUrl, "/token/revoke", { token });
		},
		async issueSession(userId, options) {
			return await devAuthPost<{ user: PloyUser; session: PloyAuthSession }>(
				apiUrl,
				"/sessions",
				{ userId, clientIp: options?.ip },
			);
		},
		async deleteUser(userId, options) {
			const data = await devAuthPost<{
				revokedProviders: PloyAuthProvider[];
			}>(apiUrl, "/users/delete", {
				userId,
				revokeProviderTokens: options?.revokeProviderTokens === true,
			});
			return { revokedProviders: data.revokedProviders };
		},
	};
}

/**
 * POST to the emulator's auth routes, throwing its error like the binding. A
 * call that sends an email names the origin its links point to.
 */
async function devAuthPost<T = unknown>(
	apiUrl: string,
	path: string,
	body: Record<string, unknown>,
	publicOrigin?: string,
): Promise<T> {
	const response = await fetch(`${apiUrl}/auth${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Ploy-Auth-Transport": "binding",
			...(publicOrigin ? { "X-Ploy-Public-Origin": publicOrigin } : {}),
		},
		body: JSON.stringify(body),
	});
	const data = (await response.json().catch(() => ({}))) as T & {
		message?: string;
		code?: string;
	};
	if (!response.ok) {
		throw Object.assign(new Error(data.message ?? "Auth request failed"), {
			status: response.status,
			code: data.code,
		});
	}
	return data;
}

/**
 * Create the Ploy Email binding for local development. The emulator checks
 * the sender like production and captures the email in the local inbox.
 */
function createDevEmail(apiUrl: string): EmailBinding {
	return {
		async send(message: EmailSendOptions): Promise<EmailSendResult> {
			const response = await fetch(`${apiUrl}/email/send`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(message),
			});
			const data = (await response.json().catch(() => null)) as {
				id?: string;
				messageId?: string;
				code?: string;
				message?: string;
			} | null;
			if (!response.ok) {
				throw createEmailError(response.status, data);
			}
			return { id: data?.id ?? "", messageId: data?.messageId ?? "" };
		},
	};
}

/**
 * Create a mock QueueBinding for local development.
 * Proxies requests to the emulator's mock server.
 */
function createDevQueue(queueName: string, apiUrl: string): QueueBinding {
	return {
		async send(
			payload: unknown,
			opts?: QueueSendOptions,
		): Promise<QueueSendResult> {
			const response = await fetch(`${apiUrl}/queue/send`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					queueName,
					payload,
					delaySeconds: opts?.delaySeconds,
				}),
			});
			if (!response.ok) {
				throw new Error(`Queue send failed: ${await response.text()}`);
			}
			const result = (await response.json()) as {
				success: boolean;
				messageId?: string;
				error?: string;
			};
			if (!result.success) {
				throw new Error(result.error ?? "Queue send failed");
			}
			return { messageId: result.messageId ?? "" };
		},

		async sendBatch(
			messages: QueueBatchMessage[],
		): Promise<QueueSendBatchResult> {
			const response = await fetch(`${apiUrl}/queue/batch-send`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					queueName,
					messages,
				}),
			});
			if (!response.ok) {
				throw new Error(`Queue batch send failed: ${await response.text()}`);
			}
			const result = (await response.json()) as {
				success: boolean;
				messageIds?: string[];
				error?: string;
			};
			if (!result.success) {
				throw new Error(result.error ?? "Queue batch send failed");
			}
			return { messageIds: result.messageIds ?? [] };
		},
	};
}

/**
 * Create a mock WorkflowBinding for local development.
 * Proxies requests to the emulator's mock server.
 */
function createDevWorkflow(
	workflowName: string,
	apiUrl: string,
): WorkflowBinding {
	return {
		async trigger(input?: unknown): Promise<WorkflowTriggerResult> {
			const response = await fetch(`${apiUrl}/workflow/trigger`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				// The emulator dispatches the execution step by step to the
				// handler route.
				body: JSON.stringify({
					workflowName,
					input,
					dispatchUrl: workflowHandlerUrlGlobal,
				}),
			});
			if (!response.ok) {
				throw new Error(`Workflow trigger failed: ${await response.text()}`);
			}
			const result = (await response.json()) as {
				success: boolean;
				executionId?: string;
				dispatched?: boolean;
				error?: string;
			};
			if (!result.success) {
				throw new Error(result.error ?? "Workflow trigger failed");
			}

			// An emulator that predates dispatchUrl leaves dispatch to us; the
			// handler then runs the whole workflow in one request.
			if (workflowHandlerUrlGlobal && result.dispatched !== true) {
				fetch(workflowHandlerUrlGlobal, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Ploy-Workflow-Execution": "true",
						"X-Ploy-Workflow-Name": workflowName,
						"X-Ploy-Execution-Id": result.executionId ?? "",
					},
					body: JSON.stringify(input),
				}).catch(() => {
					// Ignore errors - the workflow will be marked as failed if needed
				});
			}

			return { executionId: result.executionId ?? "" };
		},

		async getExecution(id: string): Promise<WorkflowExecution> {
			const response = await fetch(`${apiUrl}/workflow/status`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId: id }),
			});
			if (!response.ok) {
				throw new Error(`Workflow status failed: ${await response.text()}`);
			}
			const result = (await response.json()) as {
				success: boolean;
				execution?: {
					id: string;
					status: string;
					output?: unknown;
					error?: string;
				};
				error?: string;
			};
			if (!result.success) {
				throw new Error(result.error ?? "Workflow status failed");
			}
			const exec = result.execution ?? {
				id: "",
				status: "unknown",
				output: undefined,
				error: undefined,
			};
			return {
				id: exec.id,
				status: exec.status as WorkflowExecution["status"],
				output: exec.output,
				errorMessage: exec.error,
			};
		},

		async cancel(id: string): Promise<void> {
			const response = await fetch(`${apiUrl}/workflow/cancel`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId: id }),
			});
			if (!response.ok) {
				throw new Error(`Workflow cancel failed: ${await response.text()}`);
			}
			const result = (await response.json()) as {
				success: boolean;
				error?: string;
			};
			if (!result.success) {
				throw new Error(result.error ?? "Workflow cancel failed");
			}
		},
	};
}

/**
 * Parse a YAML section to extract key-value bindings.
 */
function parseYamlSection(
	content: string,
	sectionName: string,
): Record<string, string> {
	const regex = new RegExp(`^${sectionName}:\\s*\\n((?:\\s+\\S.*\\n?)+)`, "m");
	const match = content.match(regex);
	if (!match) {
		return {};
	}

	const bindings: Record<string, string> = {};
	const lines = match[1].split("\n");

	let currentBinding: string | null = null;
	for (const line of lines) {
		// Top-level binding line (2-space or 1-tab indent): "  MY_BINDING: value" or "  MY_BINDING:"
		const topLevel = line.match(/^(?:\t| {2})(\w+):\s*(.*)$/);
		if (topLevel) {
			currentBinding = topLevel[1].trim();
			const value = topLevel[2].trim();
			if (value) {
				// Simple string value: "MY_BINDING: my-name"
				bindings[currentBinding] = value;
			}
			continue;
		}
		// Nested line (4+ spaces or 2+ tabs): "    name: my-name"
		if (currentBinding && !bindings[currentBinding]) {
			const nested = line.match(/^\s{4,}name:\s*(.+)$/);
			if (nested) {
				bindings[currentBinding] = nested[1].trim();
			}
		}
	}

	return bindings;
}

/**
 * Strip a surrounding pair of quotes from a scalar value.
 */
function unquote(value: string): string {
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'")))
	) {
		return value.slice(1, -1);
	}
	return value;
}

/**
 * Parse a dotenv file's contents into key/value pairs.
 */
function parseDotEnv(content: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) {
			continue;
		}
		const eqIndex = trimmed.indexOf("=");
		if (eqIndex === -1) {
			continue;
		}
		result[trimmed.slice(0, eqIndex).trim()] = unquote(
			trimmed.slice(eqIndex + 1).trim(),
		);
	}
	return result;
}

/**
 * Loads the project's `.env` file.
 *
 * Every entry is exposed, with no declaration anywhere — the local counterpart
 * of production, where every variable set in the project settings is injected.
 */
async function loadEnvVars(): Promise<Record<string, string>> {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");

	try {
		const content = await fs.readFile(
			path.resolve(process.cwd(), ".env"),
			"utf-8",
		);
		return parseDotEnv(content);
	} catch {
		// No .env file is the normal case.
		return {};
	}
}

interface ParsedEmailConfig {
	/** `email.binding`: the env name of the send binding. */
	binding?: string;
	/** Whether `email.receive` is set, so email() needs the handler route. */
	receives: boolean;
}

/**
 * Parse ploy.yaml to extract binding configuration.
 */
async function parseBindingsFromConfig(configPath: string): Promise<
	PloyDevConfig["bindings"] & {
		auth?: boolean;
		cron?: Record<string, string>;
		email?: ParsedEmailConfig;
	}
> {
	try {
		// Dynamic imports to avoid bundling in production
		const fs = await import("node:fs/promises");
		const path = await import("node:path");

		const resolvedPath = path.resolve(process.cwd(), configPath);
		const content = await fs.readFile(resolvedPath, "utf-8");

		// Check for auth config
		const hasAuth = /^auth:\s*\n/m.test(content);

		// Parse all binding sections
		const dbBindings = parseYamlSection(content, "db");
		const stateBindings = parseYamlSection(content, "state");
		const cacheBindings = parseYamlSection(content, "cache");
		const queueBindings = parseYamlSection(content, "queue");
		const workflowBindings = parseYamlSection(content, "workflow");
		const fsBindings = parseYamlSection(content, "fs");
		// Cron expressions are quoted scalars ("*/10 * * * * *"), not names.
		const cronBindings = Object.fromEntries(
			Object.entries(parseYamlSection(content, "cron")).map(([name, expr]) => [
				name,
				unquote(expr),
			]),
		);

		const emailBlock = /^email:\s*\n((?:\s+\S.*\n?)+)/m.exec(content)?.[1];
		const emailSection = emailBlock ? parseYamlSection(content, "email") : null;

		return {
			db: dbBindings,
			state: stateBindings,
			cache: cacheBindings,
			queue: queueBindings,
			workflow: workflowBindings,
			fs: fsBindings,
			cron: cronBindings,
			auth: hasAuth,
			email: emailSection
				? {
						binding: emailSection.binding
							? unquote(emailSection.binding)
							: undefined,
						receives: /^\s+receive:/m.test(emailBlock ?? ""),
					}
				: undefined,
		};
	} catch (error) {
		// File not found or parse error - return empty bindings
		if (
			error instanceof Error &&
			"code" in error &&
			(error as NodeJS.ErrnoException).code === "ENOENT"
		) {
			return {
				db: {},
				state: {},
				cache: {},
				queue: {},
				workflow: {},
				cron: {},
			};
		}
		// eslint-disable-next-line no-console
		console.warn("[Ploy] Failed to parse ploy.yaml:", error);
		return { db: {}, state: {}, cache: {}, queue: {}, workflow: {}, cron: {} };
	}
}

/**
 * Initialize Ploy context for local development with next dev.
 *
 * Call this in your next.config.ts to enable DB bindings during development.
 * The function parses your ploy.yaml file to discover database bindings
 * and creates mock DB clients that proxy to the local Ploy API.
 *
 * For queue and workflow handlers, it automatically imports your ploy.ts file
 * and registers the handlers. You just need to create a route file at
 * `app/ploy-handler/[[...path]]/route.ts` with:
 *
 * ```typescript
 * export { GET, POST } from "@meetploy/nextjs/handler";
 * ```
 *
 * @example
 * ```typescript
 * // next.config.ts
 * import type { NextConfig } from "next";
 *
 * if (process.env.NODE_ENV === "development") {
 *   const { initPloyForDev } = await import("@meetploy/nextjs");
 *   await initPloyForDev();
 * }
 *
 * const nextConfig: NextConfig = {
 *   // your config...
 * };
 *
 * export default nextConfig;
 * ```
 */
export async function initPloyForDev(config?: PloyDevConfig): Promise<void> {
	// Only run in development
	if (process.env.NODE_ENV !== "development") {
		return;
	}

	// Check if already initialized
	if ((globalThis as Record<string, unknown>).__PLOY_DEV_INITIALIZED__) {
		return;
	}
	(globalThis as Record<string, unknown>).__PLOY_DEV_INITIALIZED__ = true;

	installFetchRuntimeParity();

	const apiUrl =
		config?.apiUrl ??
		process.env.PLOY_MOCK_SERVER_URL ??
		"http://localhost:4003";
	const configPath = config?.configPath ?? "./ploy.yaml";

	// Get bindings from config or ploy.yaml
	let bindings: {
		db?: Record<string, string>;
		state?: Record<string, string>;
		cache?: Record<string, string>;
		queue?: Record<string, string>;
		workflow?: Record<string, string>;
		fs?: Record<string, string>;
		cron?: Record<string, string>;
		auth?: boolean;
		email?: ParsedEmailConfig;
	} = config?.bindings ?? {};
	const parsedConfig = await parseBindingsFromConfig(configPath);
	if (!config?.bindings) {
		bindings = parsedConfig;
	} else {
		// Merge with parsed auth, cron, and email config. None is a binding
		// the caller can pass in: cron triggers and received emails are
		// dispatched to the handlers module, not exposed on env.
		bindings.auth = parsedConfig.auth;
		bindings.cron = parsedConfig.cron;
		bindings.email = parsedConfig.email;
	}

	// Build env object with mock bindings
	const env: PloyEnv = {};

	// Next has already loaded `.env` onto process.env by the time next.config
	// runs, so nothing is written there. What is missing is env.vars, which the
	// deployment always provides — mirror it so a worker reading env.vars.FOO
	// behaves the same locally as in production.
	const envVars = await loadEnvVars();
	env.vars = envVars;

	if (bindings.db) {
		for (const [bindingName, databaseId] of Object.entries(bindings.db)) {
			env[bindingName] = createDevDB(databaseId, apiUrl);
		}
	}

	if (bindings.state) {
		for (const [bindingName, stateName] of Object.entries(bindings.state)) {
			env[bindingName] = createDevState(stateName, apiUrl);
		}
	}

	if (bindings.cache) {
		for (const [bindingName, cacheName] of Object.entries(bindings.cache)) {
			env[bindingName] = createDevCache(cacheName, apiUrl);
		}
	}

	if (bindings.fs) {
		for (const [bindingName, fsName] of Object.entries(bindings.fs)) {
			env[bindingName] = initializeFileStorage(
				{ fetch: async (input, init) => await fetch(input, init) },
				`${apiUrl}/fs/${encodeURIComponent(unquote(fsName))}/`,
			);
		}
	}

	if (bindings.queue) {
		for (const [bindingName, queueName] of Object.entries(bindings.queue)) {
			env[bindingName] = createDevQueue(queueName, apiUrl);
		}
	}

	if (bindings.workflow) {
		for (const [bindingName, workflowName] of Object.entries(
			bindings.workflow,
		)) {
			env[bindingName] = createDevWorkflow(workflowName, apiUrl);
		}
	}

	// Add PLOY_AUTH binding if auth is configured
	if (bindings.auth) {
		env.PLOY_AUTH = createDevPloyAuth(apiUrl);
	}

	if (bindings.email?.binding) {
		env[bindings.email.binding] = createDevEmail(apiUrl);
	}

	// Store context globally for sync access
	const context: PloyContext = {
		env,
		cf: undefined,
		ctx: undefined,
	};

	(globalThis as Record<string, unknown>).__PLOY_DEV_CONTEXT__ = context;

	// Also set up the symbol for consistency with production
	Object.defineProperty(globalThis, PLOY_CONTEXT_SYMBOL, {
		get() {
			return context;
		},
		configurable: true,
	});

	const features: string[] = [];
	const bindingNames = Object.keys(env).filter(
		(k) => k !== "PLOY_AUTH" && k !== "vars",
	);
	if (bindingNames.length > 0) {
		features.push(`bindings: ${bindingNames.join(", ")}`);
	}
	if (Object.keys(envVars).length > 0) {
		features.push(`env: ${Object.keys(envVars).join(", ")}`);
	}
	if (bindings.auth) {
		features.push("auth");
	}
	if (features.length > 0) {
		// eslint-disable-next-line no-console
		console.log(
			`[Ploy] Development context initialized (${features.join(", ")})`,
		);
	}

	// Determine the handler URL
	const port = process.env.PORT ?? "3000";
	const handlerUrl =
		config?.queueHandlerUrl ?? `http://localhost:${port}/ploy-handler`;

	// Auto-import the handlers module and register its handlers
	const hasQueueBindings =
		bindings.queue && Object.keys(bindings.queue).length > 0;
	const hasWorkflowBindings =
		bindings.workflow && Object.keys(bindings.workflow).length > 0;
	// Cron triggers are dispatched by `ploy dev` to the /ploy-handler route,
	// which needs the handlers module registered here.
	const hasCronTriggers =
		bindings.cron && Object.keys(bindings.cron).length > 0;
	// So are test emails sent from the dashboard to `email.receive` addresses.
	const receivesEmail = bindings.email?.receives === true;

	if (
		hasQueueBindings ||
		hasWorkflowBindings ||
		hasCronTriggers ||
		receivesEmail
	) {
		// Deliveries are dispatched over HTTP, so the app needs the handler
		// route. Write it rather than making every project add the same
		// one-line file by hand.
		if (config?.createHandlerRoute !== false) {
			await createHandlerRoute();
		}

		const handlers = await findAndImportHandlers();
		if (handlers) {
			// Register handlers for use by the /_ploy/handler route
			registerHandlers(handlers);

			// Start queue processor if queue bindings exist
			if (hasQueueBindings && handlers.message) {
				startQueueProcessor(bindings.queue ?? {}, apiUrl, handlerUrl);

				// Set up cleanup on process exit
				const cleanup = () => {
					stopQueueProcessor();
				};

				process.on("exit", cleanup);
				process.on("SIGINT", () => {
					cleanup();
					process.exit(0);
				});
				process.on("SIGTERM", () => {
					cleanup();
					process.exit(0);
				});
			}

			// Set workflow handler URL for dispatch
			if (hasWorkflowBindings && handlers.workflows) {
				workflowHandlerUrlGlobal = handlerUrl;
				// eslint-disable-next-line no-console
				console.log(
					`[Ploy] Workflow executions will be dispatched to ${handlerUrl}`,
				);
			}
		} else {
			// eslint-disable-next-line no-console
			console.log(
				"[Ploy] Queue/workflow bindings configured but no ploy.ts handlers found.",
			);
		}
	}
}
