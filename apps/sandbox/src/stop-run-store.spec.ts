import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { db, eq, tables } from "@meetploy/db";

import type { SandboxStore } from "@meetploy/sandbox-core";

// Real PostgreSQL: what decides between a stop and a command is one statement each.
vi.stubEnv("SANDBOX_PROVIDER", "docker");
const { dbStore } = await import("./manager.js");
const runs: NonNullable<SandboxStore["runs"]> = dbStore.runs!;

const suffix = randomUUID().slice(0, 8);
const organizationId = `stop-org-${suffix}`;
const projectId = `stop-project-${suffix}`;

beforeAll(async () => {
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Stop" });
	await db.insert(tables.project).values({
		id: projectId,
		name: "Stop",
		organizationId,
		deploymentUrl: `https://${projectId}.test`,
	});
});
afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	vi.unstubAllEnvs();
});

/** A running sandbox as the manager leaves it, and how to read it again. */
async function running(externalId: string) {
	const scope = {
		organizationId,
		projectId,
		bindingName: "SANDBOX",
		externalId,
	};
	const { id } = await dbStore.create(scope, {
		image: "image",
		volumeName: "volume",
		sleepAfterS: 600,
		keepAlive: false,
	});
	await dbStore.update(id, { status: "running", containerId: "handle" });
	const read = async () => (await dbStore.find(scope))!;
	return { id, read, record: await read() };
}
/** The next use must fall into another millisecond, as it does in reality. */
const later = async () =>
	await new Promise((resolve) => setTimeout(resolve, 5));

describe("a stop against a command, in the database", () => {
	test("the stop wins while nobody used it, and does not count as a use", async () => {
		const { id, read, record } = await running("unused");
		await later();
		expect(await runs.moveStatus(id, "running", "stopped", record)).toBe(true);
		expect(await read()).toEqual({ ...record, status: "stopped" });
		expect(await runs.touch(id)).toBe(false);
		expect(await read()).toEqual({ ...record, status: "stopped" });
		expect(await runs.moveStatus(id, "stopped", "running")).toBe(true);
		expect(await read()).toEqual(record);
	});

	test("a use before it wins, and so does another status", async () => {
		const { id, read, record } = await running("used");
		await later();
		expect(await runs.touch(id)).toBe(true);
		const used = await read();
		expect(used.lastActiveAt.getTime()).toBeGreaterThan(
			record.lastActiveAt.getTime(),
		);
		expect(await runs.moveStatus(id, "running", "stopped", record)).toBe(false);
		expect(await runs.moveStatus(id, "provisioning", "stopped", used)).toBe(
			false,
		);
		expect(await read()).toEqual(used);
	});

	test("of both at once exactly one wins", async () => {
		const { id, read, record } = await running("race");
		for (let round = 0; round < 20; round++) {
			await dbStore.update(id, { status: "running" });
			const before = await read();
			await later();
			const [stopped, used] = await Promise.all([
				runs.moveStatus(id, "running", "stopped", before),
				runs.touch(id),
			]);
			expect([stopped, used].filter(Boolean)).toHaveLength(1);
			expect((await read()).status).toBe(stopped ? "stopped" : "running");
		}
		expect(record.status).toBe("running");
	});

	test("only the named sandbox changes", async () => {
		const first = await running("one");
		const other = await running("two");
		await runs.moveStatus(first.id, "running", "stopped", first.record);
		await runs.touch(first.id);
		expect(await other.read()).toEqual(other.record);
	});
});
