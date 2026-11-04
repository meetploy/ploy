/* eslint-disable @typescript-eslint/no-dynamic-delete -- Restore every explicitly pinned fixture environment key. */
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type * as DatabaseSchema from "../src/schema.js";

let tables: typeof DatabaseSchema;
let roles: typeof DatabaseSchema.OrganizationRole;
let client: Client | undefined;
let orm: ReturnType<typeof drizzle>;
const enabled = process.env.PLOY_RESOURCE_OWNER_PG_TEST === "1";
const previous: Record<string, string | undefined> = {};
async function initializeMembershipFixture() {
	const raw = enabled
		? process.env.PLOY_RESOURCE_OWNER_TEST_DATABASE_URL
		: "postgres://PUBLIC:PUBLIC@127.0.0.1:9/unused";
	if (!raw) {
		throw Error("Explicit owned PostgreSQL target required");
	}
	const target = new URL(raw);
	if (
		enabled &&
		(target.hostname !== "127.0.0.1" ||
			!target.port ||
			target.port === "9" ||
			target.pathname !== "/resource_owner_aba" ||
			target.username !== "ploy_test")
	) {
		throw Error("Unexpected owned PostgreSQL fixture target");
	}
	const pins: Record<string, string> = {
		DATABASE_URL: raw,
		REDIS_URL: "redis://127.0.0.1:9",
	};
	for (const family of ["EDGE_REDIS", "REDIS", "REDIS_STREAMS"]) {
		for (const [key, value] of Object.entries({
			HOST: "127.0.0.1",
			PORT: "9",
			PASSWORD: "PUBLIC-unused",
		})) {
			pins[`${family}_${key}`] = value;
		}
	}
	for (const [key, value] of Object.entries(pins)) {
		previous[key] = process.env[key];
		process.env[key] = value;
	}
	tables = await import("../src/schema.js");
	roles = tables.OrganizationRole;
	client = new Client({
		connectionString: raw,
		application_name: "resource-owner-aba-owned",
		connectionTimeoutMillis: 5000,
		query_timeout: 5000,
	});
	orm = drizzle({ client });
	if (enabled) {
		await client.connect();
		const actual = await client.query(
			"SELECT current_database() AS db,current_user AS actor,inet_server_port() AS port,current_setting('application_name') AS application",
		);
		expect(actual.rows[0]).toEqual({
			db: "resource_owner_aba",
			actor: "ploy_test",
			port: 5432,
			application: "resource-owner-aba-owned",
		});
		await client.query(
			"CREATE TEMP TABLE user_organization(id text PRIMARY KEY,created_at timestamp NOT NULL DEFAULT now(),updated_at timestamp NOT NULL DEFAULT now(),user_id text NOT NULL,organization_id text NOT NULL,role text NOT NULL)",
		);
	}
}
beforeAll(initializeMembershipFixture);
afterAll(async () => {
	if (enabled) {
		await client?.end();
	}
	for (const [key, value] of Object.entries(previous)) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
});
function stampRenderingTests() {
	it("actual Drizzle role UPDATE renders the monotonic security stamp", () => {
		const query = orm
			.update(tables.userOrganization)
			.set({ role: roles.VIEWER })
			.where(eq(tables.userOrganization.id, "PUBLIC-member"))
			.toSQL();
		expect(query.sql).toContain(
			"greatest(clock_timestamp() AT TIME ZONE 'UTC', \"user_organization\".\"updated_at\" + interval '1 millisecond')",
		);
	});
	it("actual seed-style Drizzle UPSERT also renders the monotonic stamp", () => {
		const query = orm
			.insert(tables.userOrganization)
			.values({
				id: "PUBLIC-member",
				userId: "PUBLIC-user",
				organizationId: "PUBLIC-org",
				role: roles.OWNER,
			})
			.onConflictDoUpdate({
				target: tables.userOrganization.id,
				set: { role: roles.OWNER },
			})
			.toSQL();
		expect(query.sql).toContain(
			"greatest(clock_timestamp() AT TIME ZONE 'UTC', \"user_organization\".\"updated_at\" + interval '1 millisecond')",
		);
	});
}
describe("resource-owner membership stamp SQL rendering", stampRenderingTests);
const pg = enabled ? describe : describe.skip;
function registerMembershipPgTests() {
	it("two real ORM role flips under a backwards clock relation invalidate the saved grant stamp", async () => {
		const original = "2050-01-01T00:00:00.000Z";
		await client!.query(
			"INSERT INTO user_organization(id,user_id,organization_id,role,updated_at) VALUES($1,$2,$3,$4,$5)",
			["PUBLIC-member", "PUBLIC-user", "PUBLIC-org", "owner", original],
		);
		const [demoted] = await orm
			.update(tables.userOrganization)
			.set({ role: roles.VIEWER })
			.where(eq(tables.userOrganization.id, "PUBLIC-member"))
			.returning();
		const [restored] = await orm
			.update(tables.userOrganization)
			.set({ role: roles.OWNER })
			.where(eq(tables.userOrganization.id, "PUBLIC-member"))
			.returning();
		expect(demoted.updatedAt.toISOString()).toBe("2050-01-01T00:00:00.001Z");
		expect(restored.updatedAt.toISOString()).toBe("2050-01-01T00:00:00.002Z");
		expect(restored.updatedAt.toISOString()).not.toBe(original);
		const equalAndBackwards = await client!.query(
			"SELECT greatest($1::timestamp,$2::timestamp+interval '1 millisecond') AT TIME ZONE 'UTC' AS same_ms,greatest($3::timestamp,$2::timestamp+interval '1 millisecond') AT TIME ZONE 'UTC' AS backwards",
			[original, original, "2049-12-31T23:59:59Z"],
		);
		expect(equalAndBackwards.rows[0].same_ms.toISOString()).toBe(
			"2050-01-01T00:00:00.001Z",
		);
		expect(equalAndBackwards.rows[0].backwards.toISOString()).toBe(
			"2050-01-01T00:00:00.001Z",
		);
	});
	it("actual seed-style upsert advances and membership replacement cannot reuse the old grant identity", async () => {
		const [upserted] = await orm
			.insert(tables.userOrganization)
			.values({
				id: "PUBLIC-member",
				userId: "PUBLIC-user",
				organizationId: "PUBLIC-org",
				role: roles.OWNER,
			})
			.onConflictDoUpdate({
				target: tables.userOrganization.id,
				set: { role: roles.OWNER },
			})
			.returning();
		expect(upserted.updatedAt.toISOString()).toBe("2050-01-01T00:00:00.003Z");
		await orm
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.id, "PUBLIC-member"));
		const [replacement] = await orm
			.insert(tables.userOrganization)
			.values({
				userId: "PUBLIC-user",
				organizationId: "PUBLIC-org",
				role: roles.OWNER,
			})
			.returning();
		expect(replacement.id).not.toBe("PUBLIC-member");
	});
}
pg(
	"ACTUAL isolated owned PostgreSQL membership ABA",
	registerMembershipPgTests,
);
