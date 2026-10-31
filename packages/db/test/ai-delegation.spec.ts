import { readFile, readdir } from "node:fs/promises";

import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
	consumeAIDelegation,
	handleAIDelegation,
} from "../../tools/src/ai-delegation.js";
import { relations } from "../src/relations.js";

import type { db as Database } from "../src/db.js";
import type { AITokenPayload } from "@meetploy/shared";

const state = vi.hoisted(() => ({
	database: undefined as unknown as Omit<typeof Database, "$client">,
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	db: new Proxy(
		{},
		{
			get: (_target, key) => {
				const value = Reflect.get(state.database, key);
				return typeof value === "function" ? value.bind(state.database) : value;
			},
		},
	),
}));

// Opt-in fixture uses only a local PostgreSQL connection and a session-local temp table.
describe.skipIf(process.env.PLOY_AI_DELEGATION_DB_TEST !== "1")(
	"AI delegation PostgreSQL reservations",
	() => {
		const client = new pg.Client({
			host: "127.0.0.1",
			port: 5433,
			user: "postgres",
			password: "pw",
			database: "ploy",
			connectionTimeoutMillis: 5000,
		});
		beforeAll(async () => {
			await client.connect();
			const migration = await delegationMigrationCreateSQL();
			const create = migration.replace(
				'CREATE TABLE "ai_delegation"',
				'CREATE TEMP TABLE "ai_delegation"',
			);
			await client.query(create);
			state.database = drizzle({ client, relations });
		});
		afterAll(async () => {
			await client.end();
		});
		async function grant(
			id: string,
			options: {
				maxRequests?: number;
				rate?: { requests: number; windowSeconds: number };
			} = {},
		): Promise<AITokenPayload> {
			const exp = Date.now() + 60_000;
			await client.query(
				"INSERT INTO ai_delegation (id,project_id,deployment_id,tenant_id,task_id,expires_at) VALUES ($1,'project','deployment','tenant','task',$2)",
				[id, new Date(exp)],
			);
			return {
				typ: "ai-delegated",
				projectId: "project",
				deploymentId: "deployment",
				exp,
				delegation: {
					grantId: id,
					tenantId: "tenant",
					taskId: "task",
					models: ["allowed/model"],
					...options,
				},
			};
		}
		it("admits exactly maxRequests concurrent reservations and never replays unused work", async () => {
			const payload = await grant("limited", { maxRequests: 3 });
			const attempts = await Promise.all(
				Array.from({ length: 20 }, () => consumeAIDelegation(payload)),
			);
			expect(attempts.filter((result) => result === undefined)).toHaveLength(3);
			expect(attempts.filter((result) => result?.status === 429)).toHaveLength(
				17,
			);
			expect(
				(
					await client.query(
						"SELECT request_count FROM ai_delegation WHERE id='limited'",
					)
				).rows[0].request_count,
			).toBe(3);
		});
		it("uses an atomic shared fixed-window rate counter and renews only after the window", async () => {
			const payload = await grant("rate", {
				rate: { requests: 2, windowSeconds: 10 },
			});
			const attempts = await Promise.all(
				Array.from({ length: 15 }, () => consumeAIDelegation(payload)),
			);
			expect(attempts.filter((result) => result === undefined)).toHaveLength(2);
			await client.query(
				"UPDATE ai_delegation SET rate_window_start=now()-interval '11 seconds' WHERE id='rate'",
			);
			expect(await consumeAIDelegation(payload)).toBeUndefined();
			expect(
				(
					await client.query(
						"SELECT request_count,rate_window_count FROM ai_delegation WHERE id='rate'",
					)
				).rows[0],
			).toEqual({ request_count: 3, rate_window_count: 1 });
		});
		it("durably revokes across requests, rejects foreign owners, and supports project-only parents", async () => {
			const payload = await grant("revoked");
			const request = () =>
				new Request("https://ploy.test/ai/delegate/revoke", {
					method: "POST",
					headers: { authorization: "Bearer owner" },
					body: JSON.stringify({ grantId: "revoked" }),
				});
			expect(
				(
					await handleAIDelegation(
						request(),
						{ projectId: "foreign", exp: Date.now() + 60_000 },
						"/delegate/revoke",
					)
				).status,
			).toBe(404);
			expect(
				(
					await handleAIDelegation(
						request(),
						{
							projectId: "project",
							deploymentId: "foreign",
							exp: Date.now() + 60_000,
						},
						"/delegate/revoke",
					)
				).status,
			).toBe(404);
			expect(await consumeAIDelegation(payload)).toBeUndefined();
			expect(
				(
					await handleAIDelegation(
						request(),
						{ projectId: "project", exp: Date.now() + 60_000 },
						"/delegate/revoke",
					)
				).status,
			).toBe(200);
			expect((await consumeAIDelegation(payload))?.status).toBe(403);
			expect(
				(
					await client.query(
						"SELECT revoked_at FROM ai_delegation WHERE id='revoked'",
					)
				).rows[0].revoked_at,
			).toBeInstanceOf(Date);
		});
		it("rejects expiry, tenant/task/project/deployment mismatches and missing grants", async () => {
			const payload = await grant("scope");
			for (const patch of [
				{ projectId: "foreign" },
				{ deploymentId: "foreign" },
				{ delegation: { ...payload.delegation!, tenantId: "foreign" } },
				{ delegation: { ...payload.delegation!, taskId: "foreign" } },
				{ delegation: { ...payload.delegation!, grantId: "missing" } },
			]) {
				expect(
					(await consumeAIDelegation({ ...payload, ...patch }))?.status,
				).toBe(403);
			}
			await client.query(
				"UPDATE ai_delegation SET expires_at=now()-interval '1 second' WHERE id='scope'",
			);
			expect((await consumeAIDelegation(payload))?.status).toBe(403);
		});
	},
);
async function delegationMigrationCreateSQL(): Promise<string> {
	const root = new URL("../migrations/", import.meta.url);
	const directories = (await readdir(root, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && /^\d/.test(entry.name))
		.sort((a, b) => b.name.localeCompare(a.name));
	for (const directory of directories) {
		const migration = await readFile(
			new URL(directory.name + "/migration.sql", root),
			"utf8",
		);
		const statement = migration
			.split("--> statement-breakpoint")
			.map((part) => part.trim())
			.find((part) => part.startsWith('CREATE TABLE "ai_delegation" ('));
		if (statement) {
			return statement;
		}
	}
	throw new Error("No generated ai_delegation CREATE TABLE migration found");
}
