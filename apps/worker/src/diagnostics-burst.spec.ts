import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:net";

import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";

import { db, inArray, pool, sql, tables } from "@meetploy/db";

import { startDiagnostics, stopDiagnostics } from "./diagnostics.js";

import type * as PubSubModule from "@google-cloud/pubsub";
import type { SubscriberOptions } from "@google-cloud/pubsub";
import type { AddressInfo } from "node:net";

/** What the client does with a message: only the first answer counts. */
class FakeMessage {
	public answer: "ack" | "nack" | undefined;

	public constructor(
		public readonly id: string,
		public readonly data: Buffer,
	) {}

	public ack(): void {
		this.answer ??= "ack";
	}

	public nack(): void {
		this.answer ??= "nack";
	}
}

/** Closes like the client: gives everything back, or waits for the answers. */
class FakeSubscription extends EventEmitter {
	public options: SubscriberOptions = {};
	private readonly delivered: FakeMessage[] = [];

	public deliver(message: FakeMessage): void {
		this.delivered.push(message);
		this.emit("message", message);
	}

	public async close(): Promise<void> {
		if (this.options.closeOptions?.behavior === "WAIT") {
			await vi.waitFor(
				() =>
					expect(
						this.delivered.filter((message) => !message.answer),
					).toHaveLength(0),
				{ timeout: 10_000, interval: 5 },
			);
			return;
		}
		for (const message of this.delivered) {
			message.nack();
		}
	}
}

const pubsub = vi.hoisted(() => ({
	subscription: undefined as FakeSubscription | undefined,
}));

vi.mock("@google-cloud/pubsub", async (importOriginal) => ({
	...(await importOriginal<typeof PubSubModule>()),
	PubSub: class {
		public subscription(_name: string, options: SubscriberOptions) {
			pubsub.subscription!.options = options;
			return pubsub.subscription;
		}
		public async close() {}
	},
}));

const requestIds: string[] = [];

function createMessages(count: number): FakeMessage[] {
	return Array.from({ length: count }, () => {
		const requestId = randomUUID();
		requestIds.push(requestId);
		return new FakeMessage(requestId, accessLog(requestId));
	});
}

function deliver(messages: FakeMessage[]): void {
	for (const message of messages) {
		pubsub.subscription?.deliver(message);
	}
}

function answered(messages: FakeMessage[], answer: "ack" | "nack"): number {
	return messages.filter((message) => message.answer === answer).length;
}

function accessLog(requestId: string): Buffer {
	return Buffer.from(
		JSON.stringify({
			timestamp: new Date().toISOString(),
			insertId: requestId,
			logName: "stdout",
			resource: {
				type: "k8s_container",
				labels: {
					project_id: "fixture",
					namespace_name: "default",
					container_name: "caddy",
				},
			},
			labels: { "k8s-pod/app": "ploy-proxy" },
			jsonPayload: {
				logger: "http.log.access.log0",
				request_id: requestId,
				status: 500,
				response_source: "application",
			},
		}),
	);
}

async function freePort(): Promise<number> {
	const server = createServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	server.close();
	await once(server, "close");
	return port;
}

beforeEach(async () => {
	pubsub.subscription = new FakeSubscription();
	vi.stubEnv("PLOY_DIAGNOSTICS_ENABLED", "true");
	vi.stubEnv("PLOY_DIAGNOSTICS_SUBSCRIPTION", "fixture");
	vi.stubEnv("PLOY_DIAGNOSTICS_LISTEN_PORT", String(await freePort()));
	vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture");
	await startDiagnostics();
});

afterEach(stopDiagnostics);

afterAll(async () => {
	await db
		.delete(tables.requestDiagnosticEvent)
		.where(inArray(tables.requestDiagnosticEvent.requestId, requestIds));
	await db
		.delete(tables.requestDiagnostic)
		.where(inArray(tables.requestDiagnostic.requestId, requestIds));
	vi.unstubAllEnvs();
});

test("a burst of messages leaves database connections for everyone else", async () => {
	const messages = createMessages(31);
	let mostWaiting = 0;
	let mostInUse = 0;
	const watch = setInterval(() => {
		mostWaiting = Math.max(mostWaiting, pool.waitingCount);
		mostInUse = Math.max(mostInUse, pool.totalCount - pool.idleCount);
	}, 1);
	try {
		deliver(messages);
		await vi.waitFor(() => expect(answered(messages, "ack")).toBe(31), 20_000);
	} finally {
		clearInterval(watch);
	}

	expect(mostWaiting).toBe(0);
	expect(mostInUse).toBeGreaterThan(1);
	expect(mostInUse).toBeLessThanOrEqual(3);
	const stored = await db.query.requestDiagnostic.findMany({
		where: { requestId: { in: messages.map((message) => message.id) } },
		columns: { requestId: true },
	});
	expect(stored).toHaveLength(31);
});

test("a stop gives the waiting messages back at once and finishes the running ones", async () => {
	const messages = createMessages(13);
	const inUse = () => pool.totalCount - pool.idleCount;
	let release: () => void = () => undefined;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let stopped: Promise<void> | undefined;
	// Holds up whichever message the worker stores, like a slow database.
	const slowDatabase = db.transaction(async (tx) => {
		for (const { id } of messages) {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`,
			);
		}
		deliver(messages);
		await vi.waitFor(() => expect(inUse()).toBe(4), 10_000);
		stopped = stopDiagnostics();
		await released;
	});
	try {
		await vi.waitFor(() => expect(stopped).toBeDefined(), 10_000);
		expect(answered(messages, "nack")).toBe(10);
		expect(answered(messages, "ack")).toBe(0);
		// The subscription may still hand out what it had received.
		const [late] = createMessages(1);
		deliver([late]);
		expect(late.answer).toBe("nack");
	} finally {
		release();
		await slowDatabase;
	}
	await stopped;

	expect(answered(messages, "ack")).toBe(3);
	expect(answered(messages, "nack")).toBe(10);
	const stored = await db.query.requestDiagnostic.findMany({
		where: { requestId: { in: messages.map((message) => message.id) } },
		columns: { requestId: true },
	});
	expect(stored.map((row) => row.requestId).sort()).toEqual(
		messages
			.filter((message) => message.answer === "ack")
			.map((message) => message.id)
			.sort(),
	);
	// The worker has 15 seconds, and waits 10 of them for its jobs.
	const timeout = pubsub.subscription?.options.closeOptions?.timeout;
	expect(timeout?.milliseconds).toBeLessThan(10_000);
});
