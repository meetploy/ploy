import { describe, expect, test, vi } from "vitest";

import { SandboxManager, type SandboxRecord } from "./manager.js";

import type { SandboxRuntime, SandboxInspectionState } from "./runtime.js";

const scope = {
	organizationId: "org",
	projectId: "project",
	bindingName: "Sandbox",
	externalId: "task",
};
const existing = (patch: Partial<SandboxRecord> = {}): SandboxRecord => ({
	id: "record",
	externalId: "task",
	containerId: "handle",
	status: "stopped",
	volumeName: "volume",
	image: "image",
	lastActiveAt: new Date(0),
	...patch,
});
function fixture(
	record: SandboxRecord | null,
	state: SandboxInspectionState = "stopped",
) {
	const runtime: SandboxRuntime = {
		name: "fixture",
		workdir: "/sandbox",
		procDir: "/var/run/ploy-proc",
		secretEnvFile: "/secret.env",
		isAvailable: vi.fn(async () => true),
		launch: vi.fn(async () => "new-handle"),
		state: vi.fn(async () => "running" as const),
		inspectState: vi.fn(async () => state),
		startedAt: vi.fn(async () => new Date(0)),
		exec: vi.fn(async (_handle: string, command: string) => ({
			stdout: command.startsWith("/usr/bin/python3 -I -B -c ")
				? "present\n"
				: "",
			stderr: "",
			exitCode: 0,
		})),
		execStream: vi.fn(),
		execDetached: vi.fn(async () => {}),
		writeFile: vi.fn(async () => {}),
		stop: vi.fn(async () => {}),
		destroy: vi.fn(async () => {}),
	};
	const store = {
		find: vi.fn(async () => record),
		create: vi.fn(),
		update: vi.fn(),
		touch: vi.fn(async () => {}),
	};
	const prepareLaunch = vi.fn(async () => ({ env: {} }));
	const manager = new SandboxManager({
		store,
		runtime,
		prepareLaunch,
		maxContainerAgeMs: 1,
	});
	vi.spyOn(manager, "ensureRunning");
	return { manager, runtime, store, prepareLaunch };
}
function assertNoWrites(f: ReturnType<typeof fixture>) {
	expect(f.manager.ensureRunning).not.toHaveBeenCalled();
	expect(f.runtime.launch).not.toHaveBeenCalled();
	expect(f.runtime.stop).not.toHaveBeenCalled();
	expect(f.runtime.destroy).not.toHaveBeenCalled();
	expect(f.runtime.writeFile).not.toHaveBeenCalled();
	expect(f.runtime.execDetached).not.toHaveBeenCalled();
	expect(f.runtime.startedAt).not.toHaveBeenCalled();
	expect(f.store.create).not.toHaveBeenCalled();
	expect(f.store.update).not.toHaveBeenCalled();
	expect(f.store.touch).not.toHaveBeenCalled();
	expect(f.prepareLaunch).not.toHaveBeenCalled();
}
function inspectionCases() {
	test("missing DB reservation never probes or creates a provider sandbox", async () => {
		const f = fixture(null);
		expect(
			await f.manager.inspect(scope, {
				processId: "task-process",
				markerPath: "/sandbox/ready",
			}),
		).toEqual({
			state: "missing",
			knownStopped: false,
			reservation: "none",
			process: null,
			markerPresent: null,
		});
		expect(f.runtime.state).not.toHaveBeenCalled();
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.runtime.exec).not.toHaveBeenCalled();
		assertNoWrites(f);
	});
	test("destroyed tombstones never probe or resurrect even when a handle remains", async () => {
		const f = fixture(existing({ status: "destroyed" }));
		expect(
			await f.manager.inspect(scope, { markerPath: "/sandbox/ready" }),
		).toEqual({
			state: "destroyed",
			knownStopped: false,
			reservation: "destroyed",
			process: null,
			markerPresent: null,
		});
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.runtime.state).not.toHaveBeenCalled();
		expect(f.runtime.exec).not.toHaveBeenCalled();
		assertNoWrites(f);
	});
	test("a null handle is an unresolved reservation, never a cold-start permission", async () => {
		const f = fixture(existing({ containerId: null, status: "provisioning" }));
		expect(await f.manager.inspect(scope)).toEqual({
			state: "unknown",
			knownStopped: false,
			reservation: "pending",
			process: null,
			markerPresent: null,
		});
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.runtime.exec).not.toHaveBeenCalled();
		assertNoWrites(f);
	});
	test("confirmed archived/stopped runtimes stay stopped despite expired TTL", async () => {
		const f = fixture(existing(), "stopped");
		expect(
			await f.manager.inspect(scope, {
				processId: "task-process",
				markerPath: "/sandbox/ready",
			}),
		).toEqual({
			state: "stopped",
			knownStopped: true,
			reservation: "allocated",
			process: null,
			markerPresent: null,
		});
		expect(f.runtime.inspectState).toHaveBeenCalledExactlyOnceWith("handle");
		expect(f.runtime.exec).not.toHaveBeenCalled();
		assertNoWrites(f);
	});
	test.each(["transitioning", "missing", "destroyed", "unknown"] as const)(
		"provider %s is not proof of a stopped sandbox",
		async (state) => {
			const f = fixture(existing(), state);
			expect(
				await f.manager.inspect(scope, { markerPath: "/sandbox/ready" }),
			).toMatchObject({
				state,
				knownStopped: false,
				reservation: "allocated",
				process: null,
				markerPresent: null,
			});
			expect(f.runtime.exec).not.toHaveBeenCalled();
			assertNoWrites(f);
		},
	);
	test("coarse exited state is never upgraded to knownStopped", async () => {
		const f = fixture(existing());
		delete f.runtime.inspectState;
		f.runtime.state = vi.fn(async () => "exited" as const);
		expect(await f.manager.inspect(scope)).toMatchObject({
			state: "unknown",
			knownStopped: false,
			reservation: "allocated",
		});
		expect(f.runtime.exec).not.toHaveBeenCalled();
		assertNoWrites(f);
	});
	test("provider failures remain unknown and non-waking", async () => {
		const f = fixture(existing());
		f.runtime.inspectState = vi.fn(async () => {
			throw new Error("permission denied");
		});
		expect(await f.manager.inspect(scope)).toMatchObject({
			state: "unknown",
			knownStopped: false,
			reservation: "allocated",
		});
		expect(f.runtime.exec).not.toHaveBeenCalled();
		assertNoWrites(f);
	});
	test("only an already-running sandbox receives the fixed marker probe", async () => {
		const f = fixture(existing({ status: "running" }), "running");
		expect(
			await f.manager.inspect(scope, { markerPath: "/sandbox/ready" }),
		).toEqual({
			state: "running",
			knownStopped: false,
			reservation: "allocated",
			process: null,
			markerPresent: true,
		});
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
		expect(vi.mocked(f.runtime.exec).mock.calls[0][1]).toMatch(
			/^\/usr\/bin\/python3 -I -B -c /,
		);
		assertNoWrites(f);
	});
	test.each(["unknown\n", "", "permission denied"])(
		"marker uncertainty %j is never reported as absence",
		async (stdout) => {
			const f = fixture(existing(), "running");
			f.runtime.exec = vi.fn(async () => ({ stdout, stderr: "", exitCode: 0 }));
			expect(
				(await f.manager.inspect(scope, { markerPath: "/sandbox/ready" }))
					.markerPresent,
			).toBeNull();
			assertNoWrites(f);
		},
	);
	test("definitive absence alone returns markerPresent false", async () => {
		const f = fixture(existing(), "running");
		f.runtime.exec = vi.fn(async () => ({
			stdout: "absent\n",
			stderr: "",
			exitCode: 0,
		}));
		expect(
			(await f.manager.inspect(scope, { markerPath: "/sandbox/ready" }))
				.markerPresent,
		).toBe(false);
		assertNoWrites(f);
	});
	test.each(["relative/path", "/sandbox/bad\0path"])(
		"rejects unsafe marker paths before any provider call: %j",
		async (markerPath) => {
			const f = fixture(existing(), "running");
			await expect(f.manager.inspect(scope, { markerPath })).rejects.toThrow(
				"markerPath",
			);
			expect(f.runtime.inspectState).not.toHaveBeenCalled();
			expect(f.runtime.exec).not.toHaveBeenCalled();
			assertNoWrites(f);
		},
	);
	test("an unresolved creation attempt takes precedence over an old live handle", async () => {
		const f = fixture(
			existing({
				status: "running",
				creationAttempt: {
					version: 1,
					key: "pending-key",
					requestHash: "request",
					createdAt: 0,
					provider: "boat",
					binding: { snapshotId: "snapshot", profile: "isolated" },
					policyKey: "policy",
					allocatedHandle: null,
				},
			}),
			"running",
		);
		expect(
			await f.manager.inspect(scope, {
				processId: "task-process",
				markerPath: "/sandbox/ready",
			}),
		).toEqual({
			state: "unknown",
			knownStopped: false,
			reservation: "pending",
			process: null,
			markerPresent: null,
		});
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.runtime.state).not.toHaveBeenCalled();
		expect(f.runtime.exec).not.toHaveBeenCalled();
		assertNoWrites(f);
	});
	test("running process metadata uses the existing fixed peek without launch or touch", async () => {
		const f = fixture(existing(), "running");
		f.runtime.exec = vi.fn(async () => ({
			stdout:
				"task-process\t123\t0\trunning\t" +
				Buffer.from("agent").toString("base64") +
				"\n",
			stderr: "",
			exitCode: 0,
		}));
		expect(
			await f.manager.inspect(scope, { processId: "task-process" }),
		).toMatchObject({
			state: "running",
			knownStopped: false,
			reservation: "allocated",
			process: {
				id: "task-process",
				pid: 123,
				command: "agent",
				status: "running",
			},
			markerPresent: null,
		});
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
		expect(vi.mocked(f.runtime.exec).mock.calls[0][1]).toContain("kill -0");
		assertNoWrites(f);
	});
	test("failed or truncated marker probes remain unknown rather than absent", async () => {
		const f = fixture(existing(), "running");
		f.runtime.exec = vi.fn(async () => ({
			stdout: "absent\n",
			stderr: "permission denied",
			exitCode: 1,
			truncated: false,
		}));
		expect(
			(await f.manager.inspect(scope, { markerPath: "/sandbox/ready" }))
				.markerPresent,
		).toBeNull();
		f.runtime.exec = vi.fn(async () => ({
			stdout: "absent\n",
			stderr: "",
			exitCode: 0,
			truncated: true,
		}));
		expect(
			(await f.manager.inspect(scope, { markerPath: "/sandbox/ready" }))
				.markerPresent,
		).toBeNull();
		assertNoWrites(f);
	});
	test("stderr diagnostics cannot turn a nominal absent token into a false absence result", async () => {
		const f = fixture(existing(), "running");
		f.runtime.exec = vi.fn(async () => ({
			stdout: "absent\n",
			stderr: "permission denied",
			exitCode: 0,
		}));
		expect(
			(await f.manager.inspect(scope, { markerPath: "/sandbox/ready" }))
				.markerPresent,
		).toBeNull();
		assertNoWrites(f);
	});
	test("a runtime that stops between observations is not exec-probed", async () => {
		const f = fixture(existing(), "running");
		f.runtime.inspectState = vi
			.fn()
			.mockResolvedValueOnce("running")
			.mockResolvedValueOnce("stopped");
		expect(
			await f.manager.inspect(scope, { markerPath: "/sandbox/ready" }),
		).toMatchObject({
			state: "stopped",
			knownStopped: true,
			reservation: "allocated",
			markerPresent: null,
		});
		expect(f.runtime.exec).not.toHaveBeenCalled();
		assertNoWrites(f);
	});
	test.each([null, existing({ status: "destroyed" })])(
		"ledger absence or tombstone does not prove guest marker absence: %j",
		async (record) => {
			const f = fixture(record);
			expect((await f.manager.inspect(scope)).markerPresent).toBeNull();
			expect(
				(await f.manager.inspect(scope, { markerPath: "/sandbox/ready" }))
					.markerPresent,
			).toBeNull();
			expect(f.runtime.inspectState).not.toHaveBeenCalled();
			expect(f.runtime.exec).not.toHaveBeenCalled();
			assertNoWrites(f);
		},
	);
	test("failed requested process observation is unknown and stops before any marker probe", async () => {
		const f = fixture(existing(), "running");
		f.runtime.exec = vi.fn(async (_handle, command) =>
			command.startsWith("/usr/bin/python3")
				? { stdout: "absent\n", stderr: "", exitCode: 0 }
				: { stdout: "", stderr: "permission denied", exitCode: 1 },
		);
		expect(
			await f.manager.inspect(scope, {
				processId: "task-process",
				markerPath: "/sandbox/ready",
			}),
		).toMatchObject({
			state: "unknown",
			knownStopped: false,
			reservation: "allocated",
			process: null,
			markerPresent: null,
		});
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
		expect(vi.mocked(f.runtime.exec).mock.calls[0][1]).not.toContain(
			"/usr/bin/python3",
		);
		assertNoWrites(f);
	});
}
describe("non-waking sandbox inspection", inspectionCases);
