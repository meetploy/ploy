import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { HTTPException } from "hono/http-exception";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { redisClient } from "@meetploy/cache";
import { db, eq, OrganizationRole, tables } from "@meetploy/db";

import { agent } from "./agent.js";

import type { ServerTypes } from "@/vars.js";
import type * as Mcp from "@meetploy/mcp";
import type * as Ai from "ai";

type StreamPart =
	Awaited<
		ReturnType<MockLanguageModelV3["doStream"]>
	>["stream"] extends ReadableStream<infer Part>
		? Part
		: never;

type RunTool = (args: object) => Promise<unknown>;

interface StreamOptions {
	messages: { content: string }[];
	tools: Record<string, { execute: RunTool }>;
}

interface ModelMessage {
	role: string;
	content: string;
}

const ai = vi.hoisted(() => ({
	streamText: vi.fn((_options: StreamOptions) => ({
		text: Promise.resolve("answer"),
		usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }),
		totalUsage: Promise.resolve({ inputTokens: 30, outputTokens: 3 }),
	})),
}));
vi.mock("ai", async (original) => ({
	...(await original<object>()),
	streamText: ai.streamText,
}));

const mcp = vi.hoisted(() => ({ createDeployment: vi.fn() }));
vi.mock("@meetploy/mcp", async (original) => {
	const actual = await original<typeof Mcp>();
	return {
		...actual,
		createMcpTools: (context: Parameters<typeof actual.createMcpTools>[0]) => ({
			...actual.createMcpTools(context),
			createDeployment: mcp.createDeployment,
		}),
	};
});

const key = randomUUID().slice(0, 8);
const users = Array.from({ length: 6 }, (_, i) => `agent-user-${i}-${key}`);
const organizationId = `agent-org-${key}`;
let userId = users[0];

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: userId } as ServerTypes["Variables"]["user"]);
	await next();
});
app.route("/agent", agent);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

async function ask(
	path: "chat" | "chat/stream",
	conversationHistory: ModelMessage[] = [],
	organization = organizationId,
	fields: Record<string, string> = {},
) {
	const response = await app.request(`/agent/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			message: "question",
			organizationId: organization,
			conversationHistory,
			...fields,
		}),
	});
	return { status: response.status, body: await response.text() };
}

async function askTimes(count: number) {
	const statuses = [];
	for (let i = 0; i < count; i++) {
		statuses.push((await ask("chat")).status);
	}
	return statuses.filter((status) => status === 200).length;
}

async function clearCounters() {
	const keys = await redisClient.keys(`assistant:*${key}`);
	if (keys.length > 0) {
		await redisClient.del(...keys);
	}
}

const sentMessages = () =>
	ai.streamText.mock.calls.at(-1)?.[0].messages as ModelMessage[];

describe.each(["chat", "chat/stream"] as const)("assistant %s", (path) => {
	beforeAll(async () => {
		vi.stubEnv("LLM_GATEWAY_API_KEY", "key");
		await db
			.insert(tables.user)
			.values(
				users.map((id) => ({ id, name: id, email: `${id}@example.com` })),
			);
		await db
			.insert(tables.organization)
			.values({ id: organizationId, name: "Agent" });
		await db.insert(tables.userOrganization).values(
			users.map((id) => ({
				userId: id,
				organizationId,
				role: OrganizationRole.DEVELOPER,
			})),
		);
	});

	beforeEach(async () => {
		userId = users[0];
		ai.streamText.mockClear();
		await clearCounters();
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		await clearCounters();
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		for (const id of users) {
			await db.delete(tables.user).where(eq(tables.user.id, id));
		}
	});

	it("sends a short conversation as it is", async () => {
		const history = [
			{ role: "user", content: "first" },
			{ role: "assistant", content: "second" },
		];

		expect((await ask(path, history)).status).toBe(200);

		expect(sentMessages()).toEqual([
			...history,
			{ role: "user", content: "question" },
		]);
	});

	it("sends the latest messages of a long conversation", async () => {
		const history = Array.from({ length: 50 }, (_, i) => ({
			role: i % 2 ? "assistant" : "user",
			content: `message ${i}`,
		}));

		expect((await ask(path, history)).status).toBe(200);

		expect(sentMessages()).toEqual([
			...history.slice(-20),
			{ role: "user", content: "question" },
		]);
	});

	it("keeps the conversation within a fixed size", async () => {
		const history = ["a", "b", "c"].map((letter) => ({
			role: "assistant",
			content: letter.repeat(10_000),
		}));

		expect((await ask(path, history)).status).toBe(200);

		expect(sentMessages().map(({ content }) => content)).toEqual([
			"a".repeat(4_000),
			"b".repeat(10_000),
			"c".repeat(10_000),
			"question",
		]);
	});

	it.each(["message", "organizationId", "projectId", "currentPath"])(
		"refuses a NUL character in %s",
		async (field) => {
			const refused = await ask(path, [], organizationId, {
				[field]: "a\u0000b",
			});

			expect(refused.status).toBe(400);
			expect(JSON.parse(refused.body)).toEqual({
				message: `${field} contains a NUL character, which is not supported. Remove it and try again.`,
			});
			expect(ai.streamText).not.toHaveBeenCalled();
			expect(await redisClient.keys(`assistant:*${key}`)).toEqual([]);
		},
	);

	it("leaves NUL characters out of the conversation", async () => {
		const history = [{ role: "user", content: "a\u0000b\u0000" }];

		expect((await ask(path, history)).status).toBe(200);

		expect(sentMessages()).toEqual([
			{ role: "user", content: "ab" },
			{ role: "user", content: "question" },
		]);
	});

	it.each(["message", "organizationId", "projectId", "currentPath"])(
		"refuses a NUL character in %s",
		async (field) => {
			const refused = await ask(path, [], organizationId, {
				[field]: "a\0b",
			});

			expect(refused.status).toBe(400);
			expect(JSON.parse(refused.body)).toEqual({
				message: `${field} contains a NUL character, which is not supported. Remove it and try again.`,
			});
			expect(ai.streamText).not.toHaveBeenCalled();
			expect(await redisClient.keys(`assistant:*${key}`)).toEqual([]);
		},
	);

	it("leaves NUL characters out of the conversation", async () => {
		expect(
			(await ask(path, [{ role: "user", content: "a\0b\0" }])).status,
		).toBe(200);

		expect(sentMessages()).toEqual([
			{ role: "user", content: "ab" },
			{ role: "user", content: "question" },
		]);
	});

	it("limits the questions of a user and says when to continue", async () => {
		expect(await askTimes(20)).toBe(20);
		ai.streamText.mockClear();

		const limited = await ask(path);
		expect(limited.status).toBe(429);
		expect(limited.body).toMatch(/You have reached .* Try again in 10 minutes/);
		expect(ai.streamText).not.toHaveBeenCalled();

		userId = users[1];
		expect((await ask(path)).status).toBe(200);
	});

	it("limits the questions of an organization", async () => {
		let answered = 0;
		for (const id of users.slice(0, 5)) {
			userId = id;
			answered += await askTimes(15);
		}
		expect(answered).toBe(60);

		userId = users[5];
		const limited = await ask(path);
		expect(limited.status).toBe(429);
		expect(limited.body).toContain("Your organization has reached");
	});

	it.each([
		["user", 200, "You have reached"],
		["organization", 1000, "Your organization has reached"],
	] as const)(
		"limits the questions of a %s per day",
		async (scope, limit, message) => {
			const id = scope === "user" ? userId : organizationId;
			await redisClient.set(
				`assistant:${scope}:86400:${id}`,
				limit - 1,
				"EX",
				7200,
			);

			expect((await ask(path)).status).toBe(200);
			const limited = await ask(path);
			expect(limited.status).toBe(429);
			expect(limited.body).toContain(message);
			expect(limited.body).toContain("Try again in 2 hours");
		},
	);

	it("cuts a message without splitting a character", async () => {
		const history = [
			{ role: "user", content: `a${"😀".repeat(1_000)}` },
			{ role: "assistant", content: "b".repeat(23_000) },
		];

		expect((await ask(path, history)).status).toBe(200);

		const [{ content }] = sentMessages();
		expect(content).toBe(`a${"😀".repeat(499)}`);
	});

	describe("tools", () => {
		let deploymentId: string;

		const addLogs = async (count: number, length: number) => {
			await db.insert(tables.buildLog).values(
				Array.from({ length: count }, () => ({
					deploymentId,
					message: "x".repeat(length),
				})),
			);
		};

		/** Asks a question for which the model calls these tools in turn. */
		const callTools = async (
			...calls: [name: string, args: Record<string, unknown>][]
		) => {
			const original = await vi.importActual<typeof Ai>("ai");
			const steps: StreamPart[][] = [
				...calls.map(([toolName, args], i): StreamPart[] => [
					{
						type: "tool-call",
						toolCallId: `call-${i}`,
						toolName,
						input: JSON.stringify(args),
					},
				]),
				[
					{ type: "text-start", id: "text" },
					{ type: "text-delta", id: "text", delta: "answer" },
					{ type: "text-end", id: "text" },
				],
			];
			const model: MockLanguageModelV3 = new MockLanguageModelV3({
				doStream: () => {
					const step = model.doStreamCalls.length - 1;
					return Promise.resolve({
						stream: simulateReadableStream<StreamPart>({
							chunks: [
								...steps[step],
								{
									type: "finish",
									finishReason: {
										unified: step < calls.length ? "tool-calls" : "stop",
										raw: undefined,
									},
									usage: {
										inputTokens: {
											total: 1,
											noCache: 1,
											cacheRead: 0,
											cacheWrite: 0,
										},
										outputTokens: { total: 1, text: 1, reasoning: 0 },
									},
								},
							],
						}),
					});
				},
			});
			ai.streamText.mockImplementationOnce(
				(options) =>
					original.streamText({ ...options, model } as never) as never,
			);

			const { status, body } = await ask(path);

			expect(status).toBe(200);
			const shown =
				path === "chat"
					? (JSON.parse(body) as { toolCalls: { result?: object }[] }).toolCalls
					: body
							.split("\n\n")
							.filter((event) => event.includes("event: tool_call"))
							.map(
								(event) =>
									JSON.parse(event.slice(event.indexOf("{"))) as {
										result?: object;
									},
							);
			const outputs = model.doStreamCalls[calls.length].prompt
				.filter((message) => message.role === "tool")
				.flatMap(({ content }) => content)
				.filter((part) => part.type === "tool-result")
				.map((part) => {
					if (!("value" in part.output)) {
						throw new Error("No tool result");
					}
					const { value } = part.output;
					return {
						result: value as Record<string, unknown>,
						text: typeof value === "string" ? value : JSON.stringify(value),
					};
				});
			return { shown: shown.map(({ result }) => result), outputs };
		};

		beforeEach(async () => {
			await db
				.delete(tables.project)
				.where(eq(tables.project.organizationId, organizationId));
			const projects = await db
				.insert(tables.project)
				.values(
					Array.from({ length: 60 }, (_, i) => ({
						name: `project ${i}`,
						organizationId,
						deploymentUrl: `${organizationId}-${i}`,
					})),
				)
				.returning();
			const [deployment] = await db
				.insert(tables.deployment)
				.values({
					projectId: projects[0].id,
					url: projects[0].deploymentUrl,
					commitSha: "sha",
					branch: "main",
				})
				.returning();
			deploymentId = deployment.id;
		});

		it("return their result to the model and the dashboard", async () => {
			const { shown, outputs } = await callTools([
				"list_projects",
				{ organizationId, limit: 3 },
			]);

			expect(outputs[0].result).toMatchObject({ total: 3 });
			expect(outputs[0].result).not.toHaveProperty("note");
			expect(shown).toEqual([outputs[0].result]);
		});

		it("return 1 to 50 rows and say when there can be more", async () => {
			const { shown, outputs } = await callTools(
				["list_projects", { organizationId, limit: 100 }],
				["list_projects", { organizationId, limit: -1 }],
				["list_projects", { organizationId, limit: 1.5 }],
			);

			expect(outputs.map(({ result }) => result)).toMatchObject([
				{
					projects: { length: 50 },
					total: 50,
					note: expect.stringContaining("at most 50 rows") as string,
				},
				{ total: 1 },
				{ total: 2 },
			]);
			expect(shown[0]).toMatchObject({ total: 50 });
		});

		it("send a result that was cut to the model only", async () => {
			await addLogs(20, 4_000);

			const { shown, outputs } = await callTools(
				["get_deployment_logs", { deploymentId }],
				["list_deployments", { organizationId }],
			);

			expect(shown).toEqual([undefined, undefined]);
			expect(outputs.map(({ result }) => result)).toMatchObject([
				{
					note: expect.stringContaining("result was cut") as string,
					content: expect.stringContaining("xxx") as string,
				},
				{ note: expect.stringContaining("result was cut") as string },
			]);
			expect(
				outputs.reduce((sum, { text }) => sum + text.length, 0),
			).toBeLessThan(65_000);
		});

		it("return a short error", async () => {
			vi.spyOn(db.query.deployment, "findFirst")
				.mockRejectedValueOnce(new Error("e".repeat(100_000)))
				.mockRejectedValueOnce(new Error("Not\u0000 found"));
			const failing: [string, Record<string, unknown>] = [
				"get_deployment_logs",
				{ deploymentId },
			];

			const { shown, outputs } = await callTools(failing, failing);

			expect(outputs.map(({ text }) => text)).toEqual([
				"e".repeat(500),
				"Not found",
			]);
			expect(shown).toEqual([undefined, undefined]);
		});

		it("return no more error text than the size allows", async () => {
			await addLogs(20, 4_000);

			const { outputs } = await callTools(
				["get_deployment_logs", { deploymentId }],
				["get_deployment_logs", { deploymentId: "another" }],
			);

			expect(outputs[1].text).toBe("The tool failed.");
		});

		it("always say what became of a new deployment", async () => {
			await addLogs(20, 4_000);
			const deployment = {
				id: "d".repeat(20),
				commitSha: "c".repeat(64),
				branch: "main",
				commitMessage: "m".repeat(100_000),
				status: "pending",
				url: `${"u".repeat(54)}--1234567`,
			};
			const result = {
				success: true,
				deployment,
				resolvedFrom: { inputRef: "main", refType: "branch" },
			};
			mcp.createDeployment.mockResolvedValueOnce(result);
			const created = {
				...result,
				deployment: { ...deployment, commitMessage: "m".repeat(500) },
			};

			const { shown, outputs } = await callTools(
				["get_deployment_logs", { deploymentId }],
				["create_deployment", { projectId: "project", ref: "main" }],
			);

			expect(outputs[1].result).toEqual(created);
			expect(shown).toEqual([undefined, created]);
		});
	});

	it("stores the tokens of all steps", async () => {
		await db
			.delete(tables.internalUsageLog)
			.where(eq(tables.internalUsageLog.organizationId, organizationId));

		await ask(path);

		expect(
			await db.query.internalUsageLog.findMany({ where: { organizationId } }),
		).toMatchObject([{ inputTokens: 30, outputTokens: 3, price: null }]);
	});

	it("does not count questions for another organization", async () => {
		expect((await ask(path, [], "another")).status).toBe(403);
		expect(await redisClient.keys(`assistant:*${key}`)).toEqual([]);
	});

	it("waits until questions can be counted", async () => {
		vi.spyOn(redisClient, "multi").mockImplementationOnce(() => {
			throw new Error("unavailable");
		});

		expect((await ask(path)).status).toBe(503);
		expect(ai.streamText).not.toHaveBeenCalled();
	});
});
