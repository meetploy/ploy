import { afterEach, describe, expect, test, vi } from "vitest";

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

import type { InternalToolContext } from "@/tools.js";
import type {
	AgentConfig,
	AgentRunInput,
	FeatureFlags,
	Messenger,
	PloyEnv,
	ToolDefinition,
	ToolCall,
	Workspace,
} from "@/types.js";
import type {
	Ai,
	FileStorageBinding,
	FileStorageKey,
	FileStorageObject,
	StateBinding,
	WorkflowContext,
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
