import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { db, eq, tables } from "@meetploy/db";
import {
	SandboxManager,
	type SandboxRuntime,
	type SandboxStore,
} from "@meetploy/sandbox-core";

// Two service instances as during a rolling update: each has its own memory,
// both use the same real PostgreSQL and the same provider.
vi.stubEnv("SANDBOX_PROVIDER", "docker");
const { dbStore } = await import("./manager.js");
const { startBackgroundWork } = await import("./background-work.js");

const suffix = randomUUID().slice(0, 8);
const organizationId = `two-org-${suffix}`;
const projectId = `two-project-${suffix}`;

beforeAll(async () => {
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Two" });
	await db.insert(tables.project).values({
		id: projectId,
		name: "Two",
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

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function setup(externalId: string) {
	const scope = {
		organizationId,
		projectId,
		bindingName: "SANDBOX",
		externalId,
	};
	let isUp = true;
	const events: string[] = [];
	const runtime = {
		name: "fixture",
		workdir: "/workspace",
		procDir: "/processes",
		secretEnvFile: "/secret.env",
		isAvailable: async () => true,
		state: vi.fn(async () => (isUp ? ("running" as const) : "exited")),
		startedAt: async () => null,
		launch: vi.fn(async () => {
			events.push("launch");
			isUp = true;
			return "machine";
		}),
		exec: vi.fn(async (_handle: string, command: string) => {
			if (command.includes("customer-command")) {
				events.push(isUp ? "command" : "command on a stopped machine");
			}
			return { stdout: "", stderr: "", exitCode: 0 };
		}),
		execStream: () => {
			throw new Error("unused");
		},
		execDetached: async () => {},
		writeFile: async () => {},
		stop: vi.fn(async () => {
			isUp = false;
			events.push("stop");
		}),
		destroy: async () => {},
	} satisfies SandboxRuntime;
	// The shared test database holds sandboxes of other tests too.
	const store: SandboxStore = {
		...dbStore,
		listIdle: async () =>
			(await dbStore.listIdle!()).filter(
				(record) =>
					record.projectId === projectId && record.externalId === externalId,
			),
	};
	const instance = () =>
		new SandboxManager({
			store,
			runtime,
			prepareLaunch: async () => ({ env: {} }),
			logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		});
	const read = async () => (await dbStore.find(scope))!;
	return {
		scope,
		runtime,
		events,
		read,
		old: instance(),
		next: instance(),
		newest: instance(),
		/** A machine unused for an hour, with a record as it was left. */
		async idle(status: "running" | "provisioning" = "running") {
			const { id } = await dbStore.create(scope, {
				image: "image",
				volumeName: "volume",
				sleepAfterS: 600,
				keepAlive: false,
			});
			await dbStore.update(id, { status, containerId: "machine" });
			await db
				.update(tables.sandbox)
				.set({ lastActiveAt: new Date(Date.now() - 3_600_000) })
				.where(eq(tables.sandbox.id, id));
		},
	};
}

const pause = async (ms: number) =>
	await new Promise((resolve) => setTimeout(resolve, ms));

describe("commands and suspends on two instances", () => {
	test("a command waits for the other instance's suspend, then succeeds", async () => {
		const { scope, runtime, events, idle, old, next, read } = setup("suspend");
		await idle();
		const isStopping = deferred();
		const mayStop = deferred();
		const stop = runtime.stop.getMockImplementation()!;
		runtime.stop.mockImplementationOnce(async () => {
			isStopping.resolve();
			await mayStop.promise;
			await stop();
		});
		const sweep = old.suspendIdle();
		await isStopping.promise;
		// The machine still runs, yet no command may reach it any more.
		const command = next.exec(scope, "customer-command");
		await pause(700);
		expect(events).toEqual([]);
		mayStop.resolve();
		expect(await sweep).toBe(1);
		expect(await command).toMatchObject({ success: true });
		expect(events).toEqual(["stop", "launch", "command"]);
		expect((await read()).status).toBe("running");
	});

	test("a command that came first keeps the machine running", async () => {
		const { scope, runtime, events, idle, old, next } = setup("command");
		await idle();
		const exec = runtime.exec.getMockImplementation()!;
		// It comes while the sweeper looks for background processes.
		runtime.exec.mockImplementationOnce(async (handle, command) => {
			await next.exec(scope, "customer-command");
			return await exec(handle, command);
		});
		expect(await old.suspendIdle()).toBe(0);
		expect(events).toEqual(["command"]);
	});

	test("queued callers wait for the other instance's lock once in total", async () => {
		const { scope, runtime, idle, next } = setup("queued");
		await idle("provisioning");
		const mayEnd = deferred();
		const isHeld = deferred();
		const other = dbStore.withLifecycleLock!(scope, async () => {
			isHeld.resolve();
			await mayEnd.promise;
		});
		await isHeld.promise;
		const startedAt = Date.now();
		const callers = await Promise.allSettled(
			Array.from({ length: 4 }, () => next.exec(scope, "customer-command")),
		);
		expect(Date.now() - startedAt).toBeLessThan(25_000);
		expect(callers.map((caller) => caller.status)).toEqual(
			Array.from({ length: 4 }, () => "rejected"),
		);
		expect(runtime.exec).not.toHaveBeenCalled();
		mayEnd.resolve();
		await other;
		expect(await next.exec(scope, "customer-command")).toMatchObject({
			success: true,
		});
	}, 60_000);

	test("a first use on both at once creates one machine", async () => {
		const { scope, runtime, events, old, next } = setup("first");
		await Promise.all([
			old.exec(scope, "customer-command"),
			next.exec(scope, "customer-command"),
		]);
		expect(runtime.launch).toHaveBeenCalledTimes(1);
		expect(events).toEqual(["launch", "command", "command"]);
	});

	test("the next sweep finishes a suspend whose instance died", async () => {
		const { events, idle, next, read } = setup("died");
		await idle("provisioning");
		expect(await next.suspendIdle()).toBe(1);
		expect(events).toEqual(["stop"]);
		expect((await read()).status).toBe("sleeping");
	});

	test("a suspend that fails leaves the machine usable and due", async () => {
		const { runtime, idle, old, next, read } = setup("fails");
		await idle();
		runtime.stop.mockRejectedValueOnce(new Error("provider away"));
		expect(await old.suspendIdle()).toBe(0);
		expect((await read()).status).toBe("running");
		expect(await next.suspendIdle()).toBe(1);
	});

	test("a launch under way is not suspended", async () => {
		const { scope, runtime, events, old, next } = setup("launching");
		const isLaunching = deferred();
		const mayLaunch = deferred();
		runtime.launch.mockImplementationOnce(async () => {
			isLaunching.resolve();
			await mayLaunch.promise;
			return "machine";
		});
		const launch = old.launch(scope);
		await isLaunching.promise;
		await db
			.update(tables.sandbox)
			.set({
				containerId: "machine",
				lastActiveAt: new Date(Date.now() - 3_600_000),
			})
			.where(eq(tables.sandbox.projectId, projectId));
		expect(await next.suspendIdle()).toBe(0);
		mayLaunch.resolve();
		expect(await launch).toMatchObject({ status: "running" });
		expect(events).toEqual([]);
	});
});

describe("background work on two instances", () => {
	const CHECK_MS = 50;
	const JOB_MS = 20;

	function instance(key: string, checkMs = CHECK_MS) {
		const ran: string[] = [];
		const work = startBackgroundWork(key, checkMs);
		for (const name of ["idle sweep", "retention sweep"]) {
			work.every(name, JOB_MS, async () => {
				ran.push(name);
				return 0;
			});
		}
		return {
			ran,
			work,
			both: async () =>
				await vi.waitFor(() =>
					expect(new Set(ran)).toEqual(
						new Set(["idle sweep", "retention sweep"]),
					),
				),
			async end() {
				await work.stop();
				await work.release();
			},
		};
	}

	test("only one sweeps and runs retention, and the next only after the first left", async () => {
		const key = `background-${randomUUID()}`;
		const old = instance(key);
		await old.both();
		const next = instance(key);
		await pause(300);
		expect(next.ran).toEqual([]);

		// SIGTERM: the old one starts no jobs, but still drains its requests.
		await old.work.stop();
		const before = old.ran.length;
		await pause(300);
		expect(old.ran).toHaveLength(before);
		expect(next.ran).toEqual([]);

		await old.work.release();
		await next.both();
		await next.end();
	});

	test("a machine with a command on the draining instance is not suspended", async () => {
		const key = `background-${randomUUID()}`;
		const f = setup("draining");
		await f.idle();
		const mayFinish = deferred();
		const isRunning = deferred();
		const exec = f.runtime.exec.getMockImplementation()!;
		f.runtime.exec.mockImplementationOnce(async (handle, command) => {
			isRunning.resolve();
			await mayFinish.promise;
			return await exec(handle, command);
		});
		const old = instance(key);
		await old.both();
		const command = f.old.exec(f.scope, "customer-command");
		await isRunning.promise;
		// It has been running for longer than the idle time.
		await db
			.update(tables.sandbox)
			.set({ lastActiveAt: new Date(Date.now() - 3_600_000) })
			.where(eq(tables.sandbox.id, (await f.read()).id));
		const next = startBackgroundWork(key, CHECK_MS);
		next.every("idle sweep", JOB_MS, () => f.next.suspendIdle());
		await old.work.stop();
		await pause(300);
		expect(f.events).toEqual([]);
		mayFinish.resolve();
		await command;
		await old.work.release();
		await pause(300);
		// The finished command counts as a use.
		expect(f.events).toEqual(["command"]);
		await next.stop();
		await next.release();
	});

	/** Too rarely for the test: it gets no lease and renews nothing. */
	const NEVER_MS = 600_000;
	const drainingRows = async (key: string) =>
		await db.query.lock.findMany({
			where: { key: { like: `${key}:draining:%` } },
		});
	const hasLease = async (key: string) =>
		await vi.waitFor(async () =>
			expect(
				await db.query.lock.findFirst({ where: { key: { eq: key } } }),
			).toBeDefined(),
		);

	test("of three instances the newest sweeps nothing while the middle one drains", async () => {
		const key = `background-${randomUUID()}`;
		const f = setup("three");
		await f.idle();
		const mayFinish = deferred();
		const isRunning = deferred();
		const exec = f.runtime.exec.getMockImplementation()!;
		f.runtime.exec.mockImplementationOnce(async (handle, command) => {
			isRunning.resolve();
			await mayFinish.promise;
			return await exec(handle, command);
		});
		const makeIdle = async () =>
			await db
				.update(tables.sandbox)
				.set({ lastActiveAt: new Date(Date.now() - 3_600_000) })
				.where(eq(tables.sandbox.id, (await f.read()).id));

		const first = instance(key);
		await first.both();
		const middle = instance(key, NEVER_MS);
		const command = f.next.exec(f.scope, "customer-command");
		await isRunning.promise;
		await makeIdle();
		await first.work.stop();
		await middle.work.stop();
		await first.work.release();

		const newest = startBackgroundWork(key, CHECK_MS);
		newest.every("idle sweep", JOB_MS, () => f.newest.suspendIdle());
		await hasLease(key);
		await pause(300);
		expect(f.events).toEqual([]);

		mayFinish.resolve();
		await command;
		await makeIdle();
		await pause(300);
		expect(f.events).toEqual(["command"]);
		await middle.work.release();
		await vi.waitFor(() => expect(f.events).toEqual(["command", "stop"]));
		await newest.stop();
		await newest.release();
		expect(await drainingRows(key)).toEqual([]);
	});

	test("the row of a draining instance that died expires", async () => {
		const key = `background-${randomUUID()}`;
		const died = instance(key, NEVER_MS);
		await hasLease(key);
		await died.work.stop();
		const [row] = await drainingRows(key);
		await db.delete(tables.lock).where(eq(tables.lock.key, key));
		const setAge = async (ms: number) =>
			await db
				.update(tables.lock)
				.set({ updatedAt: new Date(Date.now() - ms) })
				.where(eq(tables.lock.id, row.id));

		await setAge(50_000);
		const next = instance(key);
		await hasLease(key);
		await pause(300);
		expect(next.ran).toEqual([]);
		await setAge(61_000);
		await next.both();
		expect(await drainingRows(key)).toEqual([]);
		await next.end();
	});

	test("the lease of an instance that died is taken over once it expired", async () => {
		const key = `background-${randomUUID()}`;
		const setAge = async (ms: number) =>
			await db
				.update(tables.lock)
				.set({ updatedAt: new Date(Date.now() - ms) })
				.where(eq(tables.lock.key, key));
		await db.insert(tables.lock).values({ key, owner: "died" });
		await setAge(50_000);
		const next = instance(key);
		await pause(300);
		expect(next.ran).toEqual([]);
		await setAge(61_000);
		await next.both();
		await next.end();
	});
});
