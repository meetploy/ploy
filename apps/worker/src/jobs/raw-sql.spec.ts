import { describe, expect, test } from "vitest";

import { db, sql, tables } from "@meetploy/db";

/**
 * Regression cover for hand-written SQL that no typed query builder checks.
 * These statements are only ever exercised by pollers and billing, so a syntax
 * or binding mistake would otherwise surface in production.
 */
describe("raw sql paths", () => {
	test("batched cron claim builds valid sql", async () => {
		const due = [
			{ id: "cron-a", tick: 1000 },
			{ id: "cron-b", tick: 2000 },
		];
		const values = sql.join(
			due.map((d) => sql`(${d.id}::text, ${d.tick}::bigint)`),
			sql`, `,
		);
		const claimed = await db.execute(sql`
			update project_cron_binding as pcb
			set last_triggered_tick = v.tick, updated_at = now()
			from (values ${values}) as v(id, tick)
			where pcb.id = v.id
				and (pcb.last_triggered_tick is null or pcb.last_triggered_tick < v.tick)
			returning pcb.id
		`);
		expect(Array.isArray(claimed.rows)).toBe(true);
	});

	test("timer claim query is valid", async () => {
		const claimed = await db.execute(sql`
			update timer_entry
			set claimed_at = now()
			where id in (
				select id from timer_entry
				where status = ${"pending"}
					and scheduled_time <= now()
					and (claimed_at is null or claimed_at < now() - make_interval(secs => ${60}))
				order by scheduled_time
				for update skip locked
				limit 50
			)
			returning id
		`);
		expect(Array.isArray(claimed.rows)).toBe(true);
	});

	test("credit deduction statement is valid", async () => {
		await db
			.insert(tables.organization)
			.values({ id: "sqlcheck-org", name: "x", credits: "10" });
		await db.execute(sql`
			update organization
			set credits = ((credits)::numeric - (${"2.5"})::numeric)::text, updated_at = now()
			where id = ${"sqlcheck-org"}
		`);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: "sqlcheck-org" } },
		});
		expect(Number(org?.credits)).toBe(7.5);
		await db.execute(sql`delete from organization where id = 'sqlcheck-org'`);
	});
});
