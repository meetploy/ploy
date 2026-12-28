// Shared fixtures of the Next.js ISR cache specs. They run against the compose
// Redis on their own logical database, never the ISR database (1) or the
// platform's (0).

import { createServer, type Server, type Socket } from "node:net";

import { Hono } from "hono";
import { Redis } from "ioredis";
import { vi } from "vitest";

import {
	DEFAULT_NEXTJS_CACHE_LIMITS,
	GLOBAL_BYTES_KEY,
	type NextjsCacheLimits,
} from "./nextjs-cache-scripts.js";
import {
	createNextjsCacheRuntimeHandler,
	createNextjsCacheStore,
	createScopeVerifier,
	NEXTJS_CACHE_RUNTIME_ROUTE,
	type NextjsCacheRouteOptions,
	type NextjsCacheScope,
	type NextjsCacheStore,
} from "./nextjs-cache.js";

export const TEST_DB = Number(process.env.NEXTJS_CACHE_TEST_REDIS_DB ?? 15);
export const REDIS_HOST = process.env.REDIS_HOST || "localhost";
export const REDIS_PORT = Number(process.env.REDIS_PORT) || 6380;

export function createTestRedis(): Redis {
	return new Redis({
		host: REDIS_HOST,
		port: REDIS_PORT,
		password: process.env.REDIS_PASSWORD,
		db: TEST_DB,
		maxRetriesPerRequest: 1,
	});
}

export const ORG = "org-a";
export const PROJECT_A = "project-a";
export const PROJECT_B = "project-b";
export const DEPLOYMENT_A = "deployment-a";
export const DEPLOYMENT_B = "deployment-b";
export const scopeA: NextjsCacheScope = {
	organizationId: ORG,
	projectId: PROJECT_A,
	deploymentId: DEPLOYMENT_A,
};
export const scopeB: NextjsCacheScope = {
	organizationId: ORG,
	projectId: PROJECT_B,
	deploymentId: DEPLOYMENT_B,
};

export function testLimits(
	overrides: Partial<NextjsCacheLimits> = {},
): NextjsCacheLimits {
	return { ...DEFAULT_NEXTJS_CACHE_LIMITS, redisDb: TEST_DB, ...overrides };
}

export function runtimePath(scope: NextjsCacheScope, action: string): string {
	return `/runtime/${scope.organizationId}/${scope.projectId}/${scope.deploymentId}/nextjs-cache/${scope.projectId}/isr/${action}`;
}

export async function resetTestDb(redis: Redis): Promise<void> {
	await redis.flushdb();
	await redis.set(GLOBAL_BYTES_KEY, 0);
}

export function createApp(
	redis: Redis,
	options: {
		limits?: NextjsCacheLimits;
		store?: NextjsCacheStore;
		active?: (scope: NextjsCacheScope) => boolean | Promise<boolean>;
	} & Partial<
		Pick<
			NextjsCacheRouteOptions,
			"connect" | "breaker" | "memory" | "now" | "isDisabled"
		>
	> = {},
) {
	const limits = options.limits ?? testLimits();
	const store = options.store ?? createNextjsCacheStore(redis, limits);
	const check = vi.fn(async (scope: NextjsCacheScope) =>
		options.active ? await options.active(scope) : true,
	);
	const app = new Hono();
	app.post(
		NEXTJS_CACHE_RUNTIME_ROUTE,
		createNextjsCacheRuntimeHandler({
			store,
			limits,
			connect: options.connect,
			breaker: options.breaker,
			memory: options.memory,
			now: options.now,
			isDisabled: options.isDisabled,
			verifyScope: createScopeVerifier(check, limits.scopeMemoMs),
		}),
	);
	return { app, call: callerFor(app), check, limits, store };
}

export function callerFor(app: Hono) {
	return async (
		scope: NextjsCacheScope,
		action: string,
		body: unknown,
		path = runtimePath(scope, action),
	) => {
		const response = await app.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		return {
			status: response.status,
			json: (await response.json()) as Record<string, unknown>,
		};
	};
}

/** Splits complete RESP command arrays off the front of a buffer. */
function parseCommands(buffer: Buffer): { commands: string[][]; rest: Buffer } {
	const commands: string[][] = [];
	let offset = 0;
	outer: while (offset < buffer.length && buffer[offset] === 0x2a) {
		let end = buffer.indexOf("\r\n", offset);
		if (end < 0) {
			break;
		}
		const count = Number(buffer.toString("utf8", offset + 1, end));
		let cursor = end + 2;
		const args: string[] = [];
		for (let index = 0; index < count; index++) {
			end = buffer.indexOf("\r\n", cursor);
			if (end < 0) {
				break outer;
			}
			const length = Number(buffer.toString("utf8", cursor + 1, end));
			cursor = end + 2;
			if (cursor + length + 2 > buffer.length) {
				break outer;
			}
			args.push(buffer.toString("utf8", cursor, cursor + length));
			cursor += length + 2;
		}
		commands.push(args);
		offset = cursor;
	}
	return { commands, rest: buffer.subarray(offset) };
}

export interface FakeRedis {
	port: number;
	connections: () => number;
	close: () => Promise<void>;
}

/**
 * A TCP server speaking just enough RESP. `mode` decides what happens to
 * commands: `silent` accepts connections and never answers anything;
 * `handshake-then-silent` answers the connection handshake (SELECT, AUTH,
 * CLIENT, INFO) so the client becomes ready, then never answers a command;
 * `handshake-then-drop` closes the connection on the first other command and
 * stops listening, so every reconnect is refused.
 */
export async function startFakeRedis(
	mode: "silent" | "handshake-then-silent" | "handshake-then-drop",
): Promise<FakeRedis> {
	let connections = 0;
	const sockets = new Set<Socket>();
	const server: Server = createServer((socket) => {
		connections++;
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => undefined);
		let buffer: Buffer = Buffer.alloc(0);
		socket.on("data", (chunk) => {
			if (mode === "silent") {
				return;
			}
			const parsed = parseCommands(Buffer.concat([buffer, chunk]));
			buffer = parsed.rest;
			for (const [name = ""] of parsed.commands) {
				const command = name.toUpperCase();
				if (command === "INFO") {
					const info = "# Server\r\nredis_version:7.2.0\r\nloading:0\r\n";
					socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`);
				} else if (["SELECT", "AUTH", "CLIENT"].includes(command)) {
					socket.write("+OK\r\n");
				} else if (mode === "handshake-then-drop") {
					socket.destroy();
					server.close();
					return;
				}
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	return {
		port: typeof address === "object" && address ? address.port : 0,
		connections: () => connections,
		close: async () => {
			for (const socket of sockets) {
				socket.destroy();
			}
			if (server.listening) {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		},
	};
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
