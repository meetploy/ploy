import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	acquireLock,
	db,
	ProjectKind,
	releaseLock,
	SandboxStatus,
	tables,
} from "@meetploy/db";
import { dockerAvailable } from "@meetploy/sandbox-core";

import {
	createSession,
	destroy,
	exec,
	getProcess,
	getProcessLogs,
	info,
	killProcess,
	launch,
	listProcesses,
	readFile,
	setEnvVars,
	startProcess,
	suspendIdle,
	writeFile,
} from "./manager.js";

import type { SandboxScope } from "@meetploy/shared";

// This suite validates lifecycle only, not the network boundary, so run the
// containers on the default bridge to keep it fast. Network isolation has its
// own suite (network.e2e.ts).
process.env.SANDBOX_NETWORK_ISOLATION = "false";

// Real container lifecycle requires a Docker daemon. Skip the whole suite when
// it is unavailable (e.g. CI without docker-in-docker) so the rest of the e2e
// run is unaffected.
const dockerReady = await dockerAvailable();

// A tiny public image is enough to validate launch/exec/file/destroy; the real
// runtime image is exercised manually.
const TEST_IMAGE = process.env.SANDBOX_TEST_IMAGE ?? "busybox:latest";

const suffix = String(process.hrtime.bigint());
const organizationId = `sbx-test-org-${suffix}`;
const projectId = `sbx-test-proj-${suffix}`;

const scope: SandboxScope = {
	organizationId,
	projectId,
	bindingName: "Sandbox",
	externalId: "e2e",
};

describe.runIf(dockerReady)("sandbox manager lifecycle", () => {
	beforeAll(async () => {
		await db
			.insert(tables.organization)
			.values({ id: organizationId, name: "Sandbox E2E Org" })
			.onConflictDoNothing();
		await db
			.insert(tables.project)
			.values({
				id: projectId,
				name: "sandbox-e2e",
				organizationId,
				kind: ProjectKind.DYNAMIC,
				deploymentUrl: `sandbox-e2e-${suffix}`,
			})
			.onConflictDoNothing();
	});

	afterAll(async () => {
		try {
			await destroy(scope);
		} catch {
			// best-effort cleanup
		}
		await db
			.delete(tables.sandbox)
			.where(eq(tables.sandbox.projectId, projectId));
		await db.delete(tables.project).where(eq(tables.project.id, projectId));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	});

	test("launches a sandbox", async () => {
		const result = await launch(scope, { image: TEST_IMAGE });
		expect(result.externalId).toBe("e2e");
		expect(result.status).toBe(SandboxStatus.RUNNING);
	}, 60000);

	test("rejects lifecycle changes while another instance holds the lease", async () => {
		const key = JSON.stringify(["sandbox", scope.projectId, scope.externalId]);
		const owner = await acquireLock(key, 1);
		expect(owner).not.toBeNull();
		try {
			await expect(destroy(scope, new Date())).rejects.toThrow(
				"lifecycle operation in progress",
			);
			// Reusing the running sandbox needs no lifecycle lease.
			await expect(launch(scope)).resolves.toMatchObject({
				status: "running",
			});
		} finally {
			await releaseLock(key, owner!);
		}
	}, 60000);

	test("executes a command", async () => {
		const result = await exec(scope, "echo hello-sandbox", undefined, {
			image: TEST_IMAGE,
		});
		expect(result.success).toBe(true);
		expect(result.stdout.trim()).toBe("hello-sandbox");
	}, 30000);

	test("writes and reads a file", async () => {
		await writeFile(scope, "note.txt", "persisted", { image: TEST_IMAGE });
		const { content } = await readFile(scope, "note.txt");
		expect(content).toBe("persisted");
	}, 30000);

	test("sessions persist cwd + env across calls", async () => {
		const { sessionId } = await createSession(scope, {
			cwd: "/tmp",
			env: { FOO: "bar" },
		});

		// env + cwd from the session apply to commands.
		const env = await exec(scope, "echo $FOO", undefined, undefined, sessionId);
		expect(env.stdout.trim()).toBe("bar");
		const cwd = await exec(scope, "pwd", undefined, undefined, sessionId);
		expect(cwd.stdout.trim()).toBe("/tmp");

		// setEnvVars updates the session.
		await setEnvVars(scope, { BAZ: "qux" }, sessionId);
		const baz = await exec(scope, "echo $BAZ", undefined, undefined, sessionId);
		expect(baz.stdout.trim()).toBe("qux");

		// Relative writeFile resolves against the session cwd.
		await writeFile(scope, "s.txt", "in-session", undefined, sessionId);
		const read = await readFile(scope, "/tmp/s.txt");
		expect(read.content).toBe("in-session");

		// Session env does not leak to non-session commands.
		const leak = await exec(scope, "echo [$FOO]");
		expect(leak.stdout.trim()).toBe("[]");
	}, 30000);

	test("suspends an idle sandbox and resumes it on the next command", async () => {
		await launch(scope, { image: TEST_IMAGE });

		// Backdate activity past the sandbox's sleep threshold so the sweep treats
		// it as idle, then run the sweep directly (no waiting on the interval).
		await db
			.update(tables.sandbox)
			.set({ sleepAfterS: 1, lastActiveAt: new Date(Date.now() - 60_000) })
			.where(eq(tables.sandbox.projectId, projectId));

		const suspended = await suspendIdle();
		expect(suspended).toBeGreaterThanOrEqual(1);

		const sleeping = await info(scope);
		expect(sleeping?.status).toBe(SandboxStatus.SLEEPING);

		// A new command transparently resumes the stopped container, and the
		// volume-backed filesystem from before suspension is still there.
		const resumed = await exec(scope, "cat note.txt");
		expect(resumed.success).toBe(true);
		expect(resumed.stdout).toBe("persisted");

		const running = await info(scope);
		expect(running?.status).toBe(SandboxStatus.RUNNING);
	}, 60000);

	test("does not suspend a sandbox while a command is in flight", async () => {
		// Resume the sandbox and start a long command without awaiting it.
		await exec(scope, "echo ready");
		const inflight = exec(scope, "sleep 3");
		await new Promise((resolve) => setTimeout(resolve, 500));

		const backdate = () =>
			db
				.update(tables.sandbox)
				.set({ sleepAfterS: 1, lastActiveAt: new Date(Date.now() - 60_000) })
				.where(eq(tables.sandbox.projectId, projectId));

		// Even though it looks idle by lastActiveAt, the in-flight command must
		// keep it running.
		await backdate();
		expect(await suspendIdle()).toBe(0);
		expect((await info(scope))?.status).toBe(SandboxStatus.RUNNING);

		// Once the command finishes it becomes suspendable again.
		await inflight;
		await backdate();
		expect(await suspendIdle()).toBeGreaterThanOrEqual(1);
		expect((await info(scope))?.status).toBe(SandboxStatus.SLEEPING);
	}, 60000);

	test("runs a background process and observes it to completion", async () => {
		const proc = await startProcess(
			scope,
			"for i in 1 2 3; do echo tick-$i; sleep 1; done",
			undefined,
			{ image: TEST_IMAGE },
		);
		expect(proc.status).toBe("running");
		expect(proc.pid).toBeGreaterThan(0);

		// It shows up in the list while still running.
		const running = await listProcesses(scope);
		expect(running.some((p) => p.id === proc.id)).toBe(true);

		// Wait for it to finish, then the handle reflects a clean exit and the
		// captured output is readable.
		await new Promise((resolve) => setTimeout(resolve, 5000));
		const done = await getProcess(scope, proc.id);
		expect(done?.status).toBe("completed");
		expect(done?.exitCode).toBe(0);

		const { logs } = await getProcessLogs(scope, proc.id);
		expect(logs).toContain("tick-1");
		expect(logs).toContain("tick-3");
	}, 30000);

	test("kills a long-running background process", async () => {
		const proc = await startProcess(scope, "sleep 60", undefined, {
			image: TEST_IMAGE,
		});
		expect(proc.status).toBe("running");

		await killProcess(scope, proc.id);
		const after = await getProcess(scope, proc.id);
		expect(after?.status).not.toBe("running");
	}, 30000);

	test("does not suspend while a self-backgrounded process is alive", async () => {
		// The command returns from the foreground immediately (the worker is
		// detached with &), so the wrapper writes its exit file right away. Liveness
		// must follow the process group, not that exit file — otherwise the idle
		// sweep would suspend the sandbox and kill the still-running worker.
		const proc = await startProcess(scope, "sleep 60 &", undefined, {
			image: TEST_IMAGE,
		});

		await db
			.update(tables.sandbox)
			.set({ sleepAfterS: 1, lastActiveAt: new Date(Date.now() - 60_000) })
			.where(eq(tables.sandbox.projectId, projectId));

		expect(await suspendIdle()).toBe(0);
		expect((await info(scope))?.status).toBe(SandboxStatus.RUNNING);

		// Clean up the detached worker so it doesn't outlive the test.
		await killProcess(scope, proc.id);
	}, 30000);

	test("keeps per-command env out of the process command line", async () => {
		const result = await exec(
			scope,
			"tr '\\0' ' ' < /proc/$$/cmdline; echo; echo \"$SECRET_VALUE\"",
			{ env: { SECRET_VALUE: "s3cr3t-value" } },
		);
		const [cmdline, value] = result.stdout.trim().split("\n");
		expect(value).toBe("s3cr3t-value");
		expect(cmdline).not.toContain("s3cr3t-value");
	}, 30000);

	test("an unknown session is an error, not the default context", async () => {
		await expect(
			exec(scope, "pwd", undefined, undefined, "no-such-session"),
		).rejects.toThrow("Unknown sandbox session");
	}, 30000);

	test("destroys the sandbox", async () => {
		await destroy(scope);
		const after = await info(scope);
		expect(after?.status).toBe(SandboxStatus.DESTROYED);
	}, 30000);
});
