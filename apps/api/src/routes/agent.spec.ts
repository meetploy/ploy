import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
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
) {
	const response = await app.request(`/agent/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			message: "question",
			organizationId: organization,
			conversationHistory,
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

	it("limits the rows and the size of what the tools return", async () => {
		await db.insert(tables.project).values(
			Array.from({ length: 60 }, (_, i) => ({
				name: `project ${i}`,
				organizationId,
				deploymentUrl: `${organizationId}-${path.length}-${i}`,
			})),
		);
		const [project] = await db
			.insert(tables.project)
			.values({
				name: "logs",
				organizationId,
				deploymentUrl: `${organizationId}-${path.length}-logs`,
			})
			.returning();
		const [deployment] = await db
			.insert(tables.deployment)
			.values({
				projectId: project.id,
				url: project.deploymentUrl,
				commitSha: "sha",
				branch: "main",
			})
			.returning();
		await db.insert(tables.buildLog).values(
			Array.from({ length: 60 }, () => ({
				deploymentId: deployment.id,
				message: "x".repeat(1_000),
			})),
		);
		await ask(path);
		const { list_projects: projects, get_deployment_logs: logs } =
			ai.streamText.mock.calls.at(-1)![0].tools;

		expect(
			await projects.execute({ organizationId, limit: 1_000 }),
		).toMatchObject({ projects: { length: 50 } });
		expect(
			await logs.execute({ deploymentId: deployment.id, limit: 1_000 }),
		).toMatchObject({ content: expect.any(String) as string });
		const next = await logs.execute({ deploymentId: deployment.id, limit: 1 });
		expect(next).toMatchObject({ content: "" });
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
