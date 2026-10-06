import { afterAll, beforeEach, describe, expect, test } from "vitest";

import {
	db,
	eq,
	OrganizationStatus,
	ProjectStatus,
	sql,
	tables,
	TimerEntryStatus,
} from "@meetploy/db";

import { claimDueTimerEntries } from "./timer-polling.js";

const ORG_ID = "timer-claim-org";
const TIMER_ID = "timer-claim-timer";
const PROJECT_ID = "timer-claim-project";

async function cleanup(): Promise<void> {
	await db
		.delete(tables.timerEntry)
		.where(eq(tables.timerEntry.timerId, TIMER_ID));
	await db.delete(tables.timer).where(eq(tables.timer.id, TIMER_ID));
	await db.delete(tables.project).where(eq(tables.project.id, PROJECT_ID));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
}

async function seedEntry(
	id: string,
	opts: {
		secondsFromNow?: number;
		status?: TimerEntryStatus;
		claimedSecondsAgo?: number;
		sourceProjectId?: string;
	} = {},
): Promise<void> {
	const { secondsFromNow = -10, status = TimerEntryStatus.PENDING } = opts;

	await db.insert(tables.timerEntry).values({
		id,
		timerId: TIMER_ID,
		deploymentHost: "timer.example.test",
		scheduledTime: new Date(Date.now() + secondsFromNow * 1000),
		status,
		sourceProjectId: opts.sourceProjectId,
	});

	// Set the lease with the database clock so the test never depends on the
	// worker's clock agreeing with Postgres'.
	if (opts.claimedSecondsAgo !== undefined) {
		await db.execute(sql`
			update timer_entry
			set claimed_at = now() - make_interval(secs => ${opts.claimedSecondsAgo})
			where id = ${id} and timer_id = ${TIMER_ID}
		`);
	}
}

describe("timer entry claim", () => {
	beforeEach(async () => {
		await cleanup();
		await db
			.insert(tables.organization)
			.values({ id: ORG_ID, name: "timer claim org" });
		await db.insert(tables.timer).values({
			id: TIMER_ID,
			name: "timer-claim",
			organizationId: ORG_ID,
		});
		await db.insert(tables.project).values({
			id: PROJECT_ID,
			name: "timer claim project",
			organizationId: ORG_ID,
			deploymentUrl: `${PROJECT_ID}.example.test`,
		});
	});

	afterAll(cleanup);

	test("claims a due pending entry", async () => {
		await seedEntry("due-1");

		const claimed = await claimDueTimerEntries();

		expect(claimed).toEqual(["due-1"]);
	});

	test("does not claim an entry scheduled in the future", async () => {
		await seedEntry("future-1", { secondsFromNow: 3600 });

		const claimed = await claimDueTimerEntries();

		expect(claimed).toEqual([]);
	});

	test("does not claim an entry that is not pending", async () => {
		await seedEntry("fired-1", { status: TimerEntryStatus.FIRED });

		const claimed = await claimDueTimerEntries();

		expect(claimed).toEqual([]);
	});

	test("does not re-claim within the lease window", async () => {
		await seedEntry("leased-1");

		const first = await claimDueTimerEntries();
		expect(first).toEqual(["leased-1"]);

		// This is the bug the lease exists to prevent: the next poll a second
		// later must not fire the same entry again.
		const second = await claimDueTimerEntries();
		expect(second).toEqual([]);
	});

	test("re-claims once the lease has expired", async () => {
		await seedEntry("stale-lease", { claimedSecondsAgo: 120 });

		const claimed = await claimDueTimerEntries();

		expect(claimed).toEqual(["stale-lease"]);
	});

	test("respects the batch limit and takes the earliest first", async () => {
		await seedEntry("older", { secondsFromNow: -300 });
		await seedEntry("newer", { secondsFromNow: -10 });

		const claimed = await claimDueTimerEntries(1);

		expect(claimed).toEqual(["older"]);
		expect(await claimDueTimerEntries(1)).toEqual(["newer"]);
		expect(await claimDueTimerEntries(1)).toEqual([]);
	});

	test("two concurrent pollers never claim the same entry", async () => {
		await seedEntry("contended");

		const [first, second] = await Promise.all([
			claimDueTimerEntries(),
			claimDueTimerEntries(),
		]);

		expect([...first, ...second]).toEqual(["contended"]);
	});

	test("concurrent pollers respect their batch limits", async () => {
		await seedEntry("oldest", { secondsFromNow: -300 });
		await seedEntry("middle", { secondsFromNow: -200 });
		await seedEntry("newest", { secondsFromNow: -100 });

		const [first, second] = await Promise.all([
			claimDueTimerEntries(1),
			claimDueTimerEntries(1),
		]);

		expect(first).toHaveLength(1);
		expect(second).toHaveLength(1);
		expect([...first, ...second].sort()).toEqual(["middle", "oldest"]);
		expect(await claimDueTimerEntries(1)).toEqual(["newest"]);
	});

	test("cancels instead of claiming entries of a deleted project", async () => {
		await seedEntry("deleted-project", { sourceProjectId: PROJECT_ID });
		await seedEntry("no-project");
		await db
			.update(tables.project)
			.set({ status: ProjectStatus.DELETED })
			.where(eq(tables.project.id, PROJECT_ID));

		expect(await claimDueTimerEntries()).toEqual(["no-project"]);
		expect(await statusOf("deleted-project")).toBe(TimerEntryStatus.CANCELLED);
	});

	test("cancels instead of claiming entries of a deleted organization", async () => {
		await seedEntry("deleted-org", { sourceProjectId: PROJECT_ID });
		await seedEntry("deleted-org-no-project");
		await db
			.update(tables.organization)
			.set({ status: OrganizationStatus.DELETED })
			.where(eq(tables.organization.id, ORG_ID));

		expect(await claimDueTimerEntries()).toEqual([]);
		expect(await statusOf("deleted-org")).toBe(TimerEntryStatus.CANCELLED);
		expect(await statusOf("deleted-org-no-project")).toBe(
			TimerEntryStatus.CANCELLED,
		);
	});
});

async function statusOf(id: string): Promise<TimerEntryStatus | undefined> {
	const entry = await db.query.timerEntry.findFirst({
		where: { id: { eq: id }, timerId: { eq: TIMER_ID } },
		columns: { status: true },
	});
	return entry?.status;
}
