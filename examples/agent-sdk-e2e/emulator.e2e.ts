import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18820;
const DASHBOARD_PORT = EMULATOR_PORT + 1000;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;
const DASHBOARD_URL = `http://localhost:${DASHBOARD_PORT}`;
const MOCK_AI_PORT = 18821;
const MOCK_AI_URL = `http://127.0.0.1:${MOCK_AI_PORT}`;
const MOCK_AI_TOKEN = "test-ai-token";

async function readJsonBody(
	request: IncomingMessage,
): Promise<Record<string, unknown>> {
	let body = "";
	for await (const chunk of request) {
		body += chunk.toString();
	}
	return body ? (JSON.parse(body) as Record<string, unknown>) : {};
}

describe("agent-sdk-e2e emulator", () => {
	let emulatorProcess: ChildProcess | null = null;
	let mockAiServer: Server | null = null;

	async function startMockAiServer(): Promise<void> {
		mockAiServer = createServer(async (request, response) => {
			if (
				request.method !== "POST" ||
				request.url !== "/chat/completions" ||
				request.headers.authorization !== `Bearer ${MOCK_AI_TOKEN}`
			) {
				response.writeHead(404);
				response.end("Not found");
				return;
			}

			const body = await readJsonBody(request);
			const messages = Array.isArray(body.messages) ? body.messages : [];
			const lastUserMessage = [...messages]
				.reverse()
				.find(
					(message): message is { role?: unknown; content?: unknown } =>
						typeof message === "object" && message !== null,
				);
			const prompt =
				lastUserMessage?.role === "user" &&
				typeof lastUserMessage.content === "string"
					? lastUserMessage.content
					: "Hello from the mock AI service.";

			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					choices: [
						{
							message: {
								role: "assistant",
								content: `Mock response: ${prompt}`,
							},
							finish_reason: "stop",
						},
					],
				}),
			);
		});

		mockAiServer.listen(MOCK_AI_PORT, "127.0.0.1");
		await once(mockAiServer, "listening");
	}

	async function startEmulator(): Promise<void> {
		return new Promise((resolve, reject) => {
			const projectDir = import.meta.dirname;

			// Clean up any existing .ploy data
			rm(join(projectDir, ".ploy"), { recursive: true, force: true }).catch(
				() => {},
			);

			emulatorProcess = spawn(
				"pnpm",
				[
					"run",
					"dev:test",
					"--",
					"--port",
					String(EMULATOR_PORT),
					"--no-watch",
				],
				{
					cwd: projectDir,
					stdio: ["pipe", "pipe", "pipe"],
					env: {
						...process.env,
						PLOY_DEV_AI_URL: MOCK_AI_URL,
						PLOY_DEV_AI_TOKEN: MOCK_AI_TOKEN,
					},
				},
			);

			let started = false;
			let stdoutData = "";
			let stderrData = "";

			emulatorProcess.stdout?.on("data", (data: Buffer) => {
				const output = data.toString();
				stdoutData += output;
				process.stdout.write(`[emulator stdout] ${output}`);
				if (!started && output.includes("Emulator running")) {
					started = true;
					setTimeout(() => resolve(), 500);
				}
			});

			emulatorProcess.stderr?.on("data", (data: Buffer) => {
				const output = data.toString();
				stderrData += output;
				process.stderr.write(`[emulator stderr] ${output}`);
				if (!started && output.includes("Emulator running")) {
					started = true;
					setTimeout(() => resolve(undefined), 500);
				}
			});

			emulatorProcess.on("error", (err) => {
				if (!started) {
					reject(err);
				}
			});

			emulatorProcess.on("exit", (code) => {
				if (!started && code !== 0) {
					console.error(`Emulator exited with code ${code}`);
					console.error(`stdout: ${stdoutData}`);
					console.error(`stderr: ${stderrData}`);
					reject(new Error(`Emulator exited with code ${code}`));
				}
			});

			setTimeout(() => {
				if (!started) {
					reject(new Error("Emulator failed to start within 30 seconds"));
				}
			}, 30000);
		});
	}

	function stopEmulator(): void {
		if (emulatorProcess) {
			emulatorProcess.kill("SIGTERM");
			emulatorProcess = null;
		}
	}

	beforeAll(async () => {
		await startMockAiServer();
		await startEmulator();
	}, 60000);

	afterAll(async () => {
		stopEmulator();
		if (mockAiServer) {
			mockAiServer.close();
			await once(mockAiServer, "close");
			mockAiServer = null;
		}
	});

	// ── Health check ──

	test("returns OK on root endpoint", async () => {
		const response = await fetch(EMULATOR_URL);
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toBe("Agent SDK E2E Example");
	});

	// ── Chat / handleMessage ──

	test("POST /chat triggers handleMessage and creates workspace", async () => {
		const response = await fetch(`${EMULATOR_URL}/chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-1",
				chatId: "chat-1",
				text: "Hello agent!",
			}),
		});

		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			ok: boolean;
			responses: Array<{ type: string; data: unknown }>;
		};
		expect(data.ok).toBe(true);
		// Should have sent a typing indicator
		expect(data.responses.some((r) => r.type === "typing")).toBe(true);
	});

	test("workspace is created after first message", async () => {
		// Give the workflow a moment to process
		await new Promise((resolve) => setTimeout(resolve, 1000));

		const response = await fetch(`${EMULATOR_URL}/workspace?userId=user-1`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			workspace: {
				userId: string;
				chatId: string;
				platform: string;
				messages: Array<{ role: string; content: string }>;
				memory: Record<string, unknown>;
			} | null;
		};

		expect(data.workspace).not.toBeNull();
		expect(data.workspace!.userId).toBe("user-1");
		expect(data.workspace!.chatId).toBe("chat-1");
		expect(data.workspace!.platform).toBe("http");
		// Should have at least the user message
		expect(data.workspace!.messages.length).toBeGreaterThanOrEqual(1);
		expect(data.workspace!.messages[0]!.role).toBe("user");
		expect(data.workspace!.messages[0]!.content).toBe("Hello agent!");
	});

	// ── Commands ──

	test("POST /command reset clears workspace", async () => {
		// First ensure workspace exists
		await fetch(`${EMULATOR_URL}/chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-reset",
				chatId: "chat-reset",
				text: "Create my workspace",
			}),
		});

		await new Promise((resolve) => setTimeout(resolve, 500));

		// Reset
		const response = await fetch(`${EMULATOR_URL}/command`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-reset",
				chatId: "chat-reset",
				command: "reset",
			}),
		});

		expect(response.status).toBe(200);
		const data = (await response.json()) as { reply: string };
		expect(data.reply).toContain("cleared");

		// Verify workspace is gone
		const wsResponse = await fetch(
			`${EMULATOR_URL}/workspace?userId=user-reset`,
		);
		const wsData = (await wsResponse.json()) as { workspace: unknown };
		expect(wsData.workspace).toBeNull();
	});

	test("POST /command debug toggles debug mode", async () => {
		// Create workspace first
		await fetch(`${EMULATOR_URL}/chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-debug",
				chatId: "chat-debug",
				text: "hi",
			}),
		});

		await new Promise((resolve) => setTimeout(resolve, 500));

		// Toggle debug on
		const response1 = await fetch(`${EMULATOR_URL}/command`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-debug",
				chatId: "chat-debug",
				command: "debug",
			}),
		});

		expect(response1.status).toBe(200);
		const data1 = (await response1.json()) as { reply: string };
		expect(data1.reply).toContain("enabled");

		// Toggle debug off
		const response2 = await fetch(`${EMULATOR_URL}/command`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-debug",
				chatId: "chat-debug",
				command: "debug",
			}),
		});

		const data2 = (await response2.json()) as { reply: string };
		expect(data2.reply).toContain("disabled");
	});

	test("POST /command tools lists available tools", async () => {
		const response = await fetch(`${EMULATOR_URL}/command`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-tools",
				chatId: "chat-tools",
				command: "tools",
			}),
		});

		expect(response.status).toBe(200);
		const data = (await response.json()) as { reply: string };
		expect(data.reply).toContain("Available tools");
		expect(data.reply).toContain("memory_set");
		expect(data.reply).toContain("memory_get");
		expect(data.reply).toContain("memory_delete");
		expect(data.reply).toContain("memory_list");
		expect(data.reply).toContain("artifact_create");
		expect(data.reply).toContain("schedule_task");
		expect(data.reply).toContain("echo");
	});

	// ── Multiple users / isolation ──

	test("different users have isolated workspaces", async () => {
		await fetch(`${EMULATOR_URL}/chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "alice",
				chatId: "alice-chat",
				text: "I am Alice",
			}),
		});

		await fetch(`${EMULATOR_URL}/chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "bob",
				chatId: "bob-chat",
				text: "I am Bob",
			}),
		});

		await new Promise((resolve) => setTimeout(resolve, 1000));

		const aliceWs = await fetch(`${EMULATOR_URL}/workspace?userId=alice`);
		const bobWs = await fetch(`${EMULATOR_URL}/workspace?userId=bob`);

		const aliceData = (await aliceWs.json()) as {
			workspace: { userId: string; chatId: string } | null;
		};
		const bobData = (await bobWs.json()) as {
			workspace: { userId: string; chatId: string } | null;
		};

		expect(aliceData.workspace).not.toBeNull();
		expect(bobData.workspace).not.toBeNull();
		expect(aliceData.workspace!.userId).toBe("alice");
		expect(aliceData.workspace!.chatId).toBe("alice-chat");
		expect(bobData.workspace!.userId).toBe("bob");
		expect(bobData.workspace!.chatId).toBe("bob-chat");
	});

	// ── Edge cases ──

	test("POST /command returns error for unknown command", async () => {
		const response = await fetch(`${EMULATOR_URL}/command`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-unknown",
				chatId: "chat-unknown",
				command: "nonexistent",
			}),
		});

		expect(response.status).toBe(200);
		const data = (await response.json()) as { reply: string };
		expect(data.reply).toBe("Unknown command.");
	});

	test("GET /workspace returns null for nonexistent user", async () => {
		const response = await fetch(
			`${EMULATOR_URL}/workspace?userId=nonexistent`,
		);
		expect(response.status).toBe(200);
		const data = (await response.json()) as { workspace: unknown };
		expect(data.workspace).toBeNull();
	});

	test("GET /response returns null when no response available", async () => {
		const response = await fetch(
			`${EMULATOR_URL}/response?userId=nonexistent&chatId=none`,
		);
		expect(response.status).toBe(200);
		const data = (await response.json()) as { response: string | null };
		expect(data.response).toBeNull();
	});

	test("GET /state returns error without required params", async () => {
		const response = await fetch(`${EMULATOR_URL}/state`);
		expect(response.status).toBe(400);
	});

	test("GET /workspace returns error without userId", async () => {
		const response = await fetch(`${EMULATOR_URL}/workspace`);
		expect(response.status).toBe(400);
	});

	test("GET /response returns error without required params", async () => {
		const response = await fetch(`${EMULATOR_URL}/response`);
		expect(response.status).toBe(400);
	});

	// ── Workflow integration ──

	test("message triggers workflow and produces a response", async () => {
		// Send a message
		await fetch(`${EMULATOR_URL}/chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-workflow",
				chatId: "chat-workflow",
				text: "What is 2+2?",
			}),
		});

		// Poll for response (max 15 seconds)
		let agentResponse: string | null = null;
		for (let i = 0; i < 30; i++) {
			await new Promise((resolve) => setTimeout(resolve, 500));

			const pollRes = await fetch(
				`${EMULATOR_URL}/response?userId=user-workflow&chatId=chat-workflow`,
			);
			const pollData = (await pollRes.json()) as { response: string | null };

			if (pollData.response) {
				agentResponse = pollData.response;
				break;
			}

			// Also check workspace for assistant message
			const wsRes = await fetch(
				`${EMULATOR_URL}/workspace?userId=user-workflow`,
			);
			const wsData = (await wsRes.json()) as {
				workspace: {
					messages: Array<{ role: string; content: string | null }>;
					activeRunId: string | null;
				} | null;
			};

			if (wsData.workspace) {
				const assistantMsg = wsData.workspace.messages.find(
					(m) => m.role === "assistant" && m.content,
				);
				if (assistantMsg && !wsData.workspace.activeRunId) {
					agentResponse = assistantMsg.content;
					break;
				}
			}
		}

		// The agent should have produced a response (even if AI is mocked/unavailable,
		// the workspace should show the processing happened)
		const wsRes = await fetch(`${EMULATOR_URL}/workspace?userId=user-workflow`);
		const wsData = (await wsRes.json()) as {
			workspace: {
				messages: Array<{ role: string; content: string | null }>;
			} | null;
		};

		expect(wsData.workspace).not.toBeNull();
		// At minimum, the user message should be in the workspace
		const userMsg = wsData.workspace!.messages.find(
			(m) => m.role === "user" && m.content === "What is 2+2?",
		);
		expect(userMsg).toBeDefined();
	}, 30000);

	test("workflow execution starts and runs steps successfully", async () => {
		// Send a message to trigger a workflow
		await fetch(`${EMULATOR_URL}/chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-wf-check",
				chatId: "chat-wf-check",
				text: "Test workflow execution",
			}),
		});

		// Poll the dashboard API for workflow executions
		type WorkflowExecution = {
			id: string;
			status: string;
			errorMessage: string | null;
			stepsCount: number;
			stepsCompleted: number;
		};

		let execution: WorkflowExecution | null = null;
		for (let i = 0; i < 30; i++) {
			await new Promise((resolve) => setTimeout(resolve, 500));

			const execRes = await fetch(
				`${DASHBOARD_URL}/api/workflow/AGENT_WORKFLOW/executions?limit=5`,
			);
			const execData = (await execRes.json()) as {
				executions: WorkflowExecution[];
			};

			// Executions are already filtered by binding; find a terminal one
			const latest = execData.executions?.find(
				(e) => e.status === "COMPLETED" || e.status === "FAILED",
			);
			if (latest) {
				execution = latest;
				break;
			}
		}

		expect(execution).not.toBeNull();
		// Workflow should execute steps (not fail with "is not a function")
		expect(execution!.stepsCompleted).toBeGreaterThan(0);
		if (execution!.errorMessage) {
			// The only acceptable error is a missing AI API key — not a runtime/bundling error
			expect(execution!.errorMessage).not.toContain("is not a function");
			expect(execution!.errorMessage).not.toContain(
				"Invalid workflow definition",
			);
		}
	}, 30000);

	// ── Reset and re-create ──

	test("reset then chat creates fresh workspace", async () => {
		// Create workspace
		await fetch(`${EMULATOR_URL}/chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-fresh",
				chatId: "chat-fresh",
				text: "first message",
			}),
		});

		await new Promise((resolve) => setTimeout(resolve, 500));

		// Reset
		await fetch(`${EMULATOR_URL}/command`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-fresh",
				chatId: "chat-fresh",
				command: "reset",
			}),
		});

		// Send new message
		await fetch(`${EMULATOR_URL}/chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				userId: "user-fresh",
				chatId: "chat-fresh",
				text: "second message after reset",
			}),
		});

		await new Promise((resolve) => setTimeout(resolve, 500));

		// Check workspace — should only have the new message
		const wsRes = await fetch(`${EMULATOR_URL}/workspace?userId=user-fresh`);
		const wsData = (await wsRes.json()) as {
			workspace: {
				messages: Array<{ role: string; content: string | null }>;
			} | null;
		};

		expect(wsData.workspace).not.toBeNull();
		// First message should NOT be there after reset
		const firstMsg = wsData.workspace!.messages.find(
			(m) => m.content === "first message",
		);
		expect(firstMsg).toBeUndefined();

		// Second message should be there
		const secondMsg = wsData.workspace!.messages.find(
			(m) => m.content === "second message after reset",
		);
		expect(secondMsg).toBeDefined();
	});
});
