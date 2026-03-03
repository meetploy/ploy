import { describe, expect, test } from "vitest";

import { createStateManager } from "@/state-manager.js";
import { buildOpenAITools, executeTool, listAllToolNames } from "@/tools.js";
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
	FeatureFlags,
	Messenger,
	PloyEnv,
	ToolDefinition,
	Workspace,
} from "@/types.js";
import type { StateBinding } from "@meetploy/types";

// ── Mock StateBinding ──

function createMockStateBinding(): {
	binding: StateBinding;
	store: Map<string, string>;
} {
	const store = new Map<string, string>();
	return {
		store,
		binding: {
			get: (key: string) => Promise.resolve(store.get(key) ?? null),
			set: (key: string, value: string) => {
				store.set(key, value);
				return Promise.resolve();
			},
			delete: (key: string) => {
				store.delete(key);
				return Promise.resolve();
			},
			update: (key: string, operations) => {
				const raw = store.get(key);
				if (raw === undefined || raw === null) {
					return Promise.resolve();
				}
				// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
				const obj = JSON.parse(raw);
				for (const op of operations) {
					const pathParts = parseJsonPath(op.path);
					switch (op.op) {
						case "set":
							setNestedValue(obj, pathParts, op.value);
							break;
						case "remove":
							removeNestedValue(obj, pathParts);
							break;
						case "append": {
							const arr = getNestedValue(obj, pathParts);
							if (Array.isArray(arr)) {
								arr.push(op.value);
							}
							break;
						}
					}
				}
				store.set(key, JSON.stringify(obj));
				return Promise.resolve();
			},
		},
	};
}

// Helpers for mock update implementation
function parseJsonPath(path: string): (string | number)[] {
	// Parse "$.field.nested[0]" into ["field", "nested", 0]
	const stripped = path.startsWith("$.") ? path.slice(2) : path;
	const parts: (string | number)[] = [];
	for (const segment of stripped.split(".")) {
		const bracketMatch = segment.match(/^(.+?)\[(\d+)\]$/);
		if (bracketMatch) {
			parts.push(bracketMatch[1]);
			parts.push(Number(bracketMatch[2]));
		} else {
			parts.push(segment);
		}
	}
	return parts;
}

function getNestedValue(
	obj: Record<string, unknown>,
	parts: (string | number)[],
): unknown {
	let current: unknown = obj;
	for (const p of parts) {
		if (current === null || current === undefined) {
			return undefined;
		}
		current = (current as Record<string | number, unknown>)[p];
	}
	return current;
}

function setNestedValue(
	obj: Record<string, unknown>,
	parts: (string | number)[],
	value: unknown,
): void {
	let current: unknown = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		current = (current as Record<string | number, unknown>)[parts[i]];
	}
	(current as Record<string | number, unknown>)[parts[parts.length - 1]] =
		value;
}

function removeNestedValue(
	obj: Record<string, unknown>,
	parts: (string | number)[],
): void {
	let current: unknown = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		current = (current as Record<string | number, unknown>)[parts[i]];
	}
	const last = parts[parts.length - 1];
	if (Array.isArray(current) && typeof last === "number") {
		current.splice(last, 1);
	} else {
		const map = current as
			| Map<string | number, unknown>
			| Record<string | number, unknown>;
		if (map instanceof Map) {
			map.delete(last);
		} else {
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete (current as Record<string | number, unknown>)[last];
		}
	}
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

		const ws = createDefaultWorkspace("u1", "c1", "http");
		await saveWorkspace(state, ws);
		expect(await loadWorkspace(state, "u1")).not.toBeNull();

		await deleteWorkspace(state, "u1");
		expect(await loadWorkspace(state, "u1")).toBeNull();
	});

	test("buildMemoryBlock returns empty string with no memories", () => {
		const ws = createDefaultWorkspace("u1", "c1", "http");
		expect(buildMemoryBlock(ws)).toBe("");
	});

	test("updateWorkspace applies set operation", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		await saveWorkspace(state, ws);

		await updateWorkspace(state, "u1", [
			{ op: "set", path: "$.activeRunId", value: "run_123" },
		]);

		const loaded = await loadWorkspace(state, "u1");
		expect(loaded?.activeRunId).toBe("run_123");
	});

	test("updateWorkspace applies append operation", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		await saveWorkspace(state, ws);

		await updateWorkspace(state, "u1", [
			{
				op: "append",
				path: "$.queue",
				value: { text: "hello", timestamp: 1000 },
			},
		]);

		const loaded = await loadWorkspace(state, "u1");
		expect(loaded?.queue).toHaveLength(1);
		expect(loaded?.queue[0].text).toBe("hello");
	});

	test("updateWorkspace applies remove operation", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		ws.queue.push({ text: "first", timestamp: 1000 });
		ws.queue.push({ text: "second", timestamp: 2000 });
		await saveWorkspace(state, ws);

		await updateWorkspace(state, "u1", [{ op: "remove", path: "$.queue[0]" }]);

		const loaded = await loadWorkspace(state, "u1");
		expect(loaded?.queue).toHaveLength(1);
		expect(loaded?.queue[0].text).toBe("second");
	});

	test("updateWorkspace applies multiple operations atomically", async () => {
		const { binding } = createMockStateBinding();
		const state = createStateManager(binding);

		const ws = createDefaultWorkspace("u1", "c1", "http");
		await saveWorkspace(state, ws);

		await updateWorkspace(state, "u1", [
			{ op: "set", path: "$.activeRunId", value: "run_456" },
			{ op: "set", path: "$.chatId", value: "new_chat" },
			{ op: "set", path: "$.platform", value: "slack" },
		]);

		const loaded = await loadWorkspace(state, "u1");
		expect(loaded?.activeRunId).toBe("run_456");
		expect(loaded?.chatId).toBe("new_chat");
		expect(loaded?.platform).toBe("slack");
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
			PLOY_AI_URL: "http://localhost",
			PLOY_AI_TOKEN: "test-token",
			STATE: binding,
			FILES: {
				put: () => Promise.resolve(),
				get: () => Promise.resolve(null),
				delete: () => Promise.resolve(),
			} as unknown as PloyEnv["FILES"],
			AGENT_WORKFLOW: {
				trigger: () => Promise.resolve(),
			} as unknown as PloyEnv["AGENT_WORKFLOW"],
			SCHEDULER: {
				set: () => Promise.resolve(),
			} as unknown as PloyEnv["SCHEDULER"],
			vars: {},
		};
	}

	function createToolContext(workspace?: Workspace): InternalToolContext {
		const mockEnv = createMockEnv();
		const state = createStateManager(mockEnv.STATE);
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
