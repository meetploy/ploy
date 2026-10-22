import { Hono } from "hono";
import { describe, expect, test } from "vitest";

import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";

import { createDashboardRoutes } from "./dashboard-routes.js";

function makeStubManager(db: SqliteDatabase) {
	return {
		emulatorDb: db,
		getDatabase: () => db,
		close: () => {},
	};
}

describe("dashboard /api/projects endpoint", () => {
	test("returns empty list when workspace is not provided", async () => {
		const db = openDatabase(":memory:");
		const app = new Hono();
		createDashboardRoutes(app, makeStubManager(db), {});

		const res = await app.request("/api/projects");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { projects: unknown[] };
		expect(body.projects).toEqual([]);
	});

	test("returns the workspace project list with bindings + workerUrl", async () => {
		const db = openDatabase(":memory:");
		const app = new Hono();
		createDashboardRoutes(
			app,
			makeStubManager(db),
			{
				db: { DB: "default" },
				queue: { TASKS: "tasks" },
			},
			{
				workspace: [
					{
						name: "api",
						dir: "/r/apps/api",
						workerUrl: "http://localhost:8787",
						config: { kind: "worker", db: { DB: "default" } },
					},
					{
						name: "web",
						dir: "/r/apps/web",
						workerUrl: "http://localhost:8788",
						config: { kind: "worker", queue: { TASKS: "tasks" } },
					},
				],
			},
		);

		const res = await app.request("/api/projects");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			projects: Array<{
				name: string;
				workerUrl: string | null;
				bindings: { db?: Record<string, string> };
			}>;
		};
		expect(body.projects).toHaveLength(2);
		expect(body.projects[0].name).toBe("api");
		expect(body.projects[0].workerUrl).toBe("http://localhost:8787");
		expect(body.projects[0].bindings.db).toEqual({ DB: "default" });
		expect(body.projects[1].name).toBe("web");
	});

	test("/api/projects/:name/config returns 404 for unknown project", async () => {
		const db = openDatabase(":memory:");
		const app = new Hono();
		createDashboardRoutes(
			app,
			makeStubManager(db),
			{},
			{
				workspace: [
					{
						name: "api",
						dir: "/r/api",
						config: { kind: "worker" },
					},
				],
			},
		);

		const ok = await app.request("/api/projects/api/config");
		expect(ok.status).toBe(200);

		const notFound = await app.request("/api/projects/missing/config");
		expect(notFound.status).toBe(404);
	});
});
