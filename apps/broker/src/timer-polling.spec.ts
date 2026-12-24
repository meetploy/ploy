import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	db,
	eq,
	OrganizationStatus,
	ProjectStatus,
	sql,
	tables,
	TimerEntryStatus,
	type SQL,
} from "@meetploy/db";

import * as timerPolling from "./timer-polling.js";

const deliveries = vi.hoisted(() => [] as { host: string; id: string }[]);
vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<object>()),
	handlerInternalFetch: (
		host: string,
		_path: string,
		init: { headers: Record<string, string> },
	) => {
		deliveries.push({ host, id: init.headers["X-Ploy-Timer-Id"] });
		return Promise.resolve(Response.json({ success: true }));
	},
}));

const ORG_ID = "timer-claim-org";
const TIMER_ID = "timer-claim-timer";
const OTHER_TIMER_ID = "timer-claim-other-timer";
const PROJECT_ID = "timer-claim-project";

async function claimDueTimerEntries(limit?: number): Promise<string[]> {
	const claimed = await timerPolling.claimDueTimerEntries(limit);
	return claimed.map((entry) => entry.id);
}

async function cleanup(): Promise<void> {
	deliveries.length = 0;
	for (const timerId of [TIMER_ID, OTHER_TIMER_ID]) {
		await db
			.delete(tables.timerEntry)
			.where(eq(tables.timerEntry.timerId, timerId));
		await db.delete(tables.timer).where(eq(tables.timer.id, timerId));
	}
	await db.execute(sql`delete from project where id like ${`${PROJECT_ID}%`}`);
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
		timerId?: string;
	} = {},
): Promise<void> {
	const {
		secondsFromNow = -10,
		status = TimerEntryStatus.PENDING,
		timerId = TIMER_ID,
	} = opts;

	await db.insert(tables.timerEntry).values({
		id,
		timerId,
		deploymentHost: `${timerId}.example.test`,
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
		await db.insert(tables.timer).values([
			{ id: TIMER_ID, name: "timer-claim", organizationId: ORG_ID },
			{ id: OTHER_TIMER_ID, name: "timer-other", organizationId: ORG_ID },
		]);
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

	test("fires only the due entry when timers share an entry id", async () => {
		await seedEntry("daily-cleanup");
		await seedEntry("daily-cleanup", {
			timerId: OTHER_TIMER_ID,
			secondsFromNow: 3600,
		});

		await timerPolling.pollTimerEntries();

		await vi.waitFor(async () => {
			expect(await statusOf("daily-cleanup")).toBe(TimerEntryStatus.FIRED);
		});
		expect(deliveries).toEqual([
			{ host: `${TIMER_ID}.example.test`, id: "daily-cleanup" },
		]);
		expect(await statusOf("daily-cleanup", OTHER_TIMER_ID)).toBe(
			TimerEntryStatus.PENDING,
		);
	});

	test("shares a batch between timers when one has a backlog", async () => {
		for (let index = 0; index < 6; index++) {
			await seedEntry(`backlog-${index}`, { secondsFromNow: -3600 });
		}
		await seedEntry("due", { timerId: OTHER_TIMER_ID });

		const claimed = await claimDueTimerEntries(3);

		expect(claimed).toHaveLength(3);
		expect(claimed).toContain("due");
	});

	test("starts the next batch after the owner the last one ended with", async () => {
		await seedBacklog(PROJECTS, 30);
		await seedEntry("due", { timerId: OTHER_TIMER_ID });

		const batches = [];
		for (let batch = 0; batch < 3; batch++) {
			batches.push(await claimDueTimerEntries(PROJECTS / 2));
		}

		expect(batches.flat()).toContain("due");
		const perProject = new Map<string, number>();
		for (const id of batches.flat().filter((id) => id !== "due")) {
			const project = id.split("/")[0];
			perProject.set(project, (perProject.get(project) ?? 0) + 1);
		}
		expect(perProject.size).toBe(PROJECTS);
		expect(Math.max(...perProject.values())).toBeLessThanOrEqual(2);
	});

	test("goes on to other owners after a batch of cancelled entries", async () => {
		await seedBacklog(PROJECTS, 30);
		await db.execute(sql`
			update project set status = ${ProjectStatus.DELETED}
			where id like ${`${PROJECT_ID}-%`}
		`);
		await seedEntry("due", { timerId: OTHER_TIMER_ID });

		const claimed = [];
		for (let batch = 0; batch < 3; batch++) {
			claimed.push(...(await claimDueTimerEntries(PROJECTS / 2)));
		}

		expect(claimed).toEqual(["due"]);
	});

	test("reads only a few entries per owner from a long backlog", async () => {
		await seedBacklog(1, 20_000);
		await db.execute(sql`analyze timer_entry`);

		expect((await claimAndCountRows()).read).toBeLessThan(2000);
	});

	describe.each(["missing", "not valid"])("while the index is %s", (state) => {
		beforeEach(async () => {
			await db.execute(sql`drop index timer_entry_pending_owner_idx`);
			if (state === "not valid") {
				await seedEntry("fired-1", { status: TimerEntryStatus.FIRED });
				await seedEntry("fired-2", { status: TimerEntryStatus.FIRED });
				await expect(
					db.execute(
						sql`create unique index concurrently timer_entry_pending_owner_idx on timer_entry (timer_id) where status = 'fired'`,
					),
				).rejects.toThrow();
			}
		});

		afterEach(async () => {
			await db.execute(sql`drop index if exists timer_entry_pending_owner_idx`);
			await db.execute(
				sql`create index timer_entry_pending_owner_idx on timer_entry (coalesce(source_project_id, timer_id), scheduled_time) where status = 'pending'`,
			);
		});

		test("claims the oldest entries and reads only a few", async () => {
			await seedBacklog(PROJECTS, 1000);
			await seedEntry("older", { secondsFromNow: -7200 });
			await db.execute(sql`analyze timer_entry`);

			const { claimed, read } = await claimAndCountRows();

			expect(claimed).toHaveLength(50);
			expect(claimed).toContain("older");
			expect(read).toBeLessThan(2000);
		});

		test("two pollers at once claim a batch each", async () => {
			await seedBacklog(1, 200);

			const batches = await Promise.all([
				claimDueTimerEntries(),
				claimDueTimerEntries(),
			]);

			expect(batches.map((batch) => batch.length)).toEqual([50, 50]);
			expect(new Set(batches.flat()).size).toBe(100);
		});
	});

	test("many pollers claim each entry exactly once", async () => {
		await seedBacklog(PROJECTS, 150);
		const total = PROJECTS * 150;
		const claimed: string[] = [];

		await Promise.all(
			Array.from({ length: 6 }, async () => {
				while (claimed.length < total) {
					const batch = await claimDueTimerEntries();
					claimed.push(...batch);
					if (batch.length === 0) {
						const [{ left }] = (
							await db.execute<{ left: number }>(sql`
								select count(*)::int as left from timer_entry
								where timer_id = ${TIMER_ID} and claimed_at is null
							`)
						).rows;
						if (left === 0) {
							break;
						}
					}
				}
			}),
		);

		expect(claimed).toHaveLength(total);
		expect(new Set(claimed).size).toBe(total);
	});
});

const PROJECTS = 20;

/** Overdue entries `<project>/<n>` for each of the projects `PROJECT_ID-<p>`. */
async function seedBacklog(projects: number, each: number): Promise<void> {
	await db.execute(sql`
		insert into project (id, name, organization_id, deployment_url)
		select id, id, ${ORG_ID}, id || '.example.test'
		from (
			select ${`${PROJECT_ID}-`} || p as id
			from generate_series(1, ${projects}::int) p
		) projects
	`);
	await db.execute(sql`
		insert into timer_entry (id, timer_id, scheduled_time, source_project_id)
		select p || '/' || n, ${TIMER_ID}, now() - interval '1 hour', ${`${PROJECT_ID}-`} || p
		from generate_series(1, ${projects}::int) p, generate_series(1, ${each}::int) n
	`);
}

/** Claims a batch, then another one to count the rows that it reads. */
async function claimAndCountRows(): Promise<{
	claimed: string[];
	read: number;
}> {
	const execute = vi.spyOn(db, "execute");
	const claimed = await claimDueTimerEntries();
	const [query] = execute.mock.calls.at(-1)!;
	execute.mockRestore();
	const { rows } = await db.execute<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
		sql`explain (analyze, format json) ${query as SQL}`,
	);
	return { claimed, read: rowsRead(rows[0]["QUERY PLAN"][0].Plan) };
}

interface PlanNode {
	"Relation Name"?: string;
	"Actual Rows": number;
	"Actual Loops": number;
	"Rows Removed by Filter"?: number;
	Plans?: PlanNode[];
}

/** The rows a query plan read from tables and indexes. */
function rowsRead(node: PlanNode): number {
	const own = node["Relation Name"]
		? (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) *
			node["Actual Loops"]
		: 0;
	return (node.Plans ?? []).reduce((sum, plan) => sum + rowsRead(plan), own);
}

async function statusOf(
	id: string,
	timerId = TIMER_ID,
): Promise<TimerEntryStatus | undefined> {
	const entry = await db.query.timerEntry.findFirst({
		where: { id: { eq: id }, timerId: { eq: timerId } },
		columns: { status: true },
	});
	return entry?.status;
}
