import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { sql } from "drizzle-orm";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import { db } from "./db.js";

/**
 * The data steps hand-added to the analytics/billing migration are the riskiest
 * SQL in this change: they run at API startup, and a failure there exits the
 * process, so a mistake crash-loops the deployment rather than degrading it.
 *
 * These tests extract the exact statements from the committed migration file
 * and run them against real rows, so the assertions cannot drift from what
 * production will actually execute.
 */

const MIGRATIONS_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"migrations",
);

function findMigrationContaining(needle: string): string {
	const files = readdirSync(MIGRATIONS_DIR)
		.map((dir) => join(MIGRATIONS_DIR, dir, "migration.sql"))
		.filter((file) => existsSync(file))
		.sort();

	for (const file of files) {
		const body = readFileSync(file, "utf8");
		if (body.includes(needle)) {
			return body;
		}
	}

	throw new Error(`No migration contains ${needle}`);
}

/** Pull one statement out of the migration by a distinctive prefix. */
function statementStartingWith(body: string, prefix: string): string {
	const statement = body
		.split("--> statement-breakpoint")
		.map((s) =>
			s
				.split("\n")
				.filter((line) => !line.trimStart().startsWith("-->"))
				.join("\n")
				.trim(),
		)
		.find((s) => s.startsWith(prefix));

	if (!statement) {
		throw new Error(`No statement starting with ${prefix}`);
	}

	return statement.replace(/;$/, "");
}

const MIGRATION = findMigrationContaining(
	"project_analytics_hourly_bucket_unique",
);

const ORG_ID = "migstep-org";
const PROJECT_ID = "migstep-project";
const DEPLOYMENT_ID = "migstep-deployment";
const REPO_ID = "migstep-repo";
const USER_ID = "migstep-user";
const HOUR = "2026-04-01 09:00:00";

async function cleanup(): Promise<void> {
	await db.execute(
		sql`delete from project_analytics_hourly where project_id = ${PROJECT_ID}`,
	);
	await db.execute(
		sql`delete from github_pr_comment where repository_id = ${REPO_ID}`,
	);
	await db.execute(
		sql`delete from request_log where deployment_id = ${DEPLOYMENT_ID}`,
	);
	await db.execute(sql`delete from deployment where id = ${DEPLOYMENT_ID}`);
	await db.execute(sql`delete from project where id = ${PROJECT_ID}`);
	await db.execute(sql`delete from repository where id = ${REPO_ID}`);
	await db.execute(sql`delete from "user" where id = ${USER_ID}`);
	await db.execute(sql`delete from organization where id = ${ORG_ID}`);
}

/**
 * Insert an hourly bucket directly, bypassing the unique constraint that the
 * migration adds, so the pre-migration duplicate state can be reproduced.
 */
async function insertBucket(id: string, updatedAt: string): Promise<void> {
	await db.execute(sql`
		insert into project_analytics_hourly
			(id, project_id, deployment_id, period_start, total_requests, updated_at, created_at)
		values (${id}, ${PROJECT_ID}, ${DEPLOYMENT_ID}, ${HOUR}::timestamp, 1, ${updatedAt}::timestamp, now())
	`);
}

describe("migration data steps", () => {
	beforeEach(async () => {
		await cleanup();
		await db.execute(
			sql`insert into organization (id, name) values (${ORG_ID}, 'migstep org')`,
		);
		await db.execute(sql`
			insert into project (id, name, organization_id, deployment_url)
			values (${PROJECT_ID}, 'migstep project', ${ORG_ID}, ${`${PROJECT_ID}.example.test`})
		`);
		await db.execute(sql`
			insert into deployment (id, project_id, commit_sha, commit_message, branch, sanitized_branch, url)
			values (${DEPLOYMENT_ID}, ${PROJECT_ID}, 'sha', 'msg', 'main', 'main', ${`${DEPLOYMENT_ID}.example.test`})
		`);
	});

	afterAll(cleanup);

	describe("hourly bucket dedup", () => {
		const dedup = statementStartingWith(
			MIGRATION,
			'DELETE FROM "project_analytics_hourly"',
		);
		const addConstraint = statementStartingWith(
			MIGRATION,
			'ALTER TABLE "project_analytics_hourly" ADD CONSTRAINT',
		);

		// The constraint already exists here, so duplicates can only be created
		// by dropping it first -- which mirrors the real pre-migration state.
		beforeEach(async () => {
			await db.execute(
				sql`alter table project_analytics_hourly drop constraint if exists project_analytics_hourly_bucket_unique`,
			);
		});

		afterEach(async () => {
			await db.execute(
				sql`delete from project_analytics_hourly where project_id = ${PROJECT_ID}`,
			);
			// One test re-adds it itself, so drop before restoring.
			await db.execute(
				sql`alter table project_analytics_hourly drop constraint if exists project_analytics_hourly_bucket_unique`,
			);
			await db.execute(sql.raw(addConstraint));
		});

		test("collapses duplicates to the most recently updated row", async () => {
			await insertBucket("bucket-old", "2026-04-01T09:10:00");
			await insertBucket("bucket-new", "2026-04-01T09:20:00");

			await db.execute(sql.raw(dedup));

			const rows = await db.execute(
				sql`select id from project_analytics_hourly where project_id = ${PROJECT_ID}`,
			);
			expect((rows.rows as { id: string }[]).map((r) => r.id)).toEqual([
				"bucket-new",
			]);
		});

		test("breaks ties on identical timestamps so none survive as duplicates", async () => {
			// The tie case is the one that matters: without the id tiebreaker the
			// delete is a no-op here and the constraint below fails.
			await insertBucket("bucket-a", "2026-04-01T09:10:00");
			await insertBucket("bucket-b", "2026-04-01T09:10:00");
			await insertBucket("bucket-c", "2026-04-01T09:10:00");

			await db.execute(sql.raw(dedup));

			const rows = await db.execute(
				sql`select id from project_analytics_hourly where project_id = ${PROJECT_ID}`,
			);
			expect(rows.rows).toHaveLength(1);
		});

		test("leaves a table that has no duplicates untouched", async () => {
			await insertBucket("bucket-solo", "2026-04-01T09:10:00");

			await db.execute(sql.raw(dedup));

			const rows = await db.execute(
				sql`select id from project_analytics_hourly where project_id = ${PROJECT_ID}`,
			);
			expect((rows.rows as { id: string }[]).map((r) => r.id)).toEqual([
				"bucket-solo",
			]);
		});

		test("leaves the real ADD CONSTRAINT able to succeed", async () => {
			// Deliberately all-ties: rows written in the same aggregation pass share
			// an updated_at, which is exactly the case a naive dedup misses.
			await insertBucket("dup-1", "2026-04-01T09:10:00");
			await insertBucket("dup-2", "2026-04-01T09:10:00");
			await insertBucket("dup-3", "2026-04-01T09:10:00");

			await db.execute(sql.raw(dedup));

			// This is the statement production runs. If dedup left anything behind
			// it raises here, which at startup would exit the API process.
			await expect(db.execute(sql.raw(addConstraint))).resolves.toBeDefined();
		});
	});

	describe("pr comment dedup", () => {
		const dedup = statementStartingWith(
			MIGRATION,
			'DELETE FROM "github_pr_comment"',
		);
		const addConstraint = statementStartingWith(
			MIGRATION,
			'ALTER TABLE "github_pr_comment" ADD CONSTRAINT',
		);

		async function insertComment(
			id: string,
			commentId: number,
			updatedAt: string,
		): Promise<void> {
			await db.execute(sql`
				insert into github_pr_comment
					(id, deployment_id, repository_id, pr_number, comment_id, branch, commit_sha, updated_at, created_at)
				values (${id}, ${DEPLOYMENT_ID}, ${REPO_ID}, 7, ${commentId}, 'main', 'sha', ${updatedAt}::timestamp, now())
			`);
		}

		beforeEach(async () => {
			await db.execute(sql`
				insert into "user" (id, name, email, email_verified)
				values (${USER_ID}, 'migstep user', ${`${USER_ID}@example.test`}, false)
			`);
			await db.execute(sql`
				insert into repository
					(id, github_id, name, full_name, url, clone_url, ssh_url, user_id, default_branch, private)
				values (
					${REPO_ID}, 987654, 'migstep', 'acme/migstep',
					'https://example.test/r', 'https://example.test/r.git',
					'git@example.test:acme/migstep.git', ${USER_ID}, 'main', false
				)
			`);
		});

		test("keeps a single comment per repo/pr/branch", async () => {
			await db.execute(
				sql`alter table github_pr_comment drop constraint if exists github_pr_comment_repo_pr_branch_unique`,
			);

			await insertComment("c-old", 1, "2026-04-01T09:10:00");
			await insertComment("c-new", 2, "2026-04-01T09:20:00");
			await insertComment("c-tie", 3, "2026-04-01T09:20:00");

			await db.execute(sql.raw(dedup));

			const rows = await db.execute(
				sql`select id from github_pr_comment where repository_id = ${REPO_ID}`,
			);
			expect(rows.rows).toHaveLength(1);

			await expect(db.execute(sql.raw(addConstraint))).resolves.toBeDefined();
		});
	});

	describe("billing write-off", () => {
		const addColumn = statementStartingWith(
			MIGRATION,
			'ALTER TABLE "request_log" ADD COLUMN "billed_at"',
		);
		const dropDefault = statementStartingWith(
			MIGRATION,
			'ALTER TABLE "request_log" ALTER COLUMN "billed_at" DROP DEFAULT',
		);

		test("stamps existing rows and leaves new rows unbilled", async () => {
			// The write-off is done with a constant column default rather than an
			// UPDATE: on production's 174k-row request_log the UPDATE ran at ~74
			// rows/s, which would have meant roughly an hour inside the migration's
			// transaction. A constant default is stored as a "missing" attribute,
			// so it costs no row rewrites.
			await db.execute(
				sql`alter table request_log drop column if exists billed_at`,
			);
			await db.execute(sql`
				insert into request_log (id, deployment_id, method, path, url, headers, timestamp)
				values ('wo-existing', ${DEPLOYMENT_ID}, 'GET', '/', 'https://x.test/', '{}'::jsonb, now())
			`);

			await db.execute(sql.raw(addColumn));
			await db.execute(sql.raw(dropDefault));

			// A row that predates the migration counts as written off.
			const before = await db.execute(
				sql`select billed_at from request_log where id = 'wo-existing'`,
			);
			expect(
				(before.rows[0] as { billed_at: Date | null }).billed_at,
			).not.toBeNull();

			// A row inserted afterwards must still be billable, which is what the
			// DROP DEFAULT guarantees.
			await db.execute(sql`
				insert into request_log (id, deployment_id, method, path, url, headers, timestamp)
				values ('wo-new', ${DEPLOYMENT_ID}, 'GET', '/', 'https://x.test/', '{}'::jsonb, now())
			`);
			const after = await db.execute(
				sql`select billed_at from request_log where id = 'wo-new'`,
			);
			expect(
				(after.rows[0] as { billed_at: Date | null }).billed_at,
			).toBeNull();
		});
	});

	describe("analytics cursor seed", () => {
		test("seeds the cursor at a non-null watermark and is idempotent", async () => {
			const seed = statementStartingWith(
				MIGRATION,
				'INSERT INTO "analytics_cursor"',
			);

			// Running it twice must not raise, because migrations can be replayed
			// against a database that already has the row.
			await db.execute(sql.raw(seed));
			await db.execute(sql.raw(seed));

			const rows = await db.execute(sql`
				select last_request_log_at, last_live_log_at
				from analytics_cursor where name = 'analytics-hourly'
			`);

			expect(rows.rows).toHaveLength(1);
			const row = rows.rows[0] as {
				last_request_log_at: Date | null;
				last_live_log_at: Date | null;
			};
			// A null watermark would make the aggregator re-read all history and
			// double count it into buckets the old job already wrote.
			expect(row.last_request_log_at).not.toBeNull();
			expect(row.last_live_log_at).not.toBeNull();
		});
	});
});
