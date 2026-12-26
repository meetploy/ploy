import { randomUUID } from "node:crypto";

import { Hono } from "hono";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	closeDatabase,
	db,
	eq,
	OrganizationStatus,
	ProjectStatus,
	RequestLogs,
	sql,
	tables,
	TimerEntryStatus,
} from "@meetploy/db";
import { createDiagnosticMiddleware } from "@meetploy/instrumentation";
import { requestLogMode } from "@meetploy/logger";

import {
	callAs,
	exactColumns,
	recordLines,
	type SeededProject,
	seedProject,
} from "./request-logs.test-helpers.js";
import { timerRoutes } from "./routes/timer.js";
import {
	cancelTimersOfDeletedProjects,
	claimDueTimerEntries,
	pollTimerEntries,
} from "./timer-polling.js";

// The poller claims every entry it finds.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const handler = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	handlerInternalFetch: handler.fetch,
}));

const app = new Hono();
app.use("*", createDiagnosticMiddleware("broker"));
app.route("/timer", timerRoutes);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const YEAR = 365 * 24 * HOUR;
const { PENDING, FIRED, CANCELLED } = TimerEntryStatus;
const timerId = ({ projectId }: SeededProject) => `timer-of-${projectId}`;

let off: SeededProject;
let full: SeededProject;
let lines: string[];
let modes: string[];

/** Sets a timer that is due `ms` from now. */
async function set(
	project: SeededProject,
	ms: number,
	options: { intervalMs?: number; deploymentHost?: string } = {},
): Promise<string> {
	const id = randomUUID();
	await callAs(app, project, "/timer/set", {
		timerId: timerId(project),
		timerName: "reminder",
		id,
		scheduledTime: Date.now() + ms,
		payload: { order: 7 },
		...options,
	});
	return id;
}

async function entry(id: string) {
	const row = await db.query.timerEntry.findFirst({ where: { id } });
	if (!row) {
		throw new Error("Timer not found");
	}
	return row;
}

/** Lets time pass for an entry without waiting for it. */
async function pass(id: string, ms: number): Promise<void> {
	const ago = sql`make_interval(secs => ${ms / 1000})`;
	await db.execute(sql`
		update timer_entry set
			scheduled_time = scheduled_time - ${ago},
			claimed_at = claimed_at - ${ago}
		where id = ${id}`);
}

/** Polls and waits until the entry was dealt with. */
async function poll(id: string) {
	const before = await entry(id);
	await pollTimerEntries();
	return await vi.waitFor(async () => {
		const row = await entry(id);
		expect([row.status, row.scheduledTime]).not.toEqual([
			PENDING,
			before.scheduledTime,
		]);
		return row;
	});
}

beforeAll(async () => {
	off = await seedProject(RequestLogs.OFF);
	full = await seedProject(RequestLogs.FULL);
	for (const project of [off, full]) {
		await db.insert(tables.timer).values({
			id: timerId(project),
			name: "reminder",
			organizationId: project.organizationId,
		});
	}
	lines = recordLines();
});

beforeEach(async () => {
	await db.delete(tables.timerEntry);
	await db.update(tables.project).set({ status: ProjectStatus.ACTIVE });
	await db
		.update(tables.organization)
		.set({ status: OrganizationStatus.ACTIVE });
	handler.fetch.mockReset();
	handler.fetch.mockImplementation(async () => {
		// Lines and spans of a call depend on this.
		modes.push(requestLogMode());
		return Response.json({ success: true });
	});
	lines.length = 0;
	modes = [];
});

afterAll(async () => {
	vi.restoreAllMocks();
	await closeDatabase();
	await database.drop();
});

describe("a timer of a project with request logs off", () => {
	test("has only its due time while it waits, and then none", async () => {
		const id = await set(off, MINUTE);
		const waiting = await entry(id);
		expect(exactColumns(waiting)).toEqual(["scheduledTime"]);
		await pollTimerEntries();
		expect(handler.fetch).not.toHaveBeenCalled();

		await pass(id, 2 * MINUTE);
		const { scheduledTime } = await entry(id);
		const fired = await poll(id);
		expect(fired.status).toBe(FIRED);
		expect(exactColumns(fired)).toEqual([]);
		// The app is told when it was due.
		const [, , init] = handler.fetch.mock.calls[0] as [
			string,
			string,
			{ body: string },
		];
		expect(JSON.parse(init.body)).toEqual({
			scheduledTime: scheduledTime.getTime(),
			payload: { order: 7 },
		});
	});

	test("keeps the time of the next round if it repeats", async () => {
		const id = await set(off, -1000, { intervalMs: 5 * MINUTE });
		const { scheduledTime } = await entry(id);
		const next = await poll(id);
		expect(next.status).toBe(PENDING);
		expect(next.scheduledTime.getTime()).toBe(
			scheduledTime.getTime() + 5 * MINUTE,
		);
		expect(exactColumns(next)).toEqual(["scheduledTime"]);
	});

	test("keeps its lease if it repeats before that is over", async () => {
		const id = await set(off, -1000, { intervalMs: 1000 });
		const next = await poll(id);
		expect(exactColumns(next)).toContain("claimedAt");
		await pass(id, 5000);
		expect(await claimDueTimerEntries()).toEqual([]);
	});

	test("keeps the time of the next attempt, but not after it", async () => {
		handler.fetch.mockResolvedValueOnce(new Response("", { status: 500 }));
		const id = await set(off, -1000);
		const retried = await poll(id);
		expect(retried.status).toBe(PENDING);
		expect(retried.scheduledTime.getTime()).toBeGreaterThan(Date.now());

		await pass(id, 2 * MINUTE);
		const fired = await poll(id);
		expect(fired.status).toBe(FIRED);
		expect(exactColumns(fired)).toEqual([]);
	});

	test("has no exact time left after a broker that stopped in between", async () => {
		const id = await set(off, -1000);
		expect(await claimDueTimerEntries()).toHaveLength(1);
		await pollTimerEntries();
		expect(handler.fetch).not.toHaveBeenCalled();
		expect(exactColumns(await entry(id))).toEqual([
			"claimedAt",
			"scheduledTime",
		]);

		await pass(id, 2 * MINUTE);
		expect(exactColumns(await poll(id))).toEqual([]);
	});

	test("has no exact time left without a host", async () => {
		const cancelled = await poll(await set(off, -1000, { deploymentHost: "" }));
		expect(cancelled.status).toBe(CANCELLED);
		expect(exactColumns(cancelled)).toEqual([]);
	});

	test("is rounded if the setting is turned off while it waits", async () => {
		const id = await set({ ...off, requestLogs: RequestLogs.FULL }, -1000);
		expect(exactColumns(await entry(id))).toContain("createdAt");
		expect(exactColumns(await poll(id))).toEqual([]);
	});

	test("is cancelled when it is due after its project was deleted", async () => {
		// Set before the setting was turned off, and taken by a stopped broker.
		const id = await set({ ...off, requestLogs: RequestLogs.FULL }, -1000);
		await claimDueTimerEntries();
		await pass(id, 2 * MINUTE);
		expect(exactColumns(await entry(id))).toEqual([
			"claimedAt",
			"createdAt",
			"scheduledTime",
		]);
		await db.update(tables.project).set({ status: ProjectStatus.DELETED });
		const cancelled = await poll(id);
		expect(cancelled.status).toBe(CANCELLED);
		expect(exactColumns(cancelled)).toEqual([]);
		expect(handler.fetch).not.toHaveBeenCalled();
	});

	test.each([
		[
			"project was deleted",
			async () =>
				await db.update(tables.project).set({ status: ProjectStatus.DELETED }),
		],
		[
			"organization was deleted",
			async () =>
				await db
					.update(tables.organization)
					.set({ status: OrganizationStatus.DELETED }),
		],
		[
			"project is gone",
			async () =>
				await db
					.update(tables.timerEntry)
					.set({ sourceProjectId: "gone" })
					.where(eq(tables.timerEntry.sourceProjectId, off.projectId)),
		],
	])("does not wait for its due time if its %s", async (_name, remove) => {
		const [ofOff, ofFull] = [await set(off, YEAR), await set(full, YEAR)];
		await cancelTimersOfDeletedProjects();
		expect((await entry(ofOff)).status).toBe(PENDING);

		await remove();
		const before = await entry(ofFull);
		await cancelTimersOfDeletedProjects();
		const cancelled = await entry(ofOff);
		expect(cancelled.status).toBe(CANCELLED);
		expect(exactColumns(cancelled)).toEqual([]);
		expect(await entry(ofFull)).toEqual(before);
	});

	test("is cancelled among many of a deleted project", async () => {
		const kept = await set(off, YEAR);
		await db.execute(sql`
			insert into timer_entry (id, timer_id, scheduled_time, source_project_id)
			select n, 'gone', now() + interval '1 year', 'gone-' || n % 3
			from generate_series(1, 2500) n`);
		await cancelTimersOfDeletedProjects();
		const pending = await db.query.timerEntry.findMany({
			where: { status: PENDING },
		});
		expect(pending.map(({ id }) => id)).toEqual([kept]);
	});

	test("is not mentioned in what the broker writes down", async () => {
		await poll(await set(off, -1000));
		expect(lines).toEqual([]);
		expect(modes).toEqual(["off"]);

		handler.fetch.mockRejectedValue(new Error(`${off.deploymentHost} is down`));
		const ids = [await set(off, -1000)];
		await poll(ids[0]);
		ids.push(await set(off, -1000, { deploymentHost: "" }));
		await poll(ids[1]);
		expect(lines).toHaveLength(2);
		for (const line of lines) {
			for (const secret of [...ids, "jobs-", "reminder", "is down"]) {
				expect(line).not.toContain(secret);
			}
		}
	});
});

describe("a timer of a project with request logs full", () => {
	test("is stored and logged as before", async () => {
		const id = await set(full, -1000);
		const waiting = await entry(id);
		const fired = await poll(id);
		expect(fired).toEqual({
			...waiting,
			status: FIRED,
			claimedAt: expect.any(Date),
		});
		expect(exactColumns(fired)).toEqual([
			"claimedAt",
			"createdAt",
			"scheduledTime",
		]);
		expect(lines).toEqual([expect.stringContaining("Timer fired")]);
		expect(lines[0]).toContain(id);
		expect(modes).toEqual(["full"]);
	});
});
