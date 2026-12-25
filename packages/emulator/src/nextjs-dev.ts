/**
 * Development mode support for Next.js integration.
 *
 * Provides initPloyForDev() which starts the emulator
 * and sets up DB clients that proxy to it for development with `next dev`.
 */

import { devRequestOrigin, serveDevAuth } from "@meetploy/nextjs/dev-auth";
import { createDevCache } from "@meetploy/nextjs/dev-cache";
import { installFetchRuntimeParity } from "@meetploy/nextjs/dev-fetch";
import { encodeDbParams, initializeFileStorage } from "@meetploy/shared";

import { createAiBinding } from "./ai-binding.js";
import { loadEnvVars } from "./config/env.js";
import {
	getFileStorageName,
	readPloyConfig,
	type FileStorageBindingValue,
	type PloyConfig,
} from "./config/ploy-config.js";
import { resolveDevAiBindings } from "./dev-ai.js";
import { startMockServer, type MockServer } from "./services/mock-server.js";
import { prepareLocalAuthDatabases } from "./utils/auth-database.js";
import { ensureDataDir } from "./utils/paths.js";
import { initializeDatabases, type DatabaseManager } from "./utils/sqlite.js";

import type {
	Database,
	D1DatabaseSession,
	D1ExecResult,
	DBPreparedStatement,
	DBResult,
	FileStorageBinding,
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
} from "@meetploy/types";

const PLOY_CONTEXT_SYMBOL = Symbol.for("__ploy-context__");

/**
 * Configuration for initPloyForDev.
 */
export interface PloyDevConfig {
	/**
	 * Path to ploy.yaml configuration.
	 * @default the file `ploy dev -c` names, else "./ploy.yaml"
	 */
	configPath?: string;
	/**
	 * Manual binding configuration.
	 * If provided, takes precedence over ploy.yaml.
	 */
	bindings?: {
		/** Map of binding name to database ID */
		db?: Record<string, string>;
		/** Map of binding name to cache resource name */
		cache?: Record<string, string>;
		/** Map of binding name to state store ID */
		state?: Record<string, string>;
	};
}

interface PloyEnv {
	[key: string]: unknown;
}

interface PloyContext {
	env: PloyEnv;
	cf?: undefined;
	ctx?: undefined;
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
function createDevFileStorage(
	value: FileStorageBindingValue,
	apiUrl: string,
): FileStorageBinding {
	return initializeFileStorage(
		{ fetch: async (input, init) => await fetch(input, init) },
		`${apiUrl}/fs/${encodeURIComponent(getFileStorageName(value))}/`,
	) as FileStorageBinding;
}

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
					const rows = result.results.map((row: Record<string, unknown>) =>
						keys.map((k) => row[k]),
					) as T[][];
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
	// Emails link to the address the current request came in on, like in
	// production, or to the emulator's own auth pages outside of a request.
	const publicOrigin = () => devRequestOrigin() ?? new URL(apiUrl).origin;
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
				publicOrigin(),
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
				publicOrigin(),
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
				publicOrigin(),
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

// Store mock server and db manager for cleanup
let mockServer: MockServer | null = null;
let dbManager: DatabaseManager | null = null;

/**
 * Mirrors the project's `.env` onto env.vars.
 *
 * Next has already loaded `.env` onto process.env by the time next.config runs,
 * so nothing is written there. What is missing is env.vars, which the
 * deployment always provides — without this a worker reading env.vars.FOO would
 * see it in production but not locally.
 *
 * Returns the variables so callers can report them.
 */
function applyEnvVars(
	projectDir: string,
	env: PloyEnv,
): Record<string, string> {
	const envVars = loadEnvVars(projectDir);
	env.vars = envVars;
	return envVars;
}

/**
 * Initialize Ploy context for local development with next dev.
 *
 * Call this in your next.config.ts to enable DB bindings during development.
 * This starts the emulator's mock server and creates DB clients that proxy to it.
 *
 * @example
 * ```typescript
 * // next.config.ts
 * import type { NextConfig } from "next";
 * import { initPloyForDev } from "@meetploy/cli";
 *
 * if (process.env.NODE_ENV === "development") {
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
	try {
		// Check if running under `pnpm ploy dev` which manages its own mock server
		const cliMockServerUrl = process.env.PLOY_MOCK_SERVER_URL;
		if (cliMockServerUrl) {
			// When running under `ploy dev`, the CLI already started the mock server.
			// We just need to set up the DB clients to point to it.
			const projectDir = process.cwd();

			let ployConfig: PloyConfig;
			try {
				ployConfig = readPloyConfig(projectDir, config?.configPath);
			} catch {
				if (
					config?.bindings?.db ||
					config?.bindings?.state ||
					config?.bindings?.cache
				) {
					ployConfig = {
						db: config.bindings.db,
						state: config.bindings.state,
						cache: config.bindings.cache,
					};
				} else {
					return;
				}
			}

			if (config?.bindings?.db) {
				ployConfig = { ...ployConfig, db: config.bindings.db };
			}
			if (config?.bindings?.state) {
				ployConfig = { ...ployConfig, state: config.bindings.state };
			}

			if (config?.bindings?.cache) {
				ployConfig = { ...ployConfig, cache: config.bindings.cache };
			}

			const hasDbBindings =
				ployConfig.db && Object.keys(ployConfig.db).length > 0;
			const hasStateBindings =
				ployConfig.state && Object.keys(ployConfig.state).length > 0;
			const hasCacheBindings =
				ployConfig.cache && Object.keys(ployConfig.cache).length > 0;
			const hasFsBindings =
				ployConfig.fs && Object.keys(ployConfig.fs).length > 0;
			const hasAuthConfig = !!ployConfig.auth;
			const devAiEnvVars = await resolveDevAiBindings(projectDir, ployConfig);
			const hasAiConfig = Object.keys(devAiEnvVars).length > 0;
			const hasEnvVars = Object.keys(loadEnvVars(projectDir)).length > 0;

			if (
				!hasDbBindings &&
				!hasStateBindings &&
				!hasCacheBindings &&
				!hasFsBindings &&
				!hasAuthConfig &&
				!hasAiConfig &&
				!hasEnvVars
			) {
				return;
			}

			// Build env object with mock bindings pointing to CLI's mock server
			const env: PloyEnv = {};
			const envVars = applyEnvVars(projectDir, env);
			if (hasDbBindings && ployConfig.db) {
				for (const [bindingName, databaseId] of Object.entries(ployConfig.db)) {
					env[bindingName] = createDevDB(String(databaseId), cliMockServerUrl);
				}
			}
			if (hasStateBindings && ployConfig.state) {
				for (const [bindingName, stateName] of Object.entries(
					ployConfig.state,
				)) {
					env[bindingName] = createDevState(stateName, cliMockServerUrl);
				}
			}

			if (hasCacheBindings && ployConfig.cache) {
				for (const [bindingName, cacheName] of Object.entries(
					ployConfig.cache,
				)) {
					env[bindingName] = createDevCache(cacheName, cliMockServerUrl);
				}
			}
			if (hasFsBindings && ployConfig.fs) {
				for (const [bindingName, value] of Object.entries(ployConfig.fs)) {
					env[bindingName] = createDevFileStorage(value, cliMockServerUrl);
				}
			}

			// Add PLOY_AUTH binding if auth is configured
			if (hasAuthConfig) {
				serveDevAuth(cliMockServerUrl);
				env.PLOY_AUTH = createDevPloyAuth(cliMockServerUrl);
			}
			if (hasAiConfig) {
				env.AI = createAiBinding(
					devAiEnvVars.PLOY_AI_URL,
					devAiEnvVars.PLOY_AI_TOKEN,
				);
				env.PLOY_AI_URL = devAiEnvVars.PLOY_AI_URL;
				env.PLOY_AI_TOKEN = devAiEnvVars.PLOY_AI_TOKEN;
				process.env.PLOY_AI_URL = devAiEnvVars.PLOY_AI_URL;
				process.env.PLOY_AI_TOKEN = devAiEnvVars.PLOY_AI_TOKEN;
			}

			// Store context globally
			const context: PloyContext = { env, cf: undefined, ctx: undefined };
			(globalThis as Record<string, unknown>).__PLOY_DEV_CONTEXT__ = context;
			Object.defineProperty(globalThis, PLOY_CONTEXT_SYMBOL, {
				get() {
					return context;
				},
				configurable: true,
			});

			const bindingNames = Object.keys(env).filter((key) => key !== "vars");
			const features: string[] = [];
			if (bindingNames.length > 0) {
				features.push(`bindings: ${bindingNames.join(", ")}`);
			}
			if (Object.keys(envVars).length > 0) {
				features.push(`env: ${Object.keys(envVars).join(", ")}`);
			}
			if (hasAuthConfig) {
				features.push("auth");
			}
			// eslint-disable-next-line no-console
			console.log(
				`[Ploy] Using CLI mock server at ${cliMockServerUrl} (${features.join(", ")})`,
			);
			return;
		}

		const projectDir = process.cwd();

		// Read ploy.yaml config or use manual bindings
		let ployConfig: PloyConfig;
		try {
			ployConfig = readPloyConfig(projectDir, config?.configPath);
		} catch {
			if (
				config?.bindings?.db ||
				config?.bindings?.state ||
				config?.bindings?.cache
			) {
				ployConfig = {
					db: config.bindings.db,
					state: config.bindings.state,
					cache: config.bindings.cache,
				};
			} else {
				// No config found, nothing to set up
				return;
			}
		}

		// Override with manual bindings if provided
		if (config?.bindings?.db) {
			ployConfig = { ...ployConfig, db: config.bindings.db };
		}
		if (config?.bindings?.state) {
			ployConfig = { ...ployConfig, state: config.bindings.state };
		}

		if (config?.bindings?.cache) {
			ployConfig = { ...ployConfig, cache: config.bindings.cache };
		}

		// Check if we have any bindings that need the mock server
		const hasDbBindings =
			ployConfig.db && Object.keys(ployConfig.db).length > 0;
		const hasStateBindings =
			ployConfig.state && Object.keys(ployConfig.state).length > 0;
		const hasCacheBindings =
			ployConfig.cache && Object.keys(ployConfig.cache).length > 0;
		const hasFsBindings =
			ployConfig.fs && Object.keys(ployConfig.fs).length > 0;
		const hasAuthConfig = !!ployConfig.auth;
		const devAiEnvVars = await resolveDevAiBindings(projectDir, ployConfig);
		const hasAiConfig = Object.keys(devAiEnvVars).length > 0;
		const hasEnvVars = Object.keys(loadEnvVars(projectDir)).length > 0;

		if (
			!hasDbBindings &&
			!hasStateBindings &&
			!hasCacheBindings &&
			!hasFsBindings &&
			!hasAuthConfig &&
			!hasAiConfig &&
			!hasEnvVars
		) {
			return;
		}

		// Ensure data directory exists for SQLite databases
		ensureDataDir(projectDir);

		// Initialize SQLite databases
		dbManager = initializeDatabases(projectDir);
		prepareLocalAuthDatabases(ployConfig, dbManager);

		// Start mock server
		mockServer = await startMockServer(dbManager, ployConfig, {});

		const apiUrl = `http://localhost:${String(mockServer.port)}`;

		// Build env object with mock bindings
		const env: PloyEnv = {};
		const envVars = applyEnvVars(projectDir, env);

		if (hasDbBindings && ployConfig.db) {
			for (const [bindingName, databaseId] of Object.entries(ployConfig.db)) {
				env[bindingName] = createDevDB(String(databaseId), apiUrl);
			}
		}
		if (hasStateBindings && ployConfig.state) {
			for (const [bindingName, stateName] of Object.entries(ployConfig.state)) {
				env[bindingName] = createDevState(stateName, apiUrl);
			}
		}

		if (hasCacheBindings && ployConfig.cache) {
			for (const [bindingName, cacheName] of Object.entries(ployConfig.cache)) {
				env[bindingName] = createDevCache(cacheName, apiUrl);
			}
		}

		if (hasFsBindings && ployConfig.fs) {
			for (const [bindingName, value] of Object.entries(ployConfig.fs)) {
				env[bindingName] = createDevFileStorage(value, apiUrl);
			}
		}

		// Add PLOY_AUTH binding if auth is configured
		if (hasAuthConfig) {
			serveDevAuth(apiUrl);
			env.PLOY_AUTH = createDevPloyAuth(apiUrl);
			// Also set auth URL for client-side auth provider in development
			process.env.NEXT_PUBLIC_PLOY_AUTH_URL = `${apiUrl}/auth`;
		}
		if (hasAiConfig) {
			env.AI = createAiBinding(
				devAiEnvVars.PLOY_AI_URL,
				devAiEnvVars.PLOY_AI_TOKEN,
			);
			env.PLOY_AI_URL = devAiEnvVars.PLOY_AI_URL;
			env.PLOY_AI_TOKEN = devAiEnvVars.PLOY_AI_TOKEN;
			process.env.PLOY_AI_URL = devAiEnvVars.PLOY_AI_URL;
			process.env.PLOY_AI_TOKEN = devAiEnvVars.PLOY_AI_TOKEN;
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

		const bindingNames = Object.keys(env).filter((key) => key !== "vars");
		const features: string[] = [];
		if (bindingNames.length > 0) {
			features.push(`bindings: ${bindingNames.join(", ")}`);
		}
		if (Object.keys(envVars).length > 0) {
			features.push(`env: ${Object.keys(envVars).join(", ")}`);
		}
		if (hasAuthConfig) {
			features.push("auth");
		}
		// eslint-disable-next-line no-console
		console.log(
			`[Ploy] Development context initialized with ${features.join(", ")}`,
		);
		// eslint-disable-next-line no-console
		console.log(`[Ploy] Mock server running at ${apiUrl}`);

		// Set up cleanup on process exit
		const cleanup = async () => {
			if (mockServer) {
				await mockServer.close();
				mockServer = null;
			}
			if (dbManager) {
				dbManager.close();
				dbManager = null;
			}
		};

		process.on("exit", () => {
			// Sync cleanup on exit
			if (dbManager) {
				dbManager.close();
			}
		});

		process.on("SIGINT", () => {
			void cleanup().then(() => {
				process.exit(0);
			});
		});

		process.on("SIGTERM", () => {
			void cleanup().then(() => {
				process.exit(0);
			});
		});
	} catch (error) {
		(globalThis as Record<string, unknown>).__PLOY_DEV_INITIALIZED__ = false;
		throw error;
	}
}
