import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { CLEANUP_STEPS } from "@/request-logs-cleanup/steps.js";

import { redisClient, streamsRedisClient } from "@meetploy/cache";
import {
	closeDatabase,
	CronExecutionStatus,
	db,
	EmailInboundStatus,
	EmailMessageStatus,
	EmailPurpose,
	EmailSuppressionReason,
	MessageStatus,
	RequestLogs,
	sql,
	tables,
	TimerEntryStatus,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import { WORKFLOW_ACKNOWLEDGEMENT_PENDING } from "@meetploy/shared";

import { processRequestLogsCleanupJob } from "./request-logs-cleanup.js";

import type * as Cache from "@meetploy/cache";

// The job works on every project that is due.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

vi.mock("@meetploy/cache", async (importOriginal) => ({
	...(await importOriginal<typeof Cache>()),
	oldestWaitingLogTime: vi.fn(async () => null),
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const startedAt = new Date(Date.now() - 10 * MINUTE);
/** Before the change, and no full hour. */
const early = new Date(
	Math.floor(startedAt.getTime() / HOUR) * HOUR - 5 * HOUR + 754_321,
);
/** When waiting work is due. */
const due = new Date(
	Math.floor(startedAt.getTime() / HOUR) * HOUR + 30 * HOUR + 1_234_567,
);
const hourOf = (time: Date) =>
	new Date(Math.floor(time.getTime() / HOUR) * HOUR);
const organizationId = "org";
const off = "off";
const other = "other";

const {
	cronExecution,
	emailComposeDispatch,
	emailDeliveryNotification,
	emailInbound,
	emailMessage,
	emailReplyRelay,
	emailSuppression,
	projectCronBinding,
	projectRequestLogsCleanup,
	projectRequestLogsCleanupRow,
	queueMessage,
	queueMessageDelivery,
	timerEntry,
	workflowExecution,
	workflowStepExecution,
} = tables;

const work = {
	cronExecution,
	emailComposeDispatch,
	emailDeliveryNotification,
	emailInbound,
	emailMessage,
	emailReplyRelay,
	emailSuppression,
	queueMessage,
	queueMessageDelivery,
	timerEntry,
	workflowExecution,
	workflowStepExecution,
};
type Row = Record<string, unknown>;
type Rows = Record<keyof typeof work, Row[]>;

/** The rows of a project. Each has a column that names it, and keeps that. */
async function rowsOf(projectId: string): Promise<Rows> {
	const rows: Partial<Rows> = {};
	for (const [name, table] of Object.entries(work)) {
		const result = await db.execute<{ row: Row }>(sql`
			select to_jsonb(t) as row from ${table} t
			where t::text like ${`%of ${projectId}%`} order by t::text`);
		rows[name as keyof Rows] = result.rows.map(({ row }) => row);
	}
	return rows as Rows;
}

const providerId = (projectId: string, at: Date, kind: string) =>
	`provider-${kind}-${projectId}-${at.getTime()}`;

/** One of everything, whose work has ended. */
async function seed(projectId: string, at: Date): Promise<void> {
	const mark = `${projectId}-${at.getTime()}`;
	const id = (kind: string) => `old-${kind}-${mark}`;
	const row = { createdAt: at, updatedAt: at };
	const name = `of ${projectId}`;
	await db.insert(queueMessage).values(
		(["acknowledged", "dead_letter"] as MessageStatus[]).map((status) => ({
			...row,
			id: id(status),
			queueId: status === MessageStatus.ACKNOWLEDGED ? "queue" : "gone",
			sourceProjectId: projectId,
			payload: name,
			status,
			visibleAt: at,
			acknowledgedAt: status === MessageStatus.ACKNOWLEDGED ? at : null,
			deadLetteredAt: status === MessageStatus.ACKNOWLEDGED ? null : at,
		})),
	);
	await db.insert(queueMessageDelivery).values({
		id: id("delivery"),
		createdAt: at,
		messageId: id("acknowledged"),
		attempt: 1,
		errorMessage: name,
	});
	await db.insert(workflowExecution).values({
		...row,
		id: id("run"),
		workflowId: "workflow",
		sourceProjectId: projectId,
		workflowName: name,
		traceId: "trace",
		status: WorkflowExecutionStatus.COMPLETED,
		startedAt: at,
		completedAt: at,
		resumeAt: at,
		dispatchedAt: at,
	});
	await db.insert(workflowStepExecution).values(
		["__sleep_1", "send"].map((stepName, stepIndex) => ({
			id: id(stepName),
			createdAt: at,
			workflowExecutionId: id("run"),
			stepName,
			stepIndex,
			status: WorkflowStepExecutionStatus.COMPLETED,
			output:
				stepName === "send"
					? { output: { resumeAt: 1, name } }
					: { output: { resumeAt: at.getTime(), name } },
			idempotencyKey: `${id("run")}:${stepName}`,
		})),
	);
	await db
		.insert(projectCronBinding)
		.values({
			id: `cron-${projectId}`,
			projectId,
			bindingName: "cron",
			cronExpression: "* * * * *",
		})
		.onConflictDoNothing();
	await db.insert(cronExecution).values(
		[`cron-${projectId}`, `gone-${projectId}`].map((projectCronBindingId) => ({
			id: id(projectCronBindingId),
			createdAt: at,
			projectCronBindingId,
			bindingName: name,
			cronExpression: "* * * * *",
			deploymentHost: projectId,
			status: CronExecutionStatus.COMPLETED,
			scheduledTime: at,
			triggeredAt: at,
			completedAt: at,
		})),
	);
	await db.insert(timerEntry).values({
		id: `chosen/by the app ${String(at.getTime() === early.getTime())}`,
		timerId: `timer-${projectId}`,
		sourceProjectId: projectId,
		scheduledTime: at,
		claimedAt: at,
		createdAt: at,
		payload: name,
		status: TimerEntryStatus.FIRED,
	});
	await db.insert(emailInbound).values({
		...row,
		id: id("received"),
		organizationId,
		projectId,
		sesMessageId: randomUUID(),
		sesReceivedAt: at,
		recipient: "in@example.test",
		envelopeFrom: "somebody@example.test",
		subject: name,
		status: EmailInboundStatus.FAILED,
		deliveredAt: at,
	});
	await db.insert(emailDeliveryNotification).values({
		...row,
		id: id("notice"),
		organizationId,
		projectId,
		inboundId: id("received"),
		kind: "sender_failure",
		dedupeKey: `sender_failure:${id("received")}`,
		status: "sent",
		nextAttemptAt: at,
		sentAt: at,
		lastError: name,
		providerMessageId: providerId(projectId, at, "notice"),
	});
	await db.insert(emailComposeDispatch).values({
		id: id("compose"),
		createdAt: at,
		projectId,
		inboundId: id("received"),
		dedupeKey: `hash ${name} ${String(at.getTime() === early.getTime())}`,
		status: "sent",
		providerMessageId: providerId(projectId, at, "compose"),
	});
	await db.insert(emailMessage).values(
		["received", "gone"].map((kind) => ({
			...row,
			id: id(`sent-${kind}`),
			organizationId,
			projectId,
			inboundId: id(kind),
			purpose: EmailPurpose.WORKER,
			fromAddress: "in@example.test",
			toAddress: `${kind}@${projectId}.test`,
			subject: name,
			status:
				kind === "gone"
					? EmailMessageStatus.BOUNCED
					: EmailMessageStatus.DELIVERED,
			providerMessageId: providerId(projectId, at, kind),
		})),
	);
	await db
		.insert(emailSuppression)
		.values(
			["received", "gone"].map((kind) => ({
				id: id(`block-${kind}`),
				createdAt: at,
				email: `${kind}@${projectId}.test`,
				reason: EmailSuppressionReason.BOUNCE,
				detail: `${kind} ${name}`,
			})),
		)
		.onConflictDoNothing();
	await db.insert(emailReplyRelay).values({
		...row,
		id: id("relay"),
		organizationId,
		projectId,
		address: `reply+${randomUUID()}@example.test`,
		sender: "in@example.test",
		replier: name,
		recipient: "somebody@example.test",
	});
}

/** Work that is not over when request logs are turned off. */
async function seedWaiting(): Promise<void> {
	const row = { createdAt: early, updatedAt: early };
	const name = `of ${off}`;
	const message = {
		...row,
		queueId: "queue",
		sourceProjectId: off,
		payload: name,
		visibleAt: due,
	};
	await db.insert(queueMessage).values([
		{ ...message, id: "old-pending" },
		{ ...message, id: "old-processing", status: MessageStatus.PROCESSING },
	]);
	const run = {
		...row,
		workflowId: "workflow",
		sourceProjectId: off,
		workflowName: name,
		traceId: "trace",
	};
	await db.insert(workflowExecution).values([
		{ ...run, id: "old-in-line" },
		{
			...run,
			id: "old-sleeping",
			startedAt: early,
			resumeAt: due,
			status: WorkflowExecutionStatus.PENDING,
		},
		{
			...run,
			id: "old-just-ended",
			startedAt: early,
			completedAt: new Date(Date.now() - HOUR),
			status: WorkflowExecutionStatus.CANCELLED,
		},
	]);
	await db.insert(workflowStepExecution).values({
		id: "old-step",
		createdAt: early,
		workflowExecutionId: "old-sleeping",
		stepName: "__sleep_1",
		stepIndex: 0,
		status: WorkflowStepExecutionStatus.RUNNING,
		output: { output: { resumeAt: due.getTime(), name } },
		idempotencyKey: "old-sleeping:__sleep_1",
	});
	await db.insert(cronExecution).values({
		id: "old-cron",
		createdAt: early,
		projectCronBindingId: `cron-${off}`,
		bindingName: name,
		cronExpression: "* * * * *",
		scheduledTime: early,
		triggeredAt: early,
	});
	await db.insert(timerEntry).values({
		id: "timer",
		timerId: "timer",
		sourceProjectId: off,
		scheduledTime: due,
		createdAt: early,
		payload: name,
	});
	const received = {
		...row,
		organizationId,
		projectId: off,
		recipient: "in@example.test",
		envelopeFrom: "somebody@example.test",
		subject: name,
	};
	await db.insert(emailInbound).values([
		{
			...received,
			id: "old-retried",
			sesMessageId: "retried",
			nextAttemptAt: due,
		},
		{
			...received,
			id: "old-noticed",
			sesMessageId: "noticed",
			status: EmailInboundStatus.FAILED,
		},
	]);
	await db.insert(emailDeliveryNotification).values({
		...row,
		id: "old-notice",
		organizationId,
		projectId: off,
		inboundId: "old-noticed",
		kind: "sender_failure",
		dedupeKey: "sender_failure:old-noticed",
		nextAttemptAt: due,
		lastError: name,
	});
	await db.insert(emailMessage).values({
		id: "old-just-sent",
		createdAt: new Date(Date.now() - 30 * MINUTE),
		organizationId,
		projectId: off,
		purpose: EmailPurpose.WORKER,
		fromAddress: "in@example.test",
		toAddress: "somebody@example.test",
		subject: name,
		providerMessageId: "provider-just-sent",
	});
}

async function start(
	values: Partial<typeof projectRequestLogsCleanup.$inferInsert> = {},
): Promise<void> {
	await db.delete(projectRequestLogsCleanup);
	await db.insert(projectRequestLogsCleanup).values({
		projectId: off,
		startedAt,
		runAfter: startedAt,
		...values,
	});
}

const state = async () =>
	(await db.query.projectRequestLogsCleanup.findFirst({
		where: { projectId: { eq: off } },
	}))!;

/** Runs the job without waiting until it is due again. */
async function run(): Promise<void> {
	for (let count = 0; count < 100; count++) {
		await db.update(projectRequestLogsCleanup).set({ runAfter: startedAt });
		await processRequestLogsCleanupJob();
		const { completedAt, step, waitingWork } = await state();
		if (completedAt && step === (waitingWork ? "queue-messages" : null)) {
			return;
		}
	}
	throw new Error(`Not completed: ${JSON.stringify(await state())}`);
}

const hash = (value: string) =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;

function expectAnonymous(rows: Rows): void {
	const text = JSON.stringify(rows);
	expect(text).not.toMatch(/old-|provider-|"trace"/);
	expect(text).not.toContain(String(early.getTime()));
	for (const [time] of text.matchAll(/"\d{4}-\d\d-\d\dT[\d:.]+"/g)) {
		expect(time).toMatch(/:00:00"$/);
	}
}

const find = (rows: Row[], values: Row) => {
	const row = rows.find((candidate) =>
		Object.entries(values).every(([key, value]) => candidate[key] === value),
	);
	expect(row, JSON.stringify(values)).toBeDefined();
	return row!;
};

beforeEach(async () => {
	vi.restoreAllMocks();
	for (const table of Object.values(work)) {
		await db.execute(sql`truncate ${table} cascade`);
	}
	await db.execute(
		sql`truncate ${tables.analyticsCursor}, ${tables.queue}, ${tables.workflow}, ${tables.timer}, ${projectCronBinding}, ${tables.project}, ${tables.organization} cascade`,
	);
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Fixture" });
	for (const id of [off, other]) {
		await db.insert(tables.project).values({
			id,
			name: id,
			organizationId,
			deploymentUrl: id,
			requestLogs: id === off ? RequestLogs.OFF : RequestLogs.FULL,
		});
	}
	for (const table of [tables.queue, tables.workflow, tables.timer] as const) {
		await db.insert(table).values({
			id:
				table === tables.queue
					? "queue"
					: table === tables.workflow
						? "workflow"
						: "timer",
			name: "resource",
			organizationId,
		});
	}
	await seed(off, early);
	await seed(other, early);
});

afterAll(async () => {
	await closeDatabase();
	await database.drop();
	await redisClient.quit();
	await streamsRedisClient.quit();
});

describe("the cleanup of queues, runs, timers and email", () => {
	it("leaves no exact time or id, and other projects as they were", async () => {
		const before = await rowsOf(other);
		for (const [name, rows] of Object.entries(before)) {
			expect(rows.length, name).toBeGreaterThan(0);
		}
		const counts = (rows: Rows) =>
			Object.entries(rows).map(([name, { length }]) => [name, length]);
		await start();
		await run();
		const rows = await rowsOf(off);
		// The block of an address whose email arrived is not about this project.
		rows.emailSuppression = rows.emailSuppression.filter(
			({ detail }) => detail === `gone of ${off}`,
		);
		expectAnonymous(rows);
		expect(await rowsOf(other)).toEqual(before);
		expect(counts(await rowsOf(off))).toEqual(counts(before));

		const hour = hourOf(early).toISOString().slice(0, 19);
		const message = find(rows.queueMessage, { status: "acknowledged" });
		expect(message).toMatchObject({
			created_at: hour,
			visible_at: hour,
			acknowledged_at: hour,
			dead_lettered_at: null,
		});
		expect(rows.queueMessageDelivery[0].message_id).toBe(message.id);

		const [execution] = rows.workflowExecution;
		expect(execution).toMatchObject({
			started_at: hour,
			completed_at: hour,
			resume_at: null,
			dispatched_at: null,
		});
		expect(rows.workflowStepExecution).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					workflow_execution_id: execution.id,
					idempotency_key: `${String(execution.id)}:__sleep_1`,
					output: {
						output: { resumeAt: hourOf(early).getTime(), name: `of ${off}` },
					},
				}),
				expect.objectContaining({
					workflow_execution_id: execution.id,
					idempotency_key: `${String(execution.id)}:send`,
					// The app's own.
					output: { output: { resumeAt: 1, name: `of ${off}` } },
				}),
			]),
		);
		expect(rows.timerEntry[0].id).toBe("chosen/by the app true");

		const [received] = rows.emailInbound;
		expect(rows.emailDeliveryNotification[0]).toMatchObject({
			inbound_id: received.id,
			dedupe_key: `sender_failure:${String(received.id)}`,
			provider_message_id: hash(providerId(off, early, "notice")),
		});
		expect(rows.emailComposeDispatch[0].inbound_id).toBe(received.id);
		// As events of the provider look for it.
		expect(
			find(rows.emailMessage, { to_address: `received@${off}.test` }),
		).toMatchObject({
			inbound_id: received.id,
			provider_message_id: hash(providerId(off, early, "received")),
		});
		expect(
			find(rows.emailMessage, { to_address: `gone@${off}.test` }).inbound_id,
		).toBeNull();
		expect(await db.query.projectRequestLogsCleanupRow.findMany()).toEqual([]);
		expect(await state()).toMatchObject({ waitingWork: false, step: null });
	});

	it("changes nothing the second time", async () => {
		await start();
		await run();
		const before = await rowsOf(off);
		await start();
		await run();
		expect(await rowsOf(off)).toEqual(before);
		expect((await state()).rows).toBe(0);
	});

	it("keeps what waiting work needs until it has ended", async () => {
		await seedWaiting();
		await start();
		await run();
		const completed = await state();
		expect(completed).toMatchObject({
			waitingWork: true,
			step: "queue-messages",
		});
		expect(completed.completedAt).not.toBeNull();
		expect(completed.runAfter.getTime()).toBeGreaterThan(
			Date.now() + 50 * MINUTE,
		);

		const rows = await rowsOf(off);
		const hour = hourOf(early).toISOString().slice(0, 19);
		const exact = (time: Date) => time.toISOString().slice(0, 23);
		expect(find(rows.queueMessage, { id: "old-pending" })).toMatchObject({
			created_at: hour,
			visible_at: exact(due),
		});
		expect(find(rows.queueMessage, { id: "old-processing" })).toMatchObject({
			updated_at: exact(early),
			visible_at: exact(due),
		});
		// Its place in the line.
		expect(find(rows.workflowExecution, { id: "old-in-line" })).toMatchObject({
			created_at: exact(early),
			trace_id: null,
		});
		expect(find(rows.workflowExecution, { id: "old-sleeping" })).toMatchObject({
			created_at: hour,
			started_at: exact(early),
			resume_at: exact(due),
			trace_id: null,
		});
		find(rows.workflowExecution, { id: "old-just-ended" });
		find(rows.workflowStepExecution, {
			idempotency_key: "old-sleeping:__sleep_1",
		});
		expect(find(rows.cronExecution, { id: "old-cron" })).toMatchObject({
			scheduled_time: exact(early),
		});
		expect(find(rows.timerEntry, { id: "timer" })).toMatchObject({
			created_at: hour,
			scheduled_time: exact(due),
		});
		expect(find(rows.emailInbound, { id: "old-retried" })).toMatchObject({
			next_attempt_at: exact(due),
		});
		find(rows.emailInbound, { id: "old-noticed" });
		expect(
			find(rows.emailDeliveryNotification, { id: "old-notice" }),
		).toMatchObject({ next_attempt_at: exact(due) });
		find(rows.emailMessage, { id: "old-just-sent" });

		// Not before the next look, and nothing until it has ended.
		await processRequestLogsCleanupJob();
		await run();
		expect(await rowsOf(off)).toEqual(rows);

		// As the services end it.
		const long = new Date(Date.now() - 5 * HOUR);
		await db
			.update(queueMessage)
			.set({ status: MessageStatus.ACKNOWLEDGED })
			.where(
				sql`${queueMessage.id} like 'old-%' and ${queueMessage.sourceProjectId} = ${off}`,
			);
		await db
			.update(workflowExecution)
			.set({ status: WorkflowExecutionStatus.COMPLETED, completedAt: long })
			.where(
				sql`${workflowExecution.sourceProjectId} = ${off} and ${workflowExecution.id} like 'old-%'`,
			);
		await db
			.update(cronExecution)
			.set({ status: CronExecutionStatus.COMPLETED })
			.where(sql`${cronExecution.id} = 'old-cron'`);
		await db
			.update(timerEntry)
			.set({ status: TimerEntryStatus.FIRED, scheduledTime: hourOf(due) })
			.where(sql`${timerEntry.id} = 'timer'`);
		await db
			.update(emailInbound)
			.set({ status: EmailInboundStatus.DELIVERED, updatedAt: early })
			.where(sql`${emailInbound.id} = 'old-retried'`);
		await db
			.update(emailDeliveryNotification)
			.set({ status: "sent" })
			.where(sql`${emailDeliveryNotification.id} = 'old-notice'`);
		await db
			.update(emailMessage)
			.set({ createdAt: early })
			.where(sql`${emailMessage.id} = 'old-just-sent'`);
		await run();
		const after = await rowsOf(off);
		after.emailSuppression = [];
		expectAnonymous(after);
		expect(await state()).toMatchObject({
			waitingWork: false,
			step: null,
			completedAt: completed.completedAt,
		});
		expect(await db.query.projectRequestLogsCleanupRow.findMany()).toEqual([]);
	});

	it("goes on wherever it was stopped", async () => {
		await seedWaiting();
		for (const step of CLEANUP_STEPS) {
			const { run: work } = step;
			vi.spyOn(step, "run").mockImplementationOnce(async (...args) => {
				await work(...args);
				throw new Error("The worker stopped");
			});
		}
		await start();
		await run();
		const rows = await rowsOf(off);
		for (const table of Object.values(rows)) {
			expect(
				table.filter(({ id }) => String(id).includes(`-${off}-`)).length,
			).toBe(table === rows.emailSuppression ? 1 : 0);
		}
		expect((await state()).waitingWork).toBe(true);
		for (const step of CLEANUP_STEPS) {
			expect(vi.mocked(step.run).mock.calls.length, step.name).toBeGreaterThan(
				1,
			);
		}
	});

	it("finds every message of a long queue", async () => {
		const count = 45_000;
		await db.execute(sql`
			insert into queue_message (id, queue_id, source_project_id, payload, status, created_at, updated_at, visible_at)
			select 'old-many-' || n, 'queue', ${off}, '1',
				(array['acknowledged', 'dead_letter']::message_status[])[1 + n % 2], t, t, t
			from generate_series(1, ${count}) n,
				-- Three at the same time.
				lateral (select ${early.toISOString()}::timestamp - make_interval(secs => n / 3) as t) times`);
		await start();
		await run();
		const { rows } = await db.execute<{ clean: number; left: number }>(sql`
			select count(*) filter (where id !~ '^old-' and visible_at = date_trunc('hour', visible_at))::int as clean,
				count(*) filter (where id ~ '^old-')::int as left
			from queue_message where source_project_id = ${off}`);
		expect(rows).toEqual([{ clean: count + 2, left: 0 }]);
	}, 60_000);

	it("keeps what came after request logs were turned on again", async () => {
		// Long enough ago that nothing of it is kept because it has just ended.
		const before = new Date(early.getTime() + 30 * MINUTE);
		const late = new Date(early.getTime() + HOUR);
		await seed(off, late);
		await start({ before });
		await run();
		const rows = await rowsOf(off);
		for (const [name, table] of Object.entries(rows)) {
			if (name === "emailSuppression") {
				continue;
			}
			const isLate = (row: Row) =>
				JSON.stringify(row).includes(late.toISOString().slice(0, 23));
			expect(table.filter(isLate).length, name).toBe(table.length / 2);
			expectAnonymous({
				[name]: table.filter((row) => !isLate(row)),
			} as Rows);
		}
	});

	it("leaves later rows alone when it looks for work that has ended", async () => {
		await seedWaiting();
		await start();
		await run();
		// Request logs are on again.
		const late = new Date(Date.now() - MINUTE);
		await seed(off, late);
		const count = async () =>
			JSON.stringify(await rowsOf(off)).split(`-${off}-${late.getTime()}`)
				.length;
		const seeded = await count();
		await run();
		expect(await count()).toBe(seeded);
	});

	it("cleans a run that is held for ever, once nobody works on it", async () => {
		const held = {
			workflowId: "workflow",
			sourceProjectId: off,
			workflowName: `of ${off}`,
			status: WorkflowExecutionStatus.RUNNING,
			errorMessage: WORKFLOW_ACKNOWLEDGEMENT_PENDING,
			createdAt: early,
			startedAt: early,
		};
		await db.insert(workflowExecution).values([
			// The broker has settled this one, but not that of a project with logs.
			{ ...held, id: "old-settled" },
			{ ...held, id: "old-exact", dispatchedAt: early },
			{ ...held, id: "old-held", dispatchedAt: new Date(Date.now() - HOUR) },
		]);
		await start();
		await run();
		const rows = await db.query.workflowExecution.findMany({
			where: {
				sourceProjectId: { eq: off },
				status: WorkflowExecutionStatus.RUNNING,
			},
			columns: { id: true, dispatchedAt: true, startedAt: true },
		});
		expect(rows.filter(({ id }) => id.startsWith("old-"))).toMatchObject([
			{ id: "old-held", startedAt: early },
		]);
		expect(
			rows.filter(
				({ dispatchedAt, startedAt: time }) =>
					dispatchedAt === null && time?.getTime() === hourOf(early).getTime(),
			),
		).toHaveLength(2);
	});

	it("does not touch an email that is tried again at the same moment", async () => {
		await start();
		const step = CLEANUP_STEPS.find(({ name }) => name === "received-email")!;
		const { run: work } = step;
		vi.spyOn(step, "run").mockImplementationOnce(async (...args) => {
			const cleaning = await db.transaction(async (tx) => {
				await tx
					.update(emailInbound)
					.set({ status: EmailInboundStatus.RECEIVED, nextAttemptAt: due })
					.where(sql`${emailInbound.projectId} = ${off}`);
				const result = work(...args);
				await vi.waitFor(async () => {
					const waiting = await db.execute(
						sql`select 1 from pg_stat_activity
							where datname = current_database() and wait_event_type = 'Lock'`,
					);
					expect(waiting.rows).toHaveLength(1);
				});
				return { result };
			});
			return await cleaning.result;
		});
		await run();
		const [received] = (await rowsOf(off)).emailInbound;
		expect(received).toMatchObject({
			status: "received",
			next_attempt_at: due.toISOString().slice(0, 23),
		});
		expect(received.id).toMatch(/^old-/);
		// What belongs to it still does, and it is cleaned later.
		const rows = await rowsOf(off);
		expect(rows.emailDeliveryNotification[0].inbound_id).toBe(received.id);
		expect((await state()).waitingWork).toBe(true);
		await db
			.update(emailInbound)
			.set({ status: EmailInboundStatus.DELIVERED, updatedAt: early })
			.where(sql`${emailInbound.projectId} = ${off}`);
		await run();
		expect((await rowsOf(off)).emailInbound[0].id).not.toMatch(/^old-/);
		expect((await state()).waitingWork).toBe(false);
	});

	it("lets the app answer an email that has just ended", async () => {
		await db
			.update(emailInbound)
			.set({ updatedAt: new Date(Date.now() - 90 * MINUTE) })
			.where(sql`${emailInbound.projectId} = ${off}`);
		await start();
		await run();
		expect((await rowsOf(off)).emailInbound[0].id).toMatch(/^old-/);
		expect((await state()).waitingWork).toBe(true);
	});

	it("keeps the random id of a run that started after the change", async () => {
		const id = randomUUID();
		await db.insert(workflowExecution).values({
			id,
			workflowId: "workflow",
			sourceProjectId: off,
			workflowName: `of ${off}`,
			status: WorkflowExecutionStatus.COMPLETED,
			createdAt: early,
			completedAt: early,
		});
		await start();
		await run();
		expect(
			await db.query.workflowExecution.findFirst({ where: { id: { eq: id } } }),
		).toMatchObject({ createdAt: hourOf(early), completedAt: hourOf(early) });
		expect(await db.select().from(projectRequestLogsCleanupRow)).toEqual([]);
	});
});
