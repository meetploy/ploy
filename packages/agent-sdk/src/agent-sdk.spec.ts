import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createAgent } from "@/create-agent.js";
import {
	clearActiveRunLock,
	ACTIVE_RUN_LEASE_MS,
	createActiveRunLock,
	hasValidActiveRunLock,
	isStaleActiveRunLock,
} from "@/run-lock.js";
import { createStateManager } from "@/state-manager.js";
import { buildOpenAITools, executeTool, listAllToolNames } from "@/tools.js";
import {
	createAgentWorkflow,
	createPartialEmitter,
	mergeToolCallDelta,
} from "@/workflow.js";
import {
	buildMemoryBlock,
	createDefaultWorkspace,
	deleteWorkspace,
	loadWorkspace,
	saveWorkspace,
	updateWorkspace,
} from "@/workspace.js";

import { createWorkflowRuntime } from "@meetploy/shared";

import type { InternalToolContext } from "@/tools.js";
import type {
	AgentConfig,
	AgentExport,
	AgentRunInput,
	ChatMessage,
	FeatureFlags,
	HookContext,
	Messenger,
	PloyEnv,
	ToolDefinition,
	ToolCall,
	Workspace,
} from "@/types.js";
import type {
	Ai,
	ExecutionContext,
	FileStorageBinding,
	FileStorageKey,
	FileStorageObject,
	StateBinding,
	StateUpdateDoc,
	WorkflowContext,
	WorkflowHandlerConfig,
} from "@meetploy/types";

afterEach(() => {
	vi.restoreAllMocks();
});

// ── Mock StateBinding ──

function createMockStateBinding(): {
	binding: StateBinding;
	store: Map<string, string>;
} {
	const store = new Map<string, string>();
	const getImpl = async (
		keyOrKeys: string | string[],
		type?: string | { type?: string },
	) => {
		const resolvedType =
			typeof type === "string" ? type : (type?.type ?? "text");
		const readValue = (key: string) => {
			const value = store.get(key) ?? null;
			if (value === null) {
				return null;
			}
			if (resolvedType === "json") {
				return JSON.parse(value) as unknown;
			}
			return value;
		};

		if (Array.isArray(keyOrKeys)) {
			return new Map(keyOrKeys.map((key) => [key, readValue(key)]));
		}

		return readValue(keyOrKeys);
	};

	const getWithMetadataImpl = async (
		key: string,
		type?: string | { type?: string },
	) => ({
		value: await getImpl(key, type),
		metadata: null,
	});

	const get = getImpl as unknown as StateBinding["get"];
	const getWithMetadata =
		getWithMetadataImpl as unknown as StateBinding["getWithMetadata"];

	return {
		store,
		binding: {
			get,
			getWithMetadata,
			put: (key, value) => {
				if (typeof value !== "string") {
					throw new Error("Mock state binding only supports string values");
				}
				store.set(key, value);
				return Promise.resolve();
			},
			set: (key: string, value: string) => {
				store.set(key, value);
				return Promise.resolve();
			},
			delete: (key: string) => {
				store.delete(key);
				return Promise.resolve();
			},
			list: (options) => {
				const keys = Array.from(store.keys())
					.filter((key) => !options?.prefix || key.startsWith(options.prefix))
					.slice(0, options?.limit)
					.map((name) => ({ name }));
				return Promise.resolve({
					keys,
					list_complete: true,
				});
			},
			update: (key: string, update) => {
				const raw = store.get(key);
				if (raw === undefined || raw === null) {
					return Promise.resolve();
				}
				// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
				const obj = JSON.parse(raw);
				if (update.$set) {
					for (const [field, val] of Object.entries(update.$set)) {
						setNestedValue(obj, field.split("."), val);
					}
				}
				if (update.$unset) {
					for (const field of Object.keys(update.$unset)) {
						removeNestedValue(obj, field.split("."));
					}
				}
				if (update.$inc) {
					for (const [field, amount] of Object.entries(update.$inc)) {
						const parts = field.split(".");
						const current = (getNestedValue(obj, parts) as number) ?? 0;
						setNestedValue(obj, parts, current + amount);
					}
				}
				if (update.$push) {
					for (const [field, val] of Object.entries(update.$push)) {
						const arr = getNestedValue(obj, field.split("."));
						if (Array.isArray(arr)) {
							arr.push(val);
						}
					}
				}
				if (update.$pop) {
					for (const [field, direction] of Object.entries(update.$pop)) {
						const arr = getNestedValue(obj, field.split("."));
						if (Array.isArray(arr) && arr.length > 0) {
							if (direction === -1) {
								arr.shift();
							} else {
								arr.pop();
							}
						}
					}
				}
				store.set(key, JSON.stringify(obj));
				return Promise.resolve();
			},
		},
	};
}

// Helpers for mock update implementation (dot-notation field access)

function getNestedValue(
	obj: Record<string, unknown>,
	parts: string[],
): unknown {
	let current: unknown = obj;
	for (const p of parts) {
		if (current === null || current === undefined) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[p];
	}
	return current;
}

function setNestedValue(
	obj: Record<string, unknown>,
	parts: string[],
	value: unknown,
): void {
	let current: unknown = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		current = (current as Record<string, unknown>)[parts[i]];
	}
	(current as Record<string, unknown>)[parts[parts.length - 1]] = value;
}

function removeNestedValue(
	obj: Record<string, unknown>,
	parts: string[],
): void {
	let current: unknown = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		current = (current as Record<string, unknown>)[parts[i]];
	}
	// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
	delete (current as Record<string, unknown>)[parts[parts.length - 1]];
}

function createMockMessenger(): Messenger & {
	messages: Array<{ chatId: string; text: string }>;
} {
	const messages: Array<{ chatId: string; text: string }> = [];
	return {
		messages,
		sendMessage(chatId: string, text: string) {
			messages.push({ chatId, text });
			return Promise.resolve();
		},
		sendDocument() {
			return Promise.resolve();
		},
		sendTypingIndicator() {
			return Promise.resolve();
		},
	};
}

function createMockFileStorage(): FileStorageBinding & {
	files: Map<string, { body: string; contentType: string }>;
} {
	const files = new Map<string, { body: string; contentType: string }>();
	const toObject = (
		key: string,
		entry: { body: string; contentType: string },
	): FileStorageObject => ({
		key,
		version: "1",
		size: entry.body.length,
		etag: "1",
		httpEtag: '"1"',
		uploaded: new Date(0),
		contentType: entry.contentType,
		httpMetadata: { contentType: entry.contentType },
		customMetadata: {},
		writeHttpMetadata: () => undefined,
	});
	return {
		files,
		async put(key, value, options) {
			const entry = {
				body: typeof value === "string" ? value : "",
				contentType: options?.contentType ?? "application/octet-stream",
			};
			files.set(key, entry);
			return toObject(key, entry);
		},
		async get(key: string) {
			const entry = files.get(key);
			if (!entry) {
				return null;
			}
			const response = () => new Response(entry.body);
			return {
				...toObject(key, entry),
				contentType: entry.contentType,
				body: response().body!,
				bodyUsed: false,
				arrayBuffer: () => response().arrayBuffer(),
				bytes: async () => new Uint8Array(await response().arrayBuffer()),
				text: async () => entry.body,
				json: async <T>() => JSON.parse(entry.body) as T,
				blob: () => response().blob(),
			};
		},
		async head(key) {
			const entry = files.get(key);
			return entry ? toObject(key, entry) : null;
		},
		async delete(keys) {
			for (const key of Array.isArray(keys) ? keys : [keys]) {
				files.delete(key);
			}
		},
		async list(options) {
			const objects: FileStorageObject[] = [];
			for (const [key, entry] of files.entries()) {
				if (!options?.prefix || key.startsWith(options.prefix)) {
					objects.push(toObject(key, entry));
				}
				if (options?.limit && objects.length >= options.limit) {
					break;
				}
			}
			const keys: FileStorageKey[] = objects.map((object) => ({
				key: object.key,
				size: object.size,
				contentType: object.contentType,
			}));
			return { objects, keys, truncated: false, delimitedPrefixes: [] };
		},
		async createSignedUrl(key) {
			return {
				url: `https://files.example/${key}`,
				method: "GET",
				expiresAt: new Date(0),
				headers: {},
			};
		},
	};
}

function createWorkflowStep() {
	return {
		run: async <T>(_name: string, fn: () => Promise<T>) => await fn(),
	};
}

function createMockAi(baseUrl: string, token: string): Ai {
	return {
		aiGatewayLogId: null,
		delegate: () =>
			Promise.reject(new Error("AI delegation is not implemented in tests")),
		revoke: () =>
			Promise.reject(new Error("AI revocation is not implemented in tests")),
		gateway: () => ({
			run: () =>
				Promise.reject(new Error("AI gateway is not implemented in tests")),
		}),
		run: (async (
			model: string,
			inputs: Record<string, unknown>,
			options?: {
				returnRawResponse?: boolean;
				websocket?: boolean;
			},
		) => {
			const response = await fetch(`${baseUrl}/chat/completions`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
				},
				body: JSON.stringify({
					...inputs,
					model,
				}),
			});

			if (options?.returnRawResponse || options?.websocket) {
				return response;
			}

			if (inputs.stream === true) {
				if (!response.ok) {
					throw new Error(
						`AI run failed with status ${String(response.status)}`,
					);
				}
				if (!response.body) {
					throw new Error("AI stream response body was empty");
				}
				return response.body;
			}

			if (!response.ok) {
				throw new Error(`AI run failed with status ${String(response.status)}`);
			}

			return await response.json();
		}) as Ai["run"],
	};
}

function createWorkflowEnv(binding: StateBinding): PloyEnv {
	return {
		AI: createMockAi("http://localhost", "test-token"),
		PLOY_AI_URL: "http://localhost",
		PLOY_AI_TOKEN: "test-token",
		PLOY_AGENT_STATE: binding,
		PLOY_AGENT_FILES: createMockFileStorage(),
		PLOY_AGENT_WORKFLOW: {
			trigger: () => Promise.resolve(),
		} as unknown as PloyEnv["PLOY_AGENT_WORKFLOW"],
		PLOY_AGENT_SCHEDULER: {
			set: () => Promise.resolve(),
			get: () => Promise.resolve(null),
			delete: () => Promise.resolve(),
		} as unknown as PloyEnv["PLOY_AGENT_SCHEDULER"],
		vars: {},
	};
}

function createSseResponse(events: unknown[]): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const event of events) {
				const data =
					event === "[DONE]"
						? "data: [DONE]\n\n"
						: `data: ${JSON.stringify(event)}\n\n`;
				controller.enqueue(encoder.encode(data));
			}
			controller.close();
		},
	});

	return new Response(body, {
		headers: {
			"content-type": "text/event-stream",
		},
	});
}

// ── StateManager ──

describe("StateManager", () => {
	test("get/set/delete string values", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		await state.set("key1", "value1");
		expect(await state.get("key1")).toBe("value1");

		await state.delete("key1");
		expect(await state.get("key1")).toBeNull();
	});

	test("getJSON/setJSON round-trips objects", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const obj = { name: "test", count: 42, nested: { a: true } };
		await state.setJSON("data", obj);

		const retrieved = await state.getJSON<typeof obj>("data");
		expect(retrieved).toEqual(obj);
	});

	test("getJSON returns null for missing key", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		expect(await state.getJSON("nonexistent")).toBeNull();
	});
});

// ── Workspace ──

describe("Workspace", () => {
	test("createDefaultWorkspace has correct defaults", () => {
		const ws = createDefaultWorkspace("u1", "c1", "telegram");
		expect(ws.userId).toBe("u1");
		expect(ws.chatId).toBe("c1");
		expect(ws.platform).toBe("telegram");
		expect(ws.messages).toEqual([]);
		expect(ws.memory).toEqual({});
		expect(ws.mcpServers).toEqual([]);
		expect(ws.debugMode).toBe(false);
		expect(ws.activeRunId).toBeNull();
		expect(ws.activeRunStartedAt).toBeNull();
		expect(ws.activeRunLeaseExpiresAt).toBeNull();
		expect(ws.queue).toEqual([]);
	});

	test("save and load workspace round-trips", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.messages.push({ role: "user", content: "hello" });
		ws.memory["name"] = { value: "Alice", secret: false, createdAt: 1000 };

		await saveWorkspace(state, ws);

		const loaded = await loadWorkspace(state, "u1");
		expect(loaded).toEqual(ws);
	});

	test("loadWorkspace returns null for unknown user", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		expect(await loadWorkspace(state, "unknown")).toBeNull();
	});

	test("deleteWorkspace removes the workspace", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		const fileStorage = createMockFileStorage();
		const env: PloyEnv = {
			AI: createMockAi("http://localhost", "test-token"),
			PLOY_AI_URL: "http://localhost",
			PLOY_AI_TOKEN: "test-token",
			PLOY_AGENT_STATE: binding,
			PLOY_AGENT_FILES: fileStorage,
			PLOY_AGENT_WORKFLOW: {
				trigger: () => Promise.resolve(),
			} as unknown as PloyEnv["PLOY_AGENT_WORKFLOW"],
			PLOY_AGENT_SCHEDULER: {
				set: () => Promise.resolve(),
				get: () => Promise.resolve(null),
				delete: () => Promise.resolve(),
			} as unknown as PloyEnv["PLOY_AGENT_SCHEDULER"],
			vars: {},
		};

		const ws = createDefaultWorkspace("u1", "c1", "http");
		await saveWorkspace(state, ws);
		expect(await loadWorkspace(state, "u1")).not.toBeNull();

		await deleteWorkspace("u1", env);
		expect(await loadWorkspace(state, "u1")).toBeNull();
	});

	test("buildMemoryBlock returns empty string with no memories", () => {
		const ws = createDefaultWorkspace("u1", "c1", "http");
		expect(buildMemoryBlock(ws)).toBe("");
	});

	test("updateWorkspace $set updates fields", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		await saveWorkspace(state, ws);

		await updateWorkspace(state, "u1", {
			$set: { activeRunId: "run_123", chatId: "new_chat", platform: "slack" },
		});

		const loaded = await loadWorkspace(state, "u1");
		expect(loaded?.activeRunId).toBe("run_123");
		expect(loaded?.chatId).toBe("new_chat");
		expect(loaded?.platform).toBe("slack");
	});

	test("updateWorkspace $push appends to array", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		await saveWorkspace(state, ws);

		await updateWorkspace(state, "u1", {
			$push: { queue: { text: "hello", timestamp: 1000 } },
		});

		const loaded = await loadWorkspace(state, "u1");
		expect(loaded?.queue).toHaveLength(1);
		expect(loaded?.queue[0].text).toBe("hello");
	});

	test("updateWorkspace $pop removes first element", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.queue.push({ text: "first", timestamp: 1000 });
		ws.queue.push({ text: "second", timestamp: 2000 });
		await saveWorkspace(state, ws);

		await updateWorkspace(state, "u1", { $pop: { queue: -1 } });

		const loaded = await loadWorkspace(state, "u1");
		expect(loaded?.queue).toHaveLength(1);
		expect(loaded?.queue[0].text).toBe("second");
	});

	test("updateWorkspace $pop removes last element", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.queue.push({ text: "first", timestamp: 1000 });
		ws.queue.push({ text: "second", timestamp: 2000 });
		await saveWorkspace(state, ws);

		await updateWorkspace(state, "u1", { $pop: { queue: 1 } });

		const loaded = await loadWorkspace(state, "u1");
		expect(loaded?.queue).toHaveLength(1);
		expect(loaded?.queue[0].text).toBe("first");
	});

	test("updateWorkspace $inc increments numeric field", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		await saveWorkspace(state, ws);

		// First $inc on a missing field should default to 0
		await state.setJSON("test:counter", { count: 10, name: "test" });
		await state.update("test:counter", { $inc: { count: 5 } });

		const loaded = await state.getJSON<{ count: number; name: string }>(
			"test:counter",
		);
		expect(loaded?.count).toBe(15);
		expect(loaded?.name).toBe("test");
	});

	test("updateWorkspace $unset removes fields", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		await state.setJSON("test:obj", { a: 1, b: 2, c: 3 });
		await state.update("test:obj", { $unset: { b: "" } });

		const loaded = await state.getJSON<Record<string, number>>("test:obj");
		expect(loaded).toEqual({ a: 1, c: 3 });
	});

	test("updateWorkspace combines multiple operators", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		await saveWorkspace(state, ws);

		await updateWorkspace(state, "u1", {
			$set: { activeRunId: "run_789" },
			$push: { queue: { text: "queued", timestamp: 3000 } },
		});

		const loaded = await loadWorkspace(state, "u1");
		expect(loaded?.activeRunId).toBe("run_789");
		expect(loaded?.queue).toHaveLength(1);
		expect(loaded?.queue[0].text).toBe("queued");
	});

	test("buildMemoryBlock formats memories correctly", () => {
		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.memory["name"] = { value: "Alice", secret: false, createdAt: 1000 };
		ws.memory["apiKey"] = { value: "sk-123", secret: true, createdAt: 2000 };

		const block = buildMemoryBlock(ws);
		expect(block).toContain("name: Alice");
		expect(block).toContain("apiKey: [SECRET]");
		expect(block).not.toContain("sk-123");
	});
});

describe("Run lock", () => {
	test("createActiveRunLock sets startedAt and expiry", () => {
		const lock = createActiveRunLock("run_1", 1000);
		expect(lock.activeRunId).toBe("run_1");
		expect(lock.activeRunStartedAt).toBe(1000);
		expect(lock.activeRunLeaseExpiresAt).toBe(1000 + ACTIVE_RUN_LEASE_MS);
	});

	test("hasValidActiveRunLock returns false without lease", () => {
		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.activeRunId = "run_1";
		expect(hasValidActiveRunLock(ws, 1000)).toBe(false);
		expect(isStaleActiveRunLock(ws, 1000)).toBe(true);
	});

	test("hasValidActiveRunLock returns true before expiry", () => {
		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.activeRunId = "run_1";
		ws.activeRunLeaseExpiresAt = 2000;
		expect(hasValidActiveRunLock(ws, 1500)).toBe(true);
		expect(isStaleActiveRunLock(ws, 1500)).toBe(false);
	});

	test("clearActiveRunLock resets lock fields", () => {
		const cleared = clearActiveRunLock();
		expect(cleared.activeRunId).toBeNull();
		expect(cleared.activeRunStartedAt).toBeNull();
		expect(cleared.activeRunLeaseExpiresAt).toBeNull();
	});
});

describe("createAgentWorkflow", () => {
	test("clears the active run lock when the workflow throws", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		const initialWorkspace = createDefaultWorkspace("u1", "c1", "http");
		Object.assign(initialWorkspace, createActiveRunLock("run_1", 1000));
		await saveWorkspace(state, initialWorkspace);

		const workflow = createAgentWorkflow({
			systemPrompt: "test",
			handle: () => new Response("ok"),
			hooks: {
				onRunError: async () => {
					await Promise.resolve();
				},
			},
		});

		await expect(
			workflow({
				env: {
					AI: createMockAi("http://localhost:3000", "token"),
					PLOY_AGENT_FILES: createMockFileStorage(),
					PLOY_AGENT_SCHEDULER: {} as PloyEnv["PLOY_AGENT_SCHEDULER"],
					PLOY_AGENT_STATE: binding,
					PLOY_AGENT_WORKFLOW: {} as PloyEnv["PLOY_AGENT_WORKFLOW"],
					PLOY_AI_TOKEN: "token",
					PLOY_AI_URL: "http://localhost:3000",
					vars: {},
				},
				input: {
					userId: "u1",
					chatId: "c1",
					platform: "http",
					text: "hello",
				},
				step: {
					run: async () => {
						throw new Error("workflow failed");
					},
				},
			} as unknown as WorkflowContext<
				PloyEnv,
				{ userId: string; chatId: string; platform: string; text: string }
			>),
		).rejects.toThrow("workflow failed");

		const workspace = await loadWorkspace(state, "u1");
		expect(workspace?.activeRunId).toBeNull();
		expect(workspace?.activeRunStartedAt).toBeNull();
		expect(workspace?.activeRunLeaseExpiresAt).toBeNull();
	});

	test("keeps the non-streaming path unchanged", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		const partials: string[] = [];
		const workflow = createAgentWorkflow({
			systemPrompt: "test",
			handle: () => new Response("ok"),
			hooks: {
				onRunPartial: async (_ctx, partial) => {
					partials.push(partial.text);
				},
			},
		});

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [
						{
							message: { role: "assistant", content: "final response" },
							finish_reason: "stop",
						},
					],
				}),
				{
					headers: {
						"content-type": "application/json",
					},
				},
			),
		);

		await workflow({
			env: createWorkflowEnv(binding),
			input: {
				userId: "u1",
				chatId: "c1",
				platform: "http",
				text: "hello",
			},
			step: createWorkflowStep(),
		} as unknown as WorkflowContext<PloyEnv, AgentRunInput>);

		const workspace = await loadWorkspace(state, "u1");
		expect(workspace?.messages).toEqual([
			{ role: "user", content: "hello" },
			{ role: "assistant", content: "final response", tool_calls: undefined },
		]);
		expect(await state.get("agent:response:u1:c1")).toBe("final response");
		expect(partials).toEqual([]);
	});

	test("trims to the last 50 messages when context compression is disabled", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		const ws = createDefaultWorkspace("u1", "c1", "http");
		for (let i = 0; i < 50; i++) {
			ws.messages.push({ role: "user", content: `old-${String(i)}` });
		}
		await saveWorkspace(state, ws);

		const workflow = createAgentWorkflow({
			systemPrompt: "test",
			handle: () => new Response("ok"),
		});

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [
						{
							message: { role: "assistant", content: "final response" },
							finish_reason: "stop",
						},
					],
				}),
				{
					headers: {
						"content-type": "application/json",
					},
				},
			),
		);

		await workflow({
			env: createWorkflowEnv(binding),
			input: {
				userId: "u1",
				chatId: "c1",
				platform: "http",
				text: "hello",
			},
			step: createWorkflowStep(),
		} as unknown as WorkflowContext<PloyEnv, AgentRunInput>);

		const workspace = await loadWorkspace(state, "u1");
		expect(workspace?.messages).toHaveLength(51);
		expect(workspace?.messages[0]).toEqual({ role: "user", content: "old-1" });
		expect(workspace?.messages.at(-1)).toEqual({
			role: "assistant",
			content: "final response",
			tool_calls: undefined,
		});
	});

	test("summarizes older history and stores a running conversation summary", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.messages.push({ role: "user", content: "My name is Alice." });
		ws.messages.push({
			role: "assistant",
			content: "Noted. You are planning a Japan trip.",
		});
		ws.messages.push({ role: "user", content: "I prefer hiking." });
		ws.messages.push({
			role: "assistant",
			content: "I will optimize for hiking recommendations.",
		});
		await saveWorkspace(state, ws);

		const workflow = createAgentWorkflow({
			systemPrompt: "test",
			handle: () => new Response("ok"),
			contextCompression: {
				enabled: true,
				maxTokens: 20,
				preserveRecentMessages: 2,
				summaryModel: "summary-model",
			},
		});

		const fetchSpy = vi.spyOn(globalThis, "fetch");
		fetchSpy
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						choices: [
							{
								message: {
									role: "assistant",
									content: "Alice is planning a Japan trip and prefers hiking.",
								},
								finish_reason: "stop",
							},
						],
					}),
					{
						headers: {
							"content-type": "application/json",
						},
					},
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						choices: [
							{
								message: {
									role: "assistant",
									content: "Use the Japanese Alps.",
								},
								finish_reason: "stop",
							},
						],
					}),
					{
						headers: {
							"content-type": "application/json",
						},
					},
				),
			);

		await workflow({
			env: createWorkflowEnv(binding),
			input: {
				userId: "u1",
				chatId: "c1",
				platform: "http",
				text: "Where should I hike?",
			},
			step: createWorkflowStep(),
		} as unknown as WorkflowContext<PloyEnv, AgentRunInput>);

		const requestBodies = fetchSpy.mock.calls.map((call) =>
			JSON.parse(String(call[1]?.body ?? "{}")),
		);
		expect(requestBodies[0]?.model).toBe("summary-model");
		expect(requestBodies[0]?.tools).toBeUndefined();

		const workspace = await loadWorkspace(state, "u1");
		expect(workspace?.conversationSummary).toBe(
			"Alice is planning a Japan trip and prefers hiking.",
		);
		expect(workspace?.messages).toEqual([
			{
				role: "assistant",
				content: "I will optimize for hiking recommendations.",
			},
			{ role: "user", content: "Where should I hike?" },
			{
				role: "assistant",
				content: "Use the Japanese Alps.",
				tool_calls: undefined,
			},
		]);
	});

	test("injects the stored conversation summary into the next model prompt", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.messages.push({ role: "user", content: "Old preference" });
		ws.messages.push({ role: "assistant", content: "Old answer" });
		await saveWorkspace(state, ws);

		const workflow = createAgentWorkflow({
			systemPrompt: "Base prompt.",
			handle: () => new Response("ok"),
			contextCompression: {
				enabled: true,
				maxTokens: 5,
				preserveRecentMessages: 1,
			},
		});

		const fetchSpy = vi.spyOn(globalThis, "fetch");
		fetchSpy
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						choices: [
							{
								message: {
									role: "assistant",
									content: "Summary text for older history.",
								},
								finish_reason: "stop",
							},
						],
					}),
					{
						headers: {
							"content-type": "application/json",
						},
					},
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						choices: [
							{
								message: { role: "assistant", content: "Final answer" },
								finish_reason: "stop",
							},
						],
					}),
					{
						headers: {
							"content-type": "application/json",
						},
					},
				),
			);

		await workflow({
			env: createWorkflowEnv(binding),
			input: {
				userId: "u1",
				chatId: "c1",
				platform: "http",
				text: "new question",
			},
			step: createWorkflowStep(),
		} as unknown as WorkflowContext<PloyEnv, AgentRunInput>);

		const finalRequestBody = JSON.parse(
			String(fetchSpy.mock.calls[1]?.[1]?.body ?? "{}"),
		) as { messages?: Array<{ role: string; content: string }> };
		expect(finalRequestBody.messages?.[0]?.role).toBe("system");
		expect(finalRequestBody.messages?.[0]?.content).toContain("Base prompt.");
		expect(finalRequestBody.messages?.[0]?.content).toContain(
			"Conversation summary:\nSummary text for older history.",
		);
	});

	test("streaming emits throttled partials and final completion", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		const partials: Array<{
			text: string;
			delta: string;
			isFinal: boolean;
		}> = [];
		const completions: string[] = [];
		const workflow = createAgentWorkflow({
			systemPrompt: "test",
			handle: () => new Response("ok"),
			streaming: {
				enabled: true,
				throttleMs: 0,
				minCharsDelta: 1,
			},
			hooks: {
				onRunPartial: async (_ctx, partial) => {
					partials.push({
						text: partial.text,
						delta: partial.delta,
						isFinal: partial.isFinal,
					});
				},
				onRunComplete: async (_ctx, response) => {
					completions.push(response);
				},
			},
		});

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			createSseResponse([
				{
					choices: [{ delta: { content: "Hello" }, finish_reason: null }],
				},
				{
					choices: [{ delta: { content: " world" }, finish_reason: null }],
				},
				{
					choices: [{ delta: {}, finish_reason: "stop" }],
				},
				"[DONE]",
			]),
		);

		await workflow({
			env: createWorkflowEnv(binding),
			input: {
				userId: "u1",
				chatId: "c1",
				platform: "http",
				text: "hello",
			},
			step: createWorkflowStep(),
		} as unknown as WorkflowContext<PloyEnv, AgentRunInput>);

		expect(partials.length).toBeGreaterThanOrEqual(2);
		expect(partials[0]).toMatchObject({
			text: "Hello",
			delta: "Hello",
			isFinal: false,
		});
		expect(partials.at(-1)).toMatchObject({
			text: "Hello world",
			delta: " world",
			isFinal: false,
		});
		expect(completions).toEqual(["Hello world"]);
		expect(await state.get("agent:response:u1:c1")).toBe("Hello world");

		const workspace = await loadWorkspace(state, "u1");
		const assistantMessages =
			workspace?.messages.filter((message) => message.role === "assistant") ??
			[];
		expect(assistantMessages).toHaveLength(1);
		expect(assistantMessages[0]?.content).toBe("Hello world");
	});

	test("streamed tool calls are reconstructed and executed correctly", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		const partialKeys = new Set<string>();
		const workflow = createAgentWorkflow({
			systemPrompt: "test",
			handle: () => new Response("ok"),
			streaming: {
				enabled: true,
				throttleMs: 0,
				minCharsDelta: 1,
			},
			hooks: {
				onRunPartial: async (_ctx, partial) => {
					partialKeys.add(partial.key);
				},
			},
			tools: [
				{
					name: "echo",
					description: "Echo text",
					parameters: {
						type: "object",
						properties: {
							text: { type: "string" },
						},
						required: ["text"],
					},
					execute: async (args: { text?: string }) =>
						`Echo: ${args.text ?? ""}`,
				},
			],
		});

		const fetchSpy = vi.spyOn(globalThis, "fetch");
		fetchSpy
			.mockResolvedValueOnce(
				createSseResponse([
					{
						choices: [
							{
								delta: {
									content: "Prep",
									tool_calls: [
										{
											index: 0,
											id: "call_123",
											type: "function",
											function: {
												name: "ec",
												arguments: '{"text":"he',
											},
										},
									],
								},
								finish_reason: null,
							},
						],
					},
					{
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											function: {
												name: "ho",
												arguments: 'llo"}',
											},
										},
									],
								},
								finish_reason: "tool_calls",
							},
						],
					},
					"[DONE]",
				]),
			)
			.mockResolvedValueOnce(
				createSseResponse([
					{
						choices: [{ delta: { content: "done" }, finish_reason: null }],
					},
					{
						choices: [{ delta: {}, finish_reason: "stop" }],
					},
					"[DONE]",
				]),
			);

		await workflow({
			env: createWorkflowEnv(binding),
			input: {
				userId: "u1",
				chatId: "c1",
				platform: "http",
				text: "hello",
			},
			step: createWorkflowStep(),
		} as unknown as WorkflowContext<PloyEnv, AgentRunInput>);

		const workspace = await loadWorkspace(state, "u1");
		expect(workspace?.messages[1]).toMatchObject({
			role: "assistant",
			content: "Prep",
			tool_calls: [
				{
					id: "call_123",
					type: "function",
					function: {
						name: "echo",
						arguments: '{"text":"hello"}',
					},
				},
			],
		});
		expect(workspace?.messages[2]).toMatchObject({
			role: "tool",
			content: "Echo: hello",
			tool_call_id: "call_123",
		});
		expect(workspace?.messages[3]).toMatchObject({
			role: "assistant",
			content: "done",
		});
		expect(partialKeys.size).toBe(2);
		expect(
			Array.from(partialKeys).every(
				(key) => key.endsWith("_step_1") || key.endsWith("_step_2"),
			),
		).toBe(true);
	});

	test("streaming falls back to non-streaming when the backend rejects stream mode", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		const workflow = createAgentWorkflow({
			systemPrompt: "test",
			handle: () => new Response("ok"),
			streaming: {
				enabled: true,
			},
		});

		const fetchSpy = vi.spyOn(globalThis, "fetch");
		fetchSpy
			.mockResolvedValueOnce(
				new Response("stream unsupported", { status: 415 }),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						choices: [
							{
								message: { role: "assistant", content: "fallback ok" },
								finish_reason: "stop",
							},
						],
					}),
					{
						headers: {
							"content-type": "application/json",
						},
					},
				),
			);

		await workflow({
			env: createWorkflowEnv(binding),
			input: {
				userId: "u1",
				chatId: "c1",
				platform: "http",
				text: "hello",
			},
			step: createWorkflowStep(),
		} as unknown as WorkflowContext<PloyEnv, AgentRunInput>);

		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(await state.get("agent:response:u1:c1")).toBe("fallback ok");
	});

	test("streaming does not retry non-support errors", async () => {
		const { binding } = createMockStateBinding();
		const workflow = createAgentWorkflow({
			systemPrompt: "test",
			handle: () => new Response("ok"),
			streaming: {
				enabled: true,
			},
		});

		const fetchSpy = vi.spyOn(globalThis, "fetch");
		fetchSpy.mockResolvedValueOnce(
			new Response("unauthorized", { status: 401 }),
		);

		await expect(
			workflow({
				env: createWorkflowEnv(binding),
				input: {
					userId: "u1",
					chatId: "c1",
					platform: "http",
					text: "hello",
				},
				step: createWorkflowStep(),
			} as unknown as WorkflowContext<PloyEnv, AgentRunInput>),
		).rejects.toThrow("AI call failed: 401 unauthorized");

		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	test("onRunPartial hook failures do not fail the run", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);
		const workflow = createAgentWorkflow({
			systemPrompt: "test",
			handle: () => new Response("ok"),
			streaming: {
				enabled: true,
				throttleMs: 0,
				minCharsDelta: 1,
			},
			hooks: {
				onRunPartial: async () => {
					throw new Error("hook failed");
				},
			},
		});

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			createSseResponse([
				{
					choices: [{ delta: { content: "works" }, finish_reason: null }],
				},
				{
					choices: [{ delta: {}, finish_reason: "stop" }],
				},
				"[DONE]",
			]),
		);

		await expect(
			workflow({
				env: createWorkflowEnv(binding),
				input: {
					userId: "u1",
					chatId: "c1",
					platform: "http",
					text: "hello",
				},
				step: createWorkflowStep(),
			} as unknown as WorkflowContext<PloyEnv, AgentRunInput>),
		).resolves.toBeUndefined();

		expect(await state.get("agent:response:u1:c1")).toBe("works");
	});
});

describe("streaming helpers", () => {
	test("mergeToolCallDelta reconstructs streamed tool calls", () => {
		const toolCalls: ToolCall[] = [];

		mergeToolCallDelta(toolCalls, {
			index: 0,
			id: "call_1",
			type: "function",
			function: {
				name: "mem",
				arguments: '{"key":"na',
			},
		});
		mergeToolCallDelta(toolCalls, {
			index: 0,
			function: {
				name: "ory_set",
				arguments: 'me"}',
			},
		});

		expect(toolCalls).toEqual([
			{
				id: "call_1",
				type: "function",
				function: {
					name: "memory_set",
					arguments: '{"key":"name"}',
				},
			},
		]);
	});

	test("partial transport failure disables transport but still calls onRunPartial", async () => {
		const hookCalls: string[] = [];
		const { binding } = createMockStateBinding();
		const env = createWorkflowEnv(binding);
		const state = createStateManager(binding);
		const messenger: Messenger = {
			sendMessage: async () => {
				await Promise.resolve();
			},
			sendDocument: async () => {
				await Promise.resolve();
			},
			sendTypingIndicator: async () => {
				await Promise.resolve();
			},
			sendPartialMessage: async () => {
				throw new Error("transport down");
			},
		};

		const emitter = createPartialEmitter({
			config: {
				enabled: true,
				throttleMs: 0,
				minCharsDelta: 1,
				maxPartialLength: 4096,
			},
			messenger,
			hooks: {
				onRunPartial: async (_ctx, partial) => {
					hookCalls.push(partial.text);
				},
			},
			buildHookContext: () => ({
				userId: "u1",
				chatId: "c1",
				env,
				state,
				execute: async () => "",
			}),
			chatId: "c1",
			step: 1,
			key: "run_1",
		});

		await emitter.push("Hello", "Hello");
		await emitter.push("Hello world", " world", true);

		expect(hookCalls).toEqual(["Hello", "Hello world"]);
	});

	test("forced partials derive the remaining delta when throttling skipped earlier chunks", async () => {
		const hookCalls: Array<{ text: string; delta: string; isFinal: boolean }> =
			[];
		vi.spyOn(Date, "now").mockReturnValue(0);
		const { binding } = createMockStateBinding();
		const env = createWorkflowEnv(binding);
		const state = createStateManager(binding);
		const emitter = createPartialEmitter({
			config: {
				enabled: true,
				throttleMs: 10_000,
				minCharsDelta: 100,
				maxPartialLength: 4096,
			},
			messenger: createMockMessenger(),
			hooks: {
				onRunPartial: async (_ctx, partial) => {
					hookCalls.push({
						text: partial.text,
						delta: partial.delta,
						isFinal: partial.isFinal,
					});
				},
			},
			buildHookContext: () => ({
				userId: "u1",
				chatId: "c1",
				env,
				state,
				execute: async () => "",
			}),
			chatId: "c1",
			step: 1,
			key: "run_1",
		});

		await emitter.push("Hello", "Hello");
		await emitter.push("Hello world", "", true);

		expect(hookCalls).toEqual([
			{
				text: "Hello world",
				delta: "Hello world",
				isFinal: true,
			},
		]);
	});
});

// ── Tools ──

describe("buildOpenAITools", () => {
	const baseConfig: AgentConfig = {
		systemPrompt: "test",
		handle: () => new Response("ok"),
	};

	test("includes all built-in tools with defaults", () => {
		const tools = buildOpenAITools(baseConfig, {}, []);
		const names = tools.map((t) => t.function.name);
		expect(names).toContain("memory_set");
		expect(names).toContain("memory_get");
		expect(names).toContain("memory_delete");
		expect(names).toContain("memory_list");
		expect(names).toContain("artifact_create");
		expect(names).toContain("schedule_task");
	});

	test("excludes memory tools when memory is disabled", () => {
		const features: FeatureFlags = { memory: false };
		const tools = buildOpenAITools(baseConfig, features, []);
		const names = tools.map((t) => t.function.name);
		expect(names).not.toContain("memory_set");
		expect(names).not.toContain("memory_get");
	});

	test("excludes artifact tools when artifacts is disabled", () => {
		const features: FeatureFlags = { artifacts: false };
		const tools = buildOpenAITools(baseConfig, features, []);
		const names = tools.map((t) => t.function.name);
		expect(names).not.toContain("artifact_create");
	});

	test("excludes scheduling tools when scheduling is disabled", () => {
		const features: FeatureFlags = { scheduling: false };
		const tools = buildOpenAITools(baseConfig, features, []);
		const names = tools.map((t) => t.function.name);
		expect(names).not.toContain("schedule_task");
	});

	test("includes custom tools", () => {
		const config: AgentConfig = {
			...baseConfig,
			tools: [
				{
					name: "my_tool",
					description: "A custom tool",
					parameters: { type: "object", properties: {} },
					execute: () => Promise.resolve("result"),
				},
			],
		};
		const tools = buildOpenAITools(config, {}, []);
		const names = tools.map((t) => t.function.name);
		expect(names).toContain("my_tool");
	});

	test("includes mcp_call_tool only when MCP servers exist", () => {
		const toolsWithout = buildOpenAITools(baseConfig, {}, []);
		expect(toolsWithout.map((t) => t.function.name)).not.toContain(
			"mcp_call_tool",
		);

		const toolsWith = buildOpenAITools(baseConfig, {}, [
			{ name: "test-server", url: "http://localhost", tools: [] },
		]);
		expect(toolsWith.map((t) => t.function.name)).toContain("mcp_call_tool");
	});
});

describe("executeTool", () => {
	function createMockEnv(): PloyEnv {
		const { binding } = createMockStateBinding();
		return {
			AI: createMockAi("http://localhost", "test-token"),
			PLOY_AI_URL: "http://localhost",
			PLOY_AI_TOKEN: "test-token",
			PLOY_AGENT_STATE: binding,
			PLOY_AGENT_FILES: {
				put: () => Promise.resolve(),
				get: () => Promise.resolve(null),
				delete: () => Promise.resolve(),
			} as unknown as PloyEnv["PLOY_AGENT_FILES"],
			PLOY_AGENT_WORKFLOW: {
				trigger: () => Promise.resolve(),
			} as unknown as PloyEnv["PLOY_AGENT_WORKFLOW"],
			PLOY_AGENT_SCHEDULER: {
				set: () => Promise.resolve(),
			} as unknown as PloyEnv["PLOY_AGENT_SCHEDULER"],
			vars: {},
		};
	}

	function createToolContext(workspace?: Workspace): InternalToolContext {
		const mockEnv = createMockEnv();
		const state = createStateManager(mockEnv.PLOY_AGENT_STATE);
		const ws = workspace ?? createDefaultWorkspace("u1", "c1", "http");

		return {
			workspace: ws,
			state,
			messenger: createMockMessenger(),
			env: mockEnv,
			customTools: [],
		};
	}

	test("memory_set stores a memory", async () => {
		const ctx = createToolContext();
		const result = await executeTool(
			"memory_set",
			{ key: "name", value: "Alice" },
			ctx,
		);
		expect(result.output).toContain("Stored memory: name");
		expect(result.workspace.memory["name"].value).toBe("Alice");
		expect(result.workspace.memory["name"].secret).toBe(false);
	});

	test("memory_set with secret flag", async () => {
		const ctx = createToolContext();
		const result = await executeTool(
			"memory_set",
			{ key: "apiKey", value: "sk-123", secret: true },
			ctx,
		);
		expect(result.workspace.memory["apiKey"].secret).toBe(true);
	});

	test("memory_get retrieves a memory", async () => {
		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.memory["name"] = { value: "Alice", secret: false, createdAt: 1000 };
		const ctx = createToolContext(ws);

		const result = await executeTool("memory_get", { key: "name" }, ctx);
		expect(result.output).toBe("Alice");
	});

	test("memory_get returns not found for missing key", async () => {
		const ctx = createToolContext();
		const result = await executeTool("memory_get", { key: "missing" }, ctx);
		expect(result.output).toContain("No memory found");
	});

	test("memory_delete removes a memory", async () => {
		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.memory["name"] = { value: "Alice", secret: false, createdAt: 1000 };
		const ctx = createToolContext(ws);

		const result = await executeTool("memory_delete", { key: "name" }, ctx);
		expect(result.output).toContain("Deleted memory: name");
		expect(result.workspace.memory["name"]).toBeUndefined();
	});

	test("memory_list shows all keys", async () => {
		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.memory["name"] = { value: "Alice", secret: false, createdAt: 1000 };
		ws.memory["lang"] = { value: "en", secret: false, createdAt: 2000 };
		const ctx = createToolContext(ws);

		const result = await executeTool("memory_list", {}, ctx);
		expect(result.output).toContain("name");
		expect(result.output).toContain("lang");
	});

	test("memory_list shows empty message when no memories", async () => {
		const ctx = createToolContext();
		const result = await executeTool("memory_list", {}, ctx);
		expect(result.output).toContain("No memories stored");
	});

	test("schedule_task creates a task", async () => {
		const ctx = createToolContext();
		const result = await executeTool(
			"schedule_task",
			{ description: "Send reminder", delayMs: 60000 },
			ctx,
		);
		expect(result.output).toContain("Scheduled task");
		expect(result.output).toContain("Send reminder");
	});

	test("schedule_task returns validation error when delay overflows date range", async () => {
		const ctx = createToolContext();
		const result = await executeTool(
			"schedule_task",
			{ description: "Send reminder", delayMs: 9e15 },
			ctx,
		);
		expect(result.output).toContain("Computed scheduled time is out of range");
	});

	test("update_scheduled_task returns validation error when new delay overflows date range", async () => {
		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.scheduledTasks = {
			task_1: {
				id: "task_1",
				description: "Send reminder",
				scheduledTime: Date.now() + 60_000,
				recurring: false,
			},
		};
		const ctx = createToolContext(ws);
		const result = await executeTool(
			"update_scheduled_task",
			{ id: "task_1", delayMs: 9e15 },
			ctx,
		);
		expect(result.output).toContain("Computed scheduled time is out of range");
	});

	test("custom tool execution", async () => {
		const customTool: ToolDefinition<{ text: string }> = {
			name: "echo",
			description: "Echo",
			parameters: { type: "object", properties: {} },
			execute: (args) => Promise.resolve(`Echo: ${args.text}`),
		};
		const ctx = createToolContext();
		ctx.customTools = [customTool];

		const result = await executeTool("echo", { text: "hello" }, ctx);
		expect(result.output).toBe("Echo: hello");
	});

	test("unknown tool returns error", async () => {
		const ctx = createToolContext();
		const result = await executeTool("nonexistent", {}, ctx);
		expect(result.output).toContain("Unknown tool: nonexistent");
	});
});

describe("listAllToolNames", () => {
	const baseConfig: AgentConfig = {
		systemPrompt: "test",
		handle: () => new Response("ok"),
	};

	test("lists all built-in and custom tool names", () => {
		const config: AgentConfig = {
			...baseConfig,
			tools: [
				{
					name: "custom1",
					description: "test",
					parameters: {},
					execute: () => Promise.resolve("ok"),
				},
			],
		};
		const names = listAllToolNames(config, {}, []);
		expect(names).toContain("memory_set");
		expect(names).toContain("artifact_create");
		expect(names).toContain("schedule_task");
		expect(names).toContain("custom1");
	});

	test("includes MCP server tool names", () => {
		const names = listAllToolNames(baseConfig, {}, [
			{
				name: "weather",
				url: "http://localhost",
				tools: [
					{
						name: "get_forecast",
						description: "Get weather",
						parameters: {},
					},
				],
			},
		]);
		expect(names).toContain("weather/get_forecast");
	});
});

// ── deleteWorkspace (full cleanup) ──

describe("deleteWorkspace with env", () => {
	function buildEnvWithMocks() {
		const { binding } = createMockStateBinding();
		const fileStorage = createMockFileStorage();
		const env: PloyEnv = {
			AI: createMockAi("http://localhost", "test-token"),
			PLOY_AI_URL: "http://localhost",
			PLOY_AI_TOKEN: "test-token",
			PLOY_AGENT_STATE: binding,
			PLOY_AGENT_FILES: fileStorage,
			PLOY_AGENT_WORKFLOW: {
				trigger: () => Promise.resolve(),
			} as unknown as PloyEnv["PLOY_AGENT_WORKFLOW"],
			PLOY_AGENT_SCHEDULER: {
				set: () => Promise.resolve(),
				get: () => Promise.resolve(null),
				delete: () => Promise.resolve(),
			} as unknown as PloyEnv["PLOY_AGENT_SCHEDULER"],
			vars: {},
		};
		return { env, fileStorage };
	}

	test("deletes workspace, response cache, and files for a user", async () => {
		const { env, fileStorage } = buildEnvWithMocks();
		const state = createStateManager(env.PLOY_AGENT_STATE);

		// Seed workspace
		const ws = createDefaultWorkspace("user1", "chat1", "http");
		ws.messages.push({ role: "user", content: "hello" });
		ws.memory["pref"] = { value: "dark", secret: false, createdAt: 1 };
		await saveWorkspace(state, ws);

		// Seed response cache
		await state.set("agent:response:user1:chat1", "some cached response");

		// Seed files
		await fileStorage.put("user1/file1.txt", "content1");
		await fileStorage.put("user1/file2.txt", "content2");
		// Another user's file — should NOT be deleted
		await fileStorage.put("user2/file3.txt", "other");

		// Verify all data exists
		expect(await loadWorkspace(state, "user1")).not.toBeNull();
		expect(await state.get("agent:response:user1:chat1")).toBe(
			"some cached response",
		);
		expect(fileStorage.files.size).toBe(3);

		// Call deleteWorkspace with env for full cleanup
		await deleteWorkspace("user1", env);

		// Workspace should be gone
		expect(await loadWorkspace(state, "user1")).toBeNull();

		// Response cache should be gone
		expect(await state.get("agent:response:user1:chat1")).toBeNull();

		// User's files should be gone, other user's files untouched
		expect(fileStorage.files.has("user1/file1.txt")).toBe(false);
		expect(fileStorage.files.has("user1/file2.txt")).toBe(false);
		expect(fileStorage.files.has("user2/file3.txt")).toBe(true);
	});

	test("handles user with no existing workspace", async () => {
		const { env } = buildEnvWithMocks();

		// Should not throw when user has no data
		await expect(deleteWorkspace("nonexistent", env)).resolves.toBeUndefined();
	});
});

// ── Lost messages and double runs ──
//
// These tests run the agent on the platform's own step runtime and on SQLite,
// because both bugs depend on them: the runtime stops after every step and
// replays the code between steps, and `update` is only atomic inside SQLite.

/** The SQL the state service builds for `update` (apps/broker/src/routes/state.ts). */
function buildUpdateSql(update: StateUpdateDoc): {
	sql: string;
	params: SQLInputValue[];
} {
	const path = (field: string) =>
		field
			.split(".")
			.reduce(
				(result, segment) =>
					/^\d+$/.test(segment)
						? `${result}[${segment}]`
						: `${result}.${segment}`,
				"$",
			);
	let sql = "value";
	const params: SQLInputValue[] = [];
	for (const [field, value] of Object.entries(update.$set ?? {})) {
		sql = `json_set(${sql}, ?, json(?))`;
		params.push(path(field), JSON.stringify(value));
	}
	for (const field of Object.keys(update.$unset ?? {})) {
		sql = `json_remove(${sql}, ?)`;
		params.push(path(field));
	}
	for (const [field, value] of Object.entries(update.$push ?? {})) {
		sql = `json_insert(${sql}, ? || '[#]', json(?))`;
		params.push(path(field), JSON.stringify(value));
	}
	for (const [field, direction] of Object.entries(update.$pop ?? {})) {
		if (direction !== -1 || update.$inc) {
			throw new Error("Not supported by this test state");
		}
		sql = `json_remove(${sql}, ? || '[0]')`;
		params.push(path(field));
	}
	return { sql, params };
}

type StateOperation = "get" | "set" | "delete" | "update" | "list";

function createSqliteState(
	latency: () => Promise<void>,
	afterOperation: (
		operation: StateOperation,
		key: string,
	) => Promise<void> | void,
	beforeOperation: (
		operation: StateOperation,
		key: string,
		update?: StateUpdateDoc,
	) => void,
): StateBinding {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
	const operate = async <T>(
		operation: StateOperation,
		key: string,
		run: () => T,
		update?: StateUpdateDoc,
	): Promise<T> => {
		await latency();
		beforeOperation(operation, key, update);
		const result = run();
		await afterOperation(operation, key);
		await latency();
		return result;
	};
	const set = (key: string, value: string) =>
		operate("set", key, () => {
			db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(
				key,
				value,
			);
		});
	return {
		get: (key: string) =>
			operate("get", key, () => {
				const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key);
				return row ? String(row.value) : null;
			}),
		set,
		put: set,
		delete: (key: string) =>
			operate("delete", key, () => {
				db.prepare("DELETE FROM kv WHERE key = ?").run(key);
			}),
		update: (key: string, update: StateUpdateDoc) =>
			operate(
				"update",
				key,
				() => {
					const { sql, params } = buildUpdateSql(update);
					db.prepare(`UPDATE kv SET value = ${sql} WHERE key = ?`).run(
						...params,
						key,
					);
				},
				update,
			),
		list: (options?: { prefix?: string }) =>
			operate("list", options?.prefix ?? "", () => ({
				keys: db
					.prepare("SELECT key FROM kv WHERE key LIKE ? || '%' ORDER BY key")
					.all(options?.prefix ?? "")
					.map((row) => ({ name: String(row.key) })),
				list_complete: true,
			})),
	} as unknown as StateBinding;
}

interface ModelCall {
	messages: ChatMessage[];
	/** The last user message, which is the one being answered. */
	question: string;
}

interface TestExecution {
	input: AgentRunInput;
	steps: Record<string, unknown>;
	/** Recorded for good by the first failure; later tries cannot undo it. */
	failure?: string;
	/** How often Ploy got a failure as the reply. */
	failedCalls?: number;
}

/** How often Ploy sends the same call again after a temporary error. */
const MAX_DISPATCHES = 4;

/** The error Ploy's bindings throw when a service does not answer. */
function temporaryError(): Error {
	return Object.assign(
		new Error("AI service is temporarily unavailable: no answer"),
		{ name: "PloyServiceUnavailableError", status: 503 },
	);
}

function isTemporaryError(error: unknown): boolean {
	return (
		error instanceof Error &&
		error.name === "PloyServiceUnavailableError" &&
		(error as { status?: unknown }).status === 503
	);
}

interface TestPlatformOptions {
	/** Production stops after every step; older dispatchers run straight through. */
	suspendable?: boolean;
	config?: Partial<AgentConfig>;
	model?: (
		call: ModelCall,
	) => Promise<Partial<ChatMessage> | undefined> | undefined;
	latency?: () => Promise<void>;
	sendTypingIndicator?: Messenger["sendTypingIndicator"];
	/** What the caller passes instead of an execution context. */
	context?: { value: unknown };
}

const nextTurn = () =>
	new Promise<void>((resolve) => {
		setImmediate(resolve);
	});

async function waitTurns(count: number): Promise<void> {
	for (let turn = 0; turn < count; turn++) {
		await nextTurn();
	}
}

const USER = "someone@agent.test";

function createTestPlatform(options: TestPlatformOptions = {}) {
	const suspendable = options.suspendable ?? true;
	const latency = options.latency ?? nextTurn;
	const answers: Array<{ chatId: string; text: string }> = [];
	const errors: string[] = [];
	const modelCalls: ModelCall[] = [];
	const executions: TestExecution[] = [];
	const running = new Set<Promise<void>>();
	const background: Array<Promise<unknown>> = [];
	const executionContext = (
		options.context
			? options.context.value
			: {
					waitUntil: (promise: Promise<unknown>) => {
						background.push(promise);
					},
					passThroughOnException: () => undefined,
				}
	) as ExecutionContext;
	const beforeStep = new Map<string, () => Promise<unknown>>();
	const crashAfterStep = new Set<string>();
	const hooks: {
		beforeStateOperation?: (
			operation: StateOperation,
			key: string,
			update?: StateUpdateDoc,
		) => void;
		afterStateOperation?: (operation: StateOperation, key: string) => void;
		/** Whether the process dies after this operation, before its reply. */
		crashAfterStateOperation?: () => boolean;
		/** The failed run's reply gets lost, so Ploy sends the call again. */
		loseFailureReply?: boolean;
		trigger?: (input: AgentRunInput) => "run" | "drop" | "crash" | "lost reply";
		/** How long the trigger waits before it reports the lost reply. */
		turnsUntilLostReply?: number;
	} = {};
	const busy = { now: 0, most: 0 };
	/** Ends the call of the workflow that is running here. */
	const crash = new AsyncLocalStorage<() => void>();

	const crashNow = async (): Promise<never> => {
		crash.getStore()?.();
		return await new Promise<never>(() => undefined);
	};

	const state = createSqliteState(
		latency,
		(operation, key) => {
			hooks.afterStateOperation?.(operation, key);
			return hooks.crashAfterStateOperation?.() ? crashNow() : undefined;
		},
		(operation, key, update) => {
			hooks.beforeStateOperation?.(operation, key, update);
		},
	);

	const config: AgentConfig = {
		systemPrompt: "Base prompt.",
		handle: async (request, _env, agent) => {
			const body = (await request.json()) as { text: string; chatId: string };
			await agent.handleMessage({
				userId: USER,
				chatId: body.chatId,
				platform: "http",
				text: body.text,
				messenger: {
					...createMockMessenger(),
					...(options.sendTypingIndicator
						? { sendTypingIndicator: options.sendTypingIndicator }
						: {}),
				},
			});
			return new Response("ok");
		},
		...options.config,
		hooks: {
			onRunComplete: async (ctx, response) => {
				answers.push({ chatId: ctx.chatId, text: response });
				await latency();
			},
			onRunError: async (_ctx, error) => {
				errors.push(error.message);
				await latency();
			},
			...options.config?.hooks,
		},
	};
	const agent: AgentExport = createAgent(config);
	const workflow = agent.workflows?.ploy_agent_run as WorkflowHandlerConfig<
		PloyEnv,
		AgentRunInput
	>;

	const env: PloyEnv = {
		...createWorkflowEnv(state),
		AI: {
			run: async (_model: string, inputs: { messages: ChatMessage[] }) => {
				const messages = structuredClone(inputs.messages);
				const question =
					messages.filter((message) => message.role === "user").at(-1)
						?.content ?? "";
				const call = { messages, question };
				modelCalls.push(call);
				busy.now++;
				busy.most = Math.max(busy.most, busy.now);
				try {
					await latency();
					const message = await options.model?.(call);
					await latency();
					return {
						choices: [
							{
								message: {
									role: "assistant",
									content: `Answer to ${question}`,
									...message,
								},
								finish_reason: "stop",
							},
						],
					};
				} finally {
					busy.now--;
				}
			},
		} as unknown as Ai,
		PLOY_AGENT_WORKFLOW: {
			trigger: async (input: unknown) => {
				await latency();
				const copy = JSON.parse(JSON.stringify(input)) as AgentRunInput;
				const outcome = hooks.trigger?.(copy) ?? "run";
				if (outcome === "crash") {
					return await crashNow();
				}
				if (outcome === "run" || outcome === "lost reply") {
					start({ input: copy, steps: {} });
				}
				if (outcome === "lost reply") {
					await waitTurns(hooks.turnsUntilLostReply ?? 0);
					throw new Error("no reply from the workflow service");
				}
				return { executionId: randomUUID() };
			},
		} as unknown as PloyEnv["PLOY_AGENT_WORKFLOW"],
	};

	async function execute(execution: TestExecution): Promise<void> {
		let dispatches = 0;
		let completedSteps = "{}";
		for (let invocation = 0; invocation < 200; invocation++) {
			if (dispatches === 0) {
				completedSteps = JSON.stringify(execution.steps);
			}
			dispatches++;
			let onCrash = (): void => undefined;
			const crashed = new Promise<"crashed">((resolve) => {
				onCrash = () => {
					resolve("crashed");
				};
			});
			const answer = (body: Record<string, unknown>) => ({
				ok: true,
				json: () => Promise.resolve({ success: true, ...body }),
				text: () => Promise.resolve(""),
			});
			const runtime = createWorkflowRuntime({
				formatError: String,
				post: async (path, body) => {
					const { stepName, output, error } = JSON.parse(body) as {
						stepName: string;
						output?: unknown;
						error?: string;
					};
					if (path === "step/start") {
						if (stepName in execution.steps) {
							return answer({
								alreadyCompleted: true,
								output: execution.steps[stepName],
							});
						}
						const interrupt = beforeStep.get(stepName);
						beforeStep.delete(stepName);
						await interrupt?.();
						return answer({ alreadyCompleted: false });
					}
					if (path === "step/complete") {
						if (crashAfterStep.delete(stepName)) {
							onCrash();
							return await new Promise(() => undefined);
						}
						execution.steps[stepName] = output ?? null;
					}
					if (path === "fail") {
						execution.failure ??= error ?? "";
					}
					return answer({});
				},
			});
			const result = await Promise.race([
				crashed,
				crash
					.run(onCrash, () =>
						runtime.executeWorkflow(
							"execution",
							workflow.handler as never,
							execution.input,
							env,
							1,
							workflow.onError as never,
							suspendable
								? {
										suspendable: true,
										completedSteps: JSON.parse(completedSteps) as Record<
											string,
											unknown
										>,
									}
								: null,
						),
					)
					.catch((error: unknown) =>
						isTemporaryError(error) || hooks.loseFailureReply
							? ("repeat" as const)
							: ("failed" as const),
					),
			]);
			if (result === "crashed") {
				continue;
			}
			if (result === "repeat" || result === "failed") {
				execution.failedCalls = (execution.failedCalls ?? 0) + 1;
			}
			if (result === "repeat" && dispatches < MAX_DISPATCHES) {
				continue;
			}
			// A failed execution is not continued, even if a later try got further.
			if (runtime.isSuspended(result) && execution.failure === undefined) {
				dispatches = 0;
				continue;
			}
			return;
		}
		throw new Error("The workflow did not finish");
	}

	function start(execution: TestExecution): void {
		executions.push(execution);
		const promise = execute(execution).finally(() => {
			running.delete(promise);
		});
		running.add(promise);
	}

	const manager = createStateManager(state);
	return {
		answers,
		background,
		busy,
		beforeStep,
		crashAfterStep,
		/** The process dies here. */
		crashNow,
		env,
		errors,
		executions,
		hooks,
		modelCalls,
		start,
		state: manager,
		answered: () => answers.map((answer) => answer.text),
		send: async (text: string, chatId = "chat-1") => {
			await agent.fetch?.(
				new Request("http://agent.test/", {
					method: "POST",
					body: JSON.stringify({ text, chatId }),
				}),
				env,
				executionContext,
			);
		},
		fireTimer: async (description: string, scheduledTime: number) => {
			await agent.timer?.(
				{
					id: "task_1",
					scheduledTime,
					payload: {
						userId: USER,
						chatId: "chat-1",
						platform: "http",
						description,
					},
				},
				env,
				executionContext,
			);
		},
		settle: async () => {
			while (running.size > 0) {
				await Promise.all(running);
			}
		},
		workspace: async (): Promise<Workspace> => {
			const workspace = await loadWorkspace(manager, USER);
			if (!workspace) {
				throw new Error("The workspace is missing");
			}
			return workspace;
		},
		history: async () =>
			(await loadWorkspace(manager, USER))?.messages.map(
				(message) => message.content,
			) ?? [],
	};
}

type TestPlatform = ReturnType<typeof createTestPlatform>;

function conversation(...questions: string[]): string[] {
	return questions.flatMap((question) => [question, `Answer to ${question}`]);
}

async function expectIdle(platform: TestPlatform): Promise<void> {
	const workspace = await platform.workspace();
	expect(workspace.queue).toEqual([]);
	expect(workspace.activeRunId).toBeNull();
	expect(workspace.activeRunStartedAt).toBeNull();
	expect(workspace.activeRunLeaseExpiresAt).toBeNull();
}

async function expectEachAnsweredOnce(
	platform: TestPlatform,
	sent: string[],
): Promise<void> {
	await platform.settle();
	expect(platform.busy.most).toBe(1);
	expect(new Set(platform.answered())).toEqual(
		new Set(sent.map((text) => `Answer to ${text}`)),
	);
	expect(platform.answers).toHaveLength(sent.length);
	const history = await platform.history();
	expect(history).toHaveLength(sent.length * 2);
	expect(history).toEqual(
		conversation(
			...platform.answered().map((text) => text.replace("Answer to ", "")),
		),
	);
	await expectIdle(platform);
}

function toolCall(name: string, args: Record<string, unknown>): ToolCall {
	return {
		id: `call_${name}`,
		type: "function",
		function: { name, arguments: JSON.stringify(args) },
	};
}

/** Calls the given tools in the first model answer, then answers normally. */
function callToolsOnce(...calls: ToolCall[]): TestPlatformOptions["model"] {
	let called = false;
	return () => {
		if (called) {
			return undefined;
		}
		called = true;
		return Promise.resolve({ content: null, tool_calls: calls });
	};
}

describe.each([
	{ runtime: "stopping after every step", suspendable: true },
	{ runtime: "running straight through", suspendable: false },
])("a message sent during a run, $runtime", ({ suspendable }) => {
	async function expectBothAnswered(platform: TestPlatform): Promise<void> {
		await platform.send("first");
		await platform.settle();
		expect(platform.answered()).toEqual([
			"Answer to first",
			"Answer to second",
		]);
		expect(platform.busy.most).toBe(1);
		expect(platform.errors).toEqual([]);
		await expectIdle(platform);
	}

	test("is answered when it arrives during the model call", async () => {
		const platform = createTestPlatform({
			suspendable,
			model: async ({ question }) => {
				if (question === "first") {
					await platform.send("second");
				}
				return undefined;
			},
		});
		await expectBothAnswered(platform);
		expect(await platform.history()).toEqual(conversation("first", "second"));
	});

	test("is answered when it arrives during a tool", async () => {
		const platform = createTestPlatform({
			suspendable,
			model: callToolsOnce(toolCall("slow", {})),
			config: {
				tools: [
					{
						name: "slow",
						description: "",
						parameters: { type: "object", properties: {} },
						execute: async () => {
							await platform.send("second");
							return "done";
						},
					},
				],
			},
		});
		await expectBothAnswered(platform);
		expect(await platform.history()).toEqual([
			"first",
			null,
			"done",
			"Answer to first",
			...conversation("second"),
		]);
	});

	test.each([
		"save_final_1",
		"send_response_1",
		"check_queue",
		"refresh_run_lock_1",
	])("is answered when it arrives at %s", async (step) => {
		const platform = createTestPlatform({ suspendable });
		platform.beforeStep.set(step, () => platform.send("second"));
		await expectBothAnswered(platform);
		expect(await platform.history()).toEqual(conversation("first", "second"));
	});

	test("is answered when it arrives during compression", async () => {
		const platform = createTestPlatform({
			suspendable,
			config: {
				contextCompression: {
					enabled: true,
					maxTokens: 60,
					preserveRecentMessages: 1,
				},
			},
			model: async ({ messages }) => {
				if (!messages[0]?.content?.startsWith("You summarize")) {
					return undefined;
				}
				if (platform.modelCalls.length === 1) {
					await platform.send("second");
				}
				return { content: "Summary." };
			},
		});
		const workspace = createDefaultWorkspace(USER, "chat-1", "http");
		workspace.messages = Array.from({ length: 4 }, (_, index) => ({
			role: "user",
			content: `old-${String(index)} ${"x".repeat(80)}`,
		}));
		await saveWorkspace(platform.state, workspace);

		await expectBothAnswered(platform);
		expect(await platform.history()).toEqual(conversation("first", "second"));
		expect((await platform.workspace()).conversationSummary).toBe("Summary.");
	});

	test("is answered in the chat it was sent to", async () => {
		const platform = createTestPlatform({
			suspendable,
			model: async ({ question }) => {
				if (question === "first") {
					await platform.send("second", "chat-2");
					await platform.send("third", "chat-1");
				}
				return undefined;
			},
		});
		await platform.send("first", "chat-1");
		await platform.settle();
		expect(platform.answers).toEqual([
			{ chatId: "chat-1", text: "Answer to first" },
			{ chatId: "chat-2", text: "Answer to second" },
			{ chatId: "chat-1", text: "Answer to third" },
		]);
	});

	test("does not take back a memory a tool stored", async () => {
		const memories = {
			name: "A",
			"favourite.food": "B",
			"home address": "C",
			"release 1.2.3": "D",
			'the "best" one': "E",
			"42": "F",
			"back\\slash": "G",
		};
		const platform = createTestPlatform({
			suspendable,
			model: callToolsOnce(
				...Object.entries(memories).map(([key, value]) =>
					toolCall("memory_set", { key, value }),
				),
				toolCall("memory_delete", { key: "old.note" }),
				toolCall("schedule_task", { description: "Call", delayMs: 60_000 }),
			),
		});
		const workspace = createDefaultWorkspace(USER, "chat-1", "http");
		workspace.memory = {
			"old.note": { value: "gone", secret: false, createdAt: 1 },
		};
		await saveWorkspace(platform.state, workspace);

		await platform.send("first");
		await platform.settle();

		const { memory, scheduledTasks } = await platform.workspace();
		expect(
			Object.fromEntries(
				Object.entries(memory).map(([key, entry]) => [key, entry.value]),
			),
		).toEqual(memories);
		expect(
			Object.values(scheduledTasks).map((task) => task.description),
		).toEqual(["Call"]);
		const prompt = platform.modelCalls.at(-1)?.messages[0]?.content;
		expect(prompt).toContain("- favourite.food: B");
		expect(prompt).not.toContain("gone");
	});

	test("does not take back what was changed from outside", async () => {
		const platform = createTestPlatform({
			suspendable,
			model: async () => {
				await updateWorkspace(platform.state, USER, {
					$set: {
						"memory.city": { value: "Bern", secret: false, createdAt: 1 },
						"scheduledTasks.task_9": {
							id: "task_9",
							description: "Water plants",
							scheduledTime: 1,
							recurring: false,
						},
						debugMode: true,
					},
					$push: { mcpServers: { name: "docs", url: "u", tools: [] } },
				});
				return undefined;
			},
		});
		await platform.send("first");
		await platform.settle();
		const workspace = await platform.workspace();
		expect(workspace.memory.city?.value).toBe("Bern");
		expect(workspace.scheduledTasks.task_9?.description).toBe("Water plants");
		expect(workspace.mcpServers).toHaveLength(1);
		expect(workspace.debugMode).toBe(true);
		await expectIdle(platform);
	});

	test("starts after the current run even if that run fails", async () => {
		const platform = createTestPlatform({
			suspendable,
			model: async ({ question }) => {
				if (question === "first") {
					if (platform.modelCalls.length === 1) {
						await platform.send("second");
					}
					throw new Error("model down");
				}
				return undefined;
			},
		});
		await platform.send("first");
		await platform.settle();
		expect(platform.answered()).toEqual(["Answer to second"]);
		expect(platform.errors).toEqual(["model down"]);
		await expectIdle(platform);
	});

	test("waits for the timer run that is active, and the timer for it", async () => {
		const platform = createTestPlatform({
			suspendable,
			model: async ({ question }) => {
				if (question === "[Scheduled task]: one") {
					await platform.send("second");
					await platform.fireTimer("two", 2);
				}
				return undefined;
			},
		});
		await platform.fireTimer("one", 1);
		await platform.settle();
		expect(platform.busy.most).toBe(1);
		expect(await platform.history()).toEqual(
			conversation("[Scheduled task]: one", "second", "[Scheduled task]: two"),
		);
		await expectIdle(platform);
	});

	test("does not see a chat the user deleted during a run", async () => {
		const platform = createTestPlatform({
			suspendable,
			model: async ({ question }) => {
				if (question === "secret") {
					await deleteWorkspace(USER, platform.env);
					await platform.send("fresh start");
				}
				return undefined;
			},
		});
		await platform.send("secret");
		await platform.settle();
		expect(await platform.history()).toEqual(conversation("fresh start"));
		expect(platform.answered()).toEqual(["Answer to fresh start"]);
		await expectIdle(platform);
	});
});

describe("messages sent at the same moment", () => {
	const texts = (count: number) =>
		Array.from({ length: count }, (_, index) => `m${String(index)}`);

	test.each([
		{ count: 2, known: false },
		{ count: 2, known: true },
		{ count: 10, known: false },
		{ count: 10, known: true },
	])(
		"$count messages start one run at a time (known user: $known)",
		async ({ count, known }) => {
			const platform = createTestPlatform();
			if (known) {
				await saveWorkspace(
					platform.state,
					createDefaultWorkspace(USER, "chat-1", "http"),
				);
			}
			await Promise.all(texts(count).map((text) => platform.send(text)));
			await expectEachAnsweredOnce(platform, texts(count));
			expect(platform.executions).toHaveLength(count);
		},
	);

	test("no order of the state calls loses a message or starts two runs", async () => {
		for (let seed = 1; seed <= 12; seed++) {
			let random = seed;
			const platform = createTestPlatform({
				suspendable: seed % 2 === 0,
				latency: async () => {
					random = (random * 48271) % 2147483647;
					for (let turns = random % 6; turns > 0; turns--) {
						await nextTurn();
					}
				},
			});
			await Promise.all(texts(6).map((text) => platform.send(text)));
			await expectEachAnsweredOnce(platform, texts(6));
		}
	});

	test("a first message that broke off does not block the next one", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const platform = createTestPlatform();
			platform.hooks.afterStateOperation = (operation) => {
				if (operation === "set") {
					platform.hooks.afterStateOperation = undefined;
					throw new Error("connection lost after the save");
				}
			};
			await expect(platform.send("first")).rejects.toThrow("connection lost");
			const second = platform.send("second");
			await waitTurns(20);
			vi.setSystemTime(Date.now() + 60_000);
			await second;
			await expectEachAnsweredOnce(platform, ["second"]);
		} finally {
			vi.useRealTimers();
		}
	});

	test("timers that fire together run one after the other", async () => {
		const platform = createTestPlatform();
		await Promise.all([
			platform.fireTimer("one", 1),
			platform.fireTimer("two", 2),
			platform.send("three"),
		]);
		await expectEachAnsweredOnce(platform, [
			"[Scheduled task]: one",
			"[Scheduled task]: two",
			"three",
		]);
	});
});

describe("steps that are repeated", () => {
	test("a run stopped after each step reports one answer and no error", async () => {
		const platform = createTestPlatform({
			model: callToolsOnce(toolCall("memory_list", {})),
		});
		await platform.send("first");
		await platform.settle();
		expect(platform.answered()).toEqual(["Answer to first"]);
		expect(platform.errors).toEqual([]);
	});

	test.each([1, 2])(
		"load_workspace adds the message once when it fails after write %i",
		async (failingWrite) => {
			const platform = createTestPlatform();
			platform.beforeStep.set("load_workspace", () => {
				let writes = 0;
				platform.hooks.afterStateOperation = (operation) => {
					if (operation !== "get" && ++writes === failingWrite) {
						platform.hooks.afterStateOperation = undefined;
						throw new Error("connection lost after the save");
					}
				};
				return Promise.resolve();
			});
			await platform.send("first");
			await platform.settle();
			expect(await platform.history()).toEqual(conversation("first"));
			expect(platform.answered()).toEqual(["Answer to first"]);
			await expectIdle(platform);
		},
	);

	test.each([
		"load_workspace",
		"refresh_run_lock_1",
		"save_final_1",
		"send_response_1",
		"check_queue",
	])("a crash after %s repeats nothing", async (step) => {
		const platform = createTestPlatform();
		platform.beforeStep.set(step, async () => {
			await platform.send("second");
			await platform.send("third");
		});
		platform.crashAfterStep.add(step);
		await platform.send("first");
		await platform.settle();
		expect(await platform.history()).toEqual(
			conversation("first", "second", "third"),
		);
		expect(platform.answered()).toEqual([
			"Answer to first",
			"Answer to second",
			"Answer to third",
		]);
		expect(platform.busy.most).toBe(1);
		await expectIdle(platform);
	});

	test("a crash before the next run is started does not leave the queue stuck", async () => {
		const platform = createTestPlatform();
		platform.beforeStep.set("check_queue", async () => {
			await platform.send("second");
			platform.hooks.trigger = () => {
				platform.hooks.trigger = undefined;
				return "crash";
			};
		});
		await platform.send("first");
		await platform.settle();
		expect(await platform.history()).toEqual(conversation("first", "second"));
		expect(platform.answered()).toHaveLength(2);
		await expectIdle(platform);
	});
});

describe("a run that cannot be started", () => {
	test("keeps the message for the next one", async () => {
		const platform = createTestPlatform();
		platform.hooks.trigger = () => {
			platform.hooks.trigger = undefined;
			throw new Error("workflow service down");
		};
		await platform.send("first");
		await platform.settle();
		const workspace = await platform.workspace();
		expect(workspace.activeRunId).toBeNull();
		expect(workspace.queue.map((message) => message.text)).toEqual(["first"]);

		await platform.send("second");
		await platform.settle();
		expect(await platform.history()).toEqual(conversation("first", "second"));
		await expectIdle(platform);
	});

	test("keeps a queued message when the run before it cannot start it", async () => {
		const platform = createTestPlatform();
		platform.beforeStep.set("check_queue", async () => {
			await platform.send("second");
			platform.hooks.trigger = () => {
				platform.hooks.trigger = undefined;
				throw new Error("workflow service down");
			};
		});
		await platform.send("first");
		await platform.settle();
		await platform.send("third");
		await platform.settle();
		expect(await platform.history()).toEqual(
			conversation("first", "second", "third"),
		);
		await expectIdle(platform);
	});

	test("answers a timer once when it is delivered again", async () => {
		const platform = createTestPlatform();
		platform.hooks.trigger = () => {
			platform.hooks.trigger = undefined;
			throw new Error("workflow service down");
		};
		await expect(platform.fireTimer("one", 1)).rejects.toThrow(
			"workflow service down",
		);
		await platform.fireTimer("one", 1);
		await platform.settle();
		expect(await platform.history()).toEqual(
			conversation("[Scheduled task]: one"),
		);
		await expectIdle(platform);
	});

	test("answers every message once when it started but its reply got lost", async () => {
		for (let turns = 0; turns <= 40; turns++) {
			const platform = createTestPlatform();
			platform.hooks.turnsUntilLostReply = turns;
			platform.hooks.trigger = () => {
				platform.hooks.trigger = undefined;
				return "lost reply";
			};
			await Promise.all([platform.send("first"), platform.send("second")]);
			await platform.settle();
			await platform.send("third");
			await platform.settle();
			await expectEachAnsweredOnce(platform, ["first", "second", "third"]);
		}
	});

	test("is replaced when its lock ran out, and does nothing if it starts late", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const platform = createTestPlatform();
			const late: AgentRunInput[] = [];
			platform.hooks.trigger = (input) => {
				late.push(input);
				platform.hooks.trigger = undefined;
				return "drop";
			};
			await platform.send("first");
			expect(platform.executions).toEqual([]);

			vi.setSystemTime(Date.now() + ACTIVE_RUN_LEASE_MS + 1);
			await platform.send("second");
			await platform.settle();
			for (const input of late) {
				platform.start({ input, steps: {} });
			}
			await platform.settle();
			expect(await platform.history()).toEqual(conversation("first", "second"));
			expect(platform.answered()).toHaveLength(2);
			await expectIdle(platform);
		} finally {
			vi.useRealTimers();
		}
	});
});

test("a run whose lock ran out leaves the next run and its chat alone", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const platform = createTestPlatform({
			model: async ({ question }) => {
				if (question === "first") {
					vi.setSystemTime(Date.now() + ACTIVE_RUN_LEASE_MS + 1);
					await platform.send("second");
					while (platform.answers.length === 0) {
						await nextTurn();
					}
				}
				return undefined;
			},
		});
		await platform.send("first");
		await platform.settle();
		expect(await platform.history()).toEqual([
			"first",
			"second",
			"Answer to second",
		]);
		await expectIdle(platform);
	} finally {
		vi.useRealTimers();
	}
});

describe.each([
	{ runtime: "stopping after every step", suspendable: true },
	{ runtime: "running straight through", suspendable: false },
])("a run that fails for good, $runtime", ({ suspendable }) => {
	beforeEach(() => {
		// The waits between the tries.
		vi.stubGlobal("setTimeout", (callback: () => void) =>
			setImmediate(callback),
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	/** Sends the answer to the first message, then fails. */
	function failAfterAnswer(answers: string[], fail: () => Promise<void>) {
		return async (_ctx: HookContext, response: string) => {
			answers.push(response);
			await nextTurn();
			if (response === "Answer to first") {
				await fail();
			}
		};
	}

	const throwTemporaryError = () => Promise.reject(temporaryError());

	function failModelFor(question: string): TestPlatformOptions["model"] {
		return (call) =>
			call.question === question ? Promise.reject(temporaryError()) : undefined;
	}

	async function expectSecondStillAnswered(
		platform: TestPlatform,
		answered: () => string[] = platform.answered,
	): Promise<void> {
		const before = answered().length;
		await platform.send("second");
		await platform.settle();
		expect(answered().slice(before)).toEqual(["Answer to second"]);
		await expectIdle(platform);
	}

	test("sends the answer once when onRunComplete fails after sending it", async () => {
		const answers: string[] = [];
		const platform = createTestPlatform({
			suspendable,
			config: {
				hooks: { onRunComplete: failAfterAnswer(answers, throwTemporaryError) },
			},
		});
		await platform.send("first");
		await platform.settle();
		expect(answers).toEqual(["Answer to first"]);
		expect(platform.errors).toEqual([temporaryError().message]);
		expect(platform.executions[0]?.failure).toContain(temporaryError().message);
		expect(platform.executions[0]?.failedCalls).toBe(1);
		await expectSecondStillAnswered(platform, () => answers);
	});

	test("does not send the answer after it reported the failure", async () => {
		let calls = 0;
		const platform = createTestPlatform({
			suspendable,
			config: {
				hooks: {
					onRunComplete: () =>
						++calls === 1
							? Promise.reject(temporaryError())
							: Promise.resolve(),
				},
			},
		});
		await platform.send("first");
		await platform.settle();
		expect(calls).toBe(1);
		expect(platform.errors).toEqual([temporaryError().message]);
		expect(await platform.history()).toEqual(conversation("first"));
		await expectIdle(platform);
	});

	test("reports a message once when the model never answers", async () => {
		const platform = createTestPlatform({
			suspendable,
			model: failModelFor("first"),
		});
		await platform.send("first");
		await platform.settle();
		expect(platform.answered()).toEqual([]);
		expect(platform.errors).toEqual([temporaryError().message]);
		// The tries of the step itself, and no others.
		expect(platform.modelCalls).toHaveLength(2);
		expect(platform.executions[0]?.failure).toContain(temporaryError().message);
		expect(platform.executions[0]?.failedCalls).toBe(1);
		expect(await platform.history()).toEqual(["first"]);
		await expectSecondStillAnswered(platform);
	});

	test("reports a message once when the model answers only after the tries", async () => {
		let calls = 0;
		const platform = createTestPlatform({
			suspendable,
			model: () =>
				++calls <= 2 ? Promise.reject(temporaryError()) : undefined,
		});
		await platform.send("first");
		await platform.settle();
		expect(platform.answered()).toEqual([]);
		expect(platform.modelCalls).toHaveLength(2);
		expect(platform.errors).toEqual([temporaryError().message]);
		await expectSecondStillAnswered(platform);
	});

	test("gives one answer when the second try succeeds", async () => {
		let calls = 0;
		const platform = createTestPlatform({
			suspendable,
			model: () =>
				++calls === 1 ? Promise.reject(temporaryError()) : undefined,
		});
		await platform.send("first");
		await expectEachAnsweredOnce(platform, ["first"]);
		expect(platform.errors).toEqual([]);
	});

	test.each([1, 2])(
		"answers a message that arrives during try %i of the model call",
		async (attempt) => {
			let calls = 0;
			const platform = createTestPlatform({
				suspendable,
				model: async (call) => {
					if (call.question !== "first") {
						return undefined;
					}
					if (++calls === attempt) {
						await platform.send("second");
					}
					throw temporaryError();
				},
			});
			await platform.send("first");
			await platform.settle();
			expect(platform.answered()).toEqual(["Answer to second"]);
			expect(platform.errors).toEqual([temporaryError().message]);
			expect(platform.busy.most).toBe(1);
			await expectIdle(platform);
		},
	);

	test("answers a message that arrives while the failure is reported", async () => {
		const errors: string[] = [];
		const platform = createTestPlatform({
			suspendable,
			model: failModelFor("first"),
			config: {
				hooks: {
					onRunError: async (_ctx, error) => {
						errors.push(error.message);
						await platform.send("second");
						throw temporaryError();
					},
				},
			},
		});
		await platform.send("first");
		await platform.settle();
		expect(errors).toHaveLength(1);
		expect(platform.answered()).toEqual(["Answer to second"]);
		await expectIdle(platform);
	});

	test("does nothing again when Ploy repeats the call all the same", async () => {
		const answers: string[] = [];
		const platform = createTestPlatform({
			suspendable,
			config: {
				hooks: {
					onRunComplete: failAfterAnswer(answers, () =>
						Promise.reject(new Error("not temporary")),
					),
				},
			},
		});
		platform.hooks.loseFailureReply = true;
		await platform.send("first");
		await platform.settle();
		expect(answers).toEqual(["Answer to first"]);
		expect(platform.errors).toEqual(["not temporary"]);
		await expectSecondStillAnswered(platform, () => answers);
	});

	// The hook cannot tell whether an earlier call got through, so the SDK
	// prefers a second answer to none.
	test("can send the answer twice when the process dies before it is noted", async () => {
		const platform = createTestPlatform({ suspendable });
		platform.crashAfterStep.add("run_complete_1");
		await platform.send("first");
		await platform.settle();
		expect(platform.answered()).toEqual(["Answer to first", "Answer to first"]);
		expect(platform.errors).toEqual([]);
		expect(await platform.history()).toEqual(conversation("first"));
		await expectSecondStillAnswered(platform);
	});

	test("can report a failure twice when the process dies while reporting it", async () => {
		const answers: string[] = [];
		const errors: string[] = [];
		const platform = createTestPlatform({
			suspendable,
			config: {
				hooks: {
					onRunComplete: failAfterAnswer(answers, throwTemporaryError),
					onRunError: async (_ctx, error) => {
						errors.push(error.message);
						if (errors.length === 1) {
							await platform.crashNow();
						}
					},
				},
			},
		});
		await platform.send("first");
		await platform.settle();
		expect(answers).toEqual(["Answer to first"]);
		expect(errors).toEqual([
			temporaryError().message,
			temporaryError().message,
		]);
		await expectSecondStillAnswered(platform, () => answers);
	});

	test.each([
		{ interruption: "the process dies", isCrash: true },
		{ interruption: "the state does not answer once", isCrash: false },
	])(
		"closing the run loses nothing when $interruption at any point",
		async ({ interruption, isCrash }) => {
			for (let operation = 1; ; operation++) {
				const answers: string[] = [];
				const errors: string[] = [];
				let operations = 0;
				let isClosing = false;
				let isInterrupted = false;
				const platform = createTestPlatform({
					suspendable,
					config: {
						hooks: {
							onRunComplete: failAfterAnswer(answers, async () => {
								await platform.send("second");
								isClosing = true;
								throw temporaryError();
							}),
							onRunError: async (_ctx, error) => {
								errors.push(error.message);
								await nextTurn();
							},
						},
					},
				});
				const interrupt = (): boolean => {
					if (
						isClosing &&
						!isInterrupted &&
						platform.executions.length === 1 &&
						++operations === operation
					) {
						isInterrupted = true;
						return true;
					}
					return false;
				};
				if (isCrash) {
					platform.hooks.crashAfterStateOperation = interrupt;
				} else {
					platform.hooks.beforeStateOperation = () => {
						if (interrupt()) {
							throw temporaryError();
						}
					};
				}
				await platform.send("first");
				await platform.settle();
				if (!isInterrupted) {
					expect(operation).toBeGreaterThan(5);
					return;
				}
				const label = `${interruption}, state operation ${String(operation)}`;
				expect(answers, label).toEqual(["Answer to first", "Answer to second"]);
				expect(errors.length, label).toBeGreaterThan(0);
				// Between the report and its note, a crash repeats the report.
				expect(errors.length, label).toBeLessThanOrEqual(isCrash ? 2 : 1);
				await expectIdle(platform);
			}
		},
	);

	test("starts the next message when the last step fails at any point", async () => {
		for (let operation = 1; ; operation++) {
			let operations = 0;
			let failures = 0;
			let isEnding = false;
			const platform = createTestPlatform({ suspendable });
			platform.beforeStep.set("check_queue", async () => {
				await platform.send("second");
				isEnding = true;
			});
			platform.hooks.beforeStateOperation = () => {
				// Both tries of the step fail, the second one right away.
				if (
					isEnding &&
					platform.executions.length === 1 &&
					failures < 2 &&
					(failures === 1 || ++operations === operation)
				) {
					failures++;
					throw temporaryError();
				}
			};
			await platform.send("first");
			await platform.settle();
			if (failures === 0) {
				expect(operation).toBeGreaterThan(5);
				return;
			}
			const label = `state operation ${String(operation)}`;
			expect(platform.answered(), label).toEqual([
				"Answer to first",
				"Answer to second",
			]);
			expect(platform.errors, label).toEqual([]);
			await expectIdle(platform);
		}
	});

	test("a claim that cannot be withdrawn at once does not block the queue", async () => {
		const platform = createTestPlatform({ suspendable });
		let failures = 0;
		platform.hooks.beforeStateOperation = (_operation, _key, update) => {
			const isWithdrawal =
				update?.$set === undefined &&
				Object.keys(update?.$unset ?? {}).some((key) =>
					key.startsWith("runs."),
				);
			if (isWithdrawal && failures === 0) {
				failures++;
				throw temporaryError();
			}
		};
		await platform.send("first");
		await platform.settle();
		await Promise.allSettled([platform.send("second"), platform.send("third")]);
		await platform.settle();
		await platform.send("fourth");
		expect(failures).toBe(1);
		await expectEachAnsweredOnce(platform, [
			"first",
			"second",
			"third",
			"fourth",
		]);
	});

	test("answers as usual when it cannot check for an earlier failure", async () => {
		const platform = createTestPlatform({ suspendable });
		platform.hooks.beforeStateOperation = (_operation, key) => {
			if (key.startsWith("agent:failed:")) {
				throw temporaryError();
			}
		};
		await platform.send("first");
		await expectEachAnsweredOnce(platform, ["first"]);
		expect(platform.errors).toEqual([]);
	});

	test("reports a failure once when the state does not answer either", async () => {
		const errors: string[] = [];
		let isDown = false;
		const platform = createTestPlatform({
			suspendable,
			model: (call) => {
				if (call.question === "first") {
					isDown = true;
					return Promise.reject(temporaryError());
				}
				return undefined;
			},
			config: {
				hooks: {
					onRunError: (_ctx, error) => {
						errors.push(error.message);
						return Promise.resolve();
					},
				},
			},
		});
		platform.hooks.beforeStateOperation = () => {
			if (isDown) {
				throw temporaryError();
			}
		};
		await platform.send("first");
		await platform.settle();
		expect(errors).toHaveLength(1);

		// The run could not be closed, so its lock has to run out first.
		isDown = false;
		await platform.send("second");
		await platform.settle();
		expect(platform.answered()).toEqual([]);
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + ACTIVE_RUN_LEASE_MS + 1);
		await platform.send("third");
		await platform.settle();
		vi.restoreAllMocks();
		expect(platform.answered()).toEqual([
			"Answer to second",
			"Answer to third",
		]);
		expect(errors).toHaveLength(1);
	});

	test("closes the run when the state answers again after a moment", async () => {
		let failures = 0;
		const platform = createTestPlatform({
			suspendable,
			model: failModelFor("first"),
		});
		platform.hooks.beforeStateOperation = () => {
			if (platform.modelCalls.length === 2 && failures < 2) {
				failures++;
				throw temporaryError();
			}
		};
		await platform.send("first");
		await platform.settle();
		expect(failures).toBe(2);
		expect(platform.errors).toEqual([temporaryError().message]);
		await expectSecondStillAnswered(platform);
	});
});

describe("the typing indicator", () => {
	/** A webhook sender delivers again after an error or without an answer. */
	async function deliverAsWebhook(platform: TestPlatform): Promise<boolean> {
		const deliver = async () =>
			await Promise.race([
				platform.send("first").then(
					() => true,
					() => false,
				),
				waitTurns(200).then(() => false),
			]);
		const isAccepted = await deliver();
		if (!isAccepted) {
			await deliver();
		}
		return isAccepted;
	}

	test.each([
		{
			indicator: "fails",
			sendTypingIndicator: () => Promise.reject(new Error("no connection")),
		},
		{
			indicator: "throws",
			sendTypingIndicator: () => {
				throw new Error("no connection");
			},
		},
		{
			indicator: "never answers",
			sendTypingIndicator: () => new Promise<void>(() => undefined),
		},
	])(
		"does not fail or hold up an accepted message when it $indicator",
		async ({ sendTypingIndicator }) => {
			const platform = createTestPlatform({ sendTypingIndicator });
			const isAccepted = await deliverAsWebhook(platform);
			await platform.settle();
			expect(platform.answered()).toEqual(["Answer to first"]);
			expect(isAccepted).toBe(true);
			expect(await platform.history()).toEqual(conversation("first"));
			await expectIdle(platform);
		},
	);

	test.each([
		{ context: "no context", value: undefined, fails: false },
		{ context: "no context", value: undefined, fails: true },
		{ context: "an empty context", value: {}, fails: false },
		{ context: "an empty context", value: {}, fails: true },
	])(
		"does not need a context: $context, indicator fails: $fails",
		async ({ value, fails }) => {
			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown) => {
				unhandled.push(reason);
			};
			process.on("unhandledRejection", onUnhandled);
			try {
				const shown: string[] = [];
				const platform = createTestPlatform({
					context: { value },
					sendTypingIndicator: async (chatId) => {
						shown.push(chatId);
						await nextTurn();
						if (fails) {
							throw new Error("no connection");
						}
					},
				});
				const isAccepted = await deliverAsWebhook(platform);
				await platform.settle();
				expect(platform.answered()).toEqual(["Answer to first"]);
				expect(isAccepted).toBe(true);
				expect(shown).toEqual(["chat-1"]);
				expect(unhandled).toEqual([]);
				await expectIdle(platform);
			} finally {
				process.off("unhandledRejection", onUnhandled);
			}
		},
	);

	test("is finished in the background", async () => {
		const shown: string[] = [];
		let finish = (): void => undefined;
		const platform = createTestPlatform({
			sendTypingIndicator: async (chatId) => {
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
				shown.push(chatId);
			},
		});
		await Promise.race([platform.send("first", "chat-7"), waitTurns(200)]);
		expect(platform.background).toHaveLength(1);
		expect(shown).toEqual([]);
		finish();
		await Promise.all(platform.background);
		expect(shown).toEqual(["chat-7"]);
		await platform.settle();
	});
});

describe("records and runs of an earlier version", () => {
	test("queued messages without an id are answered in order", async () => {
		const platform = createTestPlatform();
		const workspace = createDefaultWorkspace(USER, "chat-old", "http");
		workspace.queue = [
			{ text: "old one", timestamp: 1 },
			{ text: "old two", timestamp: 1 },
		];
		Object.assign(workspace, createActiveRunLock("run_1", 1000));
		await saveWorkspace(platform.state, workspace);

		await platform.send("new");
		await platform.settle();
		expect(await platform.history()).toEqual(
			conversation("old one", "old two", "new"),
		);
		expect(platform.answers.map((answer) => answer.chatId)).toEqual([
			"chat-old",
			"chat-old",
			"chat-1",
		]);
		await expectIdle(platform);
	});

	test("a lock that is still valid makes a new message wait", async () => {
		const platform = createTestPlatform();
		const workspace = createDefaultWorkspace(USER, "chat-1", "http");
		Object.assign(workspace, createActiveRunLock("run_1"));
		await saveWorkspace(platform.state, workspace);

		await platform.send("second");
		expect(platform.executions).toEqual([]);

		platform.start({
			input: {
				userId: USER,
				chatId: "chat-1",
				platform: "http",
				text: "first",
			},
			steps: {},
		});
		await platform.settle();
		expect(await platform.history()).toEqual(conversation("first", "second"));
		await expectIdle(platform);
	});

	test("a run that already loaded its workspace ends and starts the next one", async () => {
		const platform = createTestPlatform();
		const workspace = createDefaultWorkspace(USER, "chat-1", "http");
		workspace.messages = [{ role: "user", content: "first" }];
		Object.assign(workspace, createActiveRunLock("run_1"));
		await saveWorkspace(platform.state, workspace);
		await platform.send("second");

		platform.start({
			input: {
				userId: USER,
				chatId: "chat-1",
				platform: "http",
				text: "first",
			},
			steps: {
				load_workspace: workspace,
				refresh_run_lock_initial: null,
				build_prompt: "Base prompt.",
				refresh_run_lock_1: null,
			},
		});
		await platform.settle();
		expect(await platform.history()).toEqual(conversation("first", "second"));
		expect(platform.answered()).toEqual([
			"Answer to first",
			"Answer to second",
		]);
		await expectIdle(platform);
	});

	test("a workflow started without a lock waits for the active run", async () => {
		const platform = createTestPlatform({
			model: async ({ question }) => {
				if (question === "first") {
					platform.start({
						input: {
							userId: USER,
							chatId: "chat-1",
							platform: "http",
							text: "direct",
						},
						steps: {},
					});
					await waitTurns(200);
				}
				return undefined;
			},
		});
		await platform.send("first");
		await platform.settle();
		expect(platform.busy.most).toBe(1);
		expect(await platform.history()).toEqual(conversation("first", "direct"));
		await expectIdle(platform);
	});
});

test("commands keep a message that arrives while they work", async () => {
	const platform = createTestPlatform();
	await saveWorkspace(
		platform.state,
		createDefaultWorkspace(USER, "chat-1", "http"),
	);
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		await updateWorkspace(platform.state, USER, {
			$push: { queue: { text: "waiting", timestamp: 1 } },
		});
		return Response.json({ name: "docs", tools: [] });
	});
	let reply = "";
	const agent = createAgent({
		systemPrompt: "",
		handle: async (_request, _env, { commands }) => {
			reply = await commands.installMcp(USER, "chat-1", "http://mcp.test");
			return new Response("ok");
		},
	});
	await agent.fetch?.(
		new Request("http://agent.test/"),
		platform.env,
		{} as never,
	);
	expect(reply).toContain('Installed MCP server "docs"');
	const workspace = await platform.workspace();
	expect(workspace.queue).toHaveLength(1);
	expect(workspace.mcpServers.map((server) => server.name)).toEqual(["docs"]);
});
