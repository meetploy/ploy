import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	closeDatabase,
	db,
	eq,
	OrganizationPlan,
	ProjectStatus,
	sql,
	tables,
} from "@meetploy/db";
import {
	REQUEST_LOGS_CHANGE_SECONDS,
	REQUEST_LOGS_SETTING_ID,
} from "@meetploy/shared";

import { projects } from "./projects.js";

import type { ServerTypes } from "@/vars.js";
import type { OrganizationRole } from "@meetploy/db";

// The switch for the installation is one row, so this needs its own database.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const organizationId = randomUUID();
const projectId = randomUUID();
const members = {
	owner: randomUUID(),
	admin: randomUUID(),
	developer: randomUUID(),
	viewer: randomUUID(),
	stranger: randomUUID(),
};
type Member = keyof typeof members;

const OFF = { requestLogs: "off", confirmRecordingStops: true };
const FULL = { requestLogs: "full" };

let currentUser: string | undefined;
const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	if (currentUser) {
		c.set("user", { id: currentUser } as ServerTypes["Variables"]["user"]);
	}
	await next();
});
app.route("/projects", projects);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

interface Setting {
	requestLogs: string;
	available: boolean;
	retentionDays: number;
	appliesAt: string | null;
	changes: {
		oldValue: string;
		newValue: string;
		createdAt: string;
		user: { id: string; name: string } | null;
	}[];
}

async function read(member: Member): Promise<Response> {
	currentUser = members[member];
	return await app.request(`/projects/${projectId}/request-log-setting`);
}

async function change(member: Member, body: unknown): Promise<Response> {
	currentUser = members[member];
	return await app.request(`/projects/${projectId}/request-log-setting`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function stored() {
	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId } },
		columns: { requestLogs: true },
	});
	const changes = await db.query.projectRequestLogsChange.findMany();
	return { requestLogs: project?.requestLogs, changes: changes.length };
}

async function allowOff(enabled: boolean): Promise<void> {
	await db
		.insert(tables.systemSetting)
		.values({ id: REQUEST_LOGS_SETTING_ID, enabled })
		.onConflictDoUpdate({ target: tables.systemSetting.id, set: { enabled } });
}

beforeAll(async () => {
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Fixture" });
	for (const [role, id] of Object.entries(members)) {
		await db
			.insert(tables.user)
			.values({ id, name: role, email: `${id}@example.test` });
		if (role !== "stranger") {
			await db.insert(tables.userOrganization).values({
				userId: id,
				organizationId,
				role: role as OrganizationRole,
			});
		}
	}
	await db.insert(tables.project).values({
		id: projectId,
		name: "fixture",
		organizationId,
		deploymentUrl: projectId,
	});
});

beforeEach(async () => {
	await db.delete(tables.projectRequestLogsChange);
	await db.delete(tables.systemSetting);
	await db
		.update(tables.project)
		.set({ requestLogs: sql`default`, status: ProjectStatus.ACTIVE });
});

afterEach(() => {
	vi.useRealTimers();
});

afterAll(async () => {
	await closeDatabase();
	await database.drop();
});

describe("the request logs setting", () => {
	it("is full for a project that never changed it", async () => {
		const response = await read("viewer");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			requestLogs: "full",
			available: false,
			retentionDays: 3,
			appliesAt: null,
			changes: [],
		});
	});

	it("says how long the stored request logs of the project are kept", async () => {
		const keptFor = async (values: {
			plan?: OrganizationPlan;
			logRetentionDays?: number | null;
		}) => {
			await db.update(tables.organization).set(values);
			return ((await (await read("viewer")).json()) as Setting).retentionDays;
		};
		expect(await keptFor({ plan: OrganizationPlan.PRO })).toBe(90);
		expect(await keptFor({ logRetentionDays: 14 })).toBe(14);
		expect(
			await keptFor({ plan: OrganizationPlan.FREE, logRetentionDays: null }),
		).toBe(3);
	});

	it("cannot be turned off before an operator allows it", async () => {
		expect((await change("owner", OFF)).status).toBe(409);
		await allowOff(false);
		expect((await change("owner", OFF)).status).toBe(409);
		expect(await stored()).toEqual({ requestLogs: "full", changes: 0 });
	});

	it("can always be turned back to full", async () => {
		await allowOff(true);
		await change("owner", OFF);
		await allowOff(false);
		expect((await change("owner", FULL)).status).toBe(200);
		expect(await stored()).toEqual({ requestLogs: "full", changes: 2 });
	});

	it.each([
		{ requestLogs: "off" },
		{ requestLogs: "off", confirmRecordingStops: false },
		{ requestLogs: "off", confirmRecordingStops: "true" },
		{ requestLogs: "off", confirmation: true },
		{ requestLogs: "none", confirmRecordingStops: true },
	])("is not turned off without the confirmation: %o", async (body) => {
		await allowOff(true);
		expect((await change("owner", body)).status).toBe(400);
		expect(await stored()).toEqual({ requestLogs: "full", changes: 0 });
	});

	it.each([
		["developer", 403],
		["viewer", 403],
		["stranger", 404],
	] as const)("cannot be changed by a %s", async (member, status) => {
		await allowOff(true);
		const response = await change(member, OFF);
		expect(response.status).toBe(status);
		expect(await stored()).toEqual({ requestLogs: "full", changes: 0 });
	});

	it("is only shown to members of the organization", async () => {
		expect((await read("stranger")).status).toBe(404);
		currentUser = undefined;
		const response = await app.request(
			`/projects/${projectId}/request-log-setting`,
		);
		expect(response.status).toBe(401);
	});

	it("records every change with its author, and no change twice", async () => {
		await allowOff(true);
		const first = (await (await change("owner", OFF)).json()) as Setting;
		expect(first).toMatchObject({ requestLogs: "off", available: true });
		await change("admin", OFF);
		await change("admin", FULL);

		const setting = (await (await read("viewer")).json()) as Setting;
		expect(setting.requestLogs).toBe("full");
		expect(
			setting.changes.map(({ oldValue, newValue, user }) => [
				oldValue,
				newValue,
				user,
			]),
		).toEqual([
			["off", "full", { id: members.admin, name: "admin" }],
			["full", "off", { id: members.owner, name: "owner" }],
		]);
	});

	it("says until when a change takes effect", async () => {
		await allowOff(true);
		const setting = (await (await change("owner", OFF)).json()) as Setting;
		const changedAt = Date.parse(setting.changes[0].createdAt);
		const appliesAt = changedAt + REQUEST_LOGS_CHANGE_SECONDS * 1000;
		expect(setting.appliesAt).toBe(new Date(appliesAt).toISOString());

		vi.useFakeTimers({ toFake: ["Date"], now: appliesAt + 1 });
		expect(await (await read("owner")).json()).toMatchObject({
			appliesAt: null,
		});
	});

	it("does not change if the change cannot be recorded", async () => {
		await allowOff(true);
		await db.execute(sql`create function refuse() returns trigger
			language plpgsql as $$ begin raise exception 'refused'; end $$`);
		await db.execute(sql`create trigger refuse before insert
			on project_request_logs_change execute function refuse()`);
		try {
			expect((await change("owner", OFF)).status).toBe(500);
		} finally {
			await db.execute(sql`drop function refuse() cascade`);
		}
		expect(await stored()).toEqual({ requestLogs: "full", changes: 0 });
	});

	it("records one change when two people make it at once", async () => {
		await allowOff(true);
		await Promise.all([
			change("owner", OFF),
			change("admin", OFF),
			change("owner", OFF),
		]);
		expect(await stored()).toEqual({ requestLogs: "off", changes: 1 });
	});

	it("is gone with a deleted project", async () => {
		await allowOff(true);
		await db
			.update(tables.project)
			.set({ status: ProjectStatus.DELETED })
			.where(eq(tables.project.id, projectId));
		expect((await read("owner")).status).toBe(404);
		expect((await change("owner", OFF)).status).toBe(404);
	});
});
