import { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	test,
	vi,
} from "vitest";

import {
	closeDatabase,
	db,
	eq,
	OrganizationStatus,
	RequestLogs,
	tables,
} from "@meetploy/db";
import { createDiagnosticMiddleware } from "@meetploy/instrumentation";

import {
	killBrokers,
	startBroker,
	startServices,
} from "./broker-process.test-helpers.js";
import {
	callAs,
	recordLines,
	type SeededProject,
	seedProject,
} from "./request-logs.test-helpers.js";
import { stateRoutes } from "./routes/state.js";
import { clearExpiredStateEntries } from "./state-sweeper.js";

// The sweep looks at every state it finds.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const app = new Hono();
app.use("*", createDiagnosticMiddleware("broker"));
app.route("/state", stateRoutes);

const SECONDS = 1000;
const START = new Date("2026-01-01T10:20:30.000Z");
const stateOf = ({ projectId }: SeededProject) => `state-of-${projectId}`;
const inSeconds = (seconds: number) =>
	Math.floor(Date.now() / SECONDS) + seconds;

let off: SeededProject;
let full: SeededProject;
let files: Map<string, DatabaseSync>;
let billed: string[];
let unreachable: string | undefined;

/** Answers like the DB service, with a real database per state. */
function answer(_url: string, init: RequestInit): Response {
	const { databaseId, organizationId, method, query, params } = JSON.parse(
		init.body as string,
	) as {
		databaseId: string;
		organizationId?: string;
		method: string;
		query: string;
		params?: (string | number | null)[];
	};
	if (databaseId === unreachable) {
		return new Response(`${databaseId} is busy`, { status: 503 });
	}
	const file = files.get(databaseId) ?? new DatabaseSync(":memory:");
	files.set(databaseId, file);
	if (organizationId) {
		billed.push(organizationId);
	}
	try {
		if (method === "exec") {
			file.exec(query);
			return Response.json({ results: [], success: true });
		}
		const statement = file.prepare(query);
		if (/^\s*SELECT/.test(query)) {
			const results = statement.all(...(params ?? []));
			return Response.json({
				results,
				success: true,
				meta: { rows_read: results.length, rows_written: 0 },
			});
		}
		const { changes } = statement.run(...(params ?? []));
		return Response.json({
			results: [],
			success: true,
			meta: { rows_read: 0, rows_written: Number(changes) },
		});
	} catch (error) {
		return new Response((error as Error).message, { status: 500 });
	}
}

const set = async (project: SeededProject, key: string, expiration?: number) =>
	await callAs(app, project, "/state/set", {
		stateId: stateOf(project),
		stateName: "default",
		key,
		value: "value",
		expiration,
	});

const keys = (project: SeededProject) =>
	files
		.get(stateOf(project))!
		.prepare("select key from kv order by key")
		.all()
		.map(({ key }) => key);

const stateRow = async (project: SeededProject) =>
	await db.query.state.findFirst({ where: { id: stateOf(project) } });

beforeAll(async () => {
	off = await seedProject(RequestLogs.OFF);
	full = await seedProject(RequestLogs.FULL);
});

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: START });
	vi.stubGlobal("fetch", vi.fn(answer));
	files = new Map();
	billed = [];
	unreachable = undefined;
	await db.delete(tables.state);
	await db.insert(tables.state).values(
		[off, full].map((project) => ({
			id: stateOf(project),
			name: "default",
			organizationId: project.organizationId,
			createdAt: new Date("2025-01-01T00:00:00.000Z"),
			updatedAt: new Date("2025-01-01T00:00:00.000Z"),
		})),
	);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

afterAll(async () => {
	await closeDatabase();
	await database.drop();
});

test("an entry of a project with request logs off is deleted once it expired", async () => {
	for (const project of [off, full]) {
		await set(project, "kept");
		await set(project, "short", inSeconds(60));
		await set(project, "long", inSeconds(7200));
	}
	await clearExpiredStateEntries();
	expect(keys(off)).toEqual(["kept", "long", "short"]);

	vi.setSystemTime(START.getTime() + 60 * SECONDS);
	await clearExpiredStateEntries();
	expect(keys(off)).toEqual(["kept", "long"]);
	expect(keys(full)).toEqual(["kept", "long", "short"]);
});

test("only an entry that expires has them deleted, without the time of the request", async () => {
	await set(off, "kept");
	expect(await stateRow(off)).toMatchObject({ clearExpired: false });

	await set(off, "short", inSeconds(60));
	await set(full, "short", inSeconds(60));
	expect(await stateRow(off)).toMatchObject({
		clearExpired: true,
		updatedAt: new Date("2025-01-01T00:00:00.000Z"),
	});
	expect(await stateRow(full)).toMatchObject({ clearExpired: false });
});

test("more entries than one statement deletes go in one sweep, which bills nobody", async () => {
	await set(off, "kept", inSeconds(7200));
	const insert = files
		.get(stateOf(off))!
		.prepare("insert into kv (key, value, expiration) values (?, 'value', ?)");
	for (let index = 0; index < 2500; index++) {
		insert.run(`short-${index}`, inSeconds(60));
	}
	billed = [];
	vi.setSystemTime(START.getTime() + 61 * SECONDS);
	await clearExpiredStateEntries();
	expect(keys(off)).toEqual(["kept"]);
	expect(billed).toEqual([]);
});

test("a state that cannot be reached holds up no other and is not named", async () => {
	await set(off, "short", inSeconds(60));
	await db.insert(tables.state).values({
		id: "a-first",
		name: "first",
		organizationId: off.organizationId,
		clearExpired: true,
	});
	unreachable = "a-first";
	const lines = recordLines();
	vi.setSystemTime(START.getTime() + 61 * SECONDS);
	await clearExpiredStateEntries();
	expect(keys(off)).toEqual([]);
	expect(lines.join("\n")).toContain("Could not delete expired state entries");
	expect(lines.join("\n")).not.toContain("a-first");
});

test("the entries of a deleted project are deleted too", async () => {
	await set(off, "short", inSeconds(60));
	await db
		.update(tables.organization)
		.set({ status: OrganizationStatus.DELETED })
		.where(eq(tables.organization.id, off.organizationId));
	vi.setSystemTime(START.getTime() + 61 * SECONDS);
	await clearExpiredStateEntries();
	expect(keys(off)).toEqual([]);
});

test("a broker deletes them when it starts", async () => {
	await set(off, "kept");
	await set(off, "short", inSeconds(60));
	vi.useRealTimers();
	vi.unstubAllGlobals();
	const services = await startServices(off.deploymentHost);
	services.query = (query, params) =>
		files
			.get(stateOf(off))!
			.prepare(query)
			.all(...params) as never;
	try {
		await startBroker(services);
		await vi.waitFor(() => expect(keys(off)).toEqual(["kept"]), {
			timeout: 10_000,
		});
	} finally {
		await killBrokers();
		services.close();
	}
}, 60_000);
