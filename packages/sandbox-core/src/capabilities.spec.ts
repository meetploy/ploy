import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { beforeEach, describe, expect, test, vi } from "vitest";

import {
	HARDENED_SANDBOX_CPUS,
	HARDENED_SANDBOX_MEMORY_MB,
	runContainer,
} from "./docker.js";

import type { SandboxCapabilityProfile } from "@meetploy/shared";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
const options = {
	name: "test",
	image: "approved@sha256:example",
	volumeName: "volume",
	env: {},
	harden: true,
};
beforeEach(() => {
	mocks.spawn.mockReset();
	mocks.spawn.mockImplementation(() => {
		const child = Object.assign(new EventEmitter(), {
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			stdin: new PassThrough(),
			kill: vi.fn(),
		});
		child.stdin.on("finish", () =>
			queueMicrotask(() => {
				child.stdout.emit("data", Buffer.from("container-id\n"));
				child.emit("close", 0);
			}),
		);
		return child;
	});
});

function capabilityTests() {
	test("legacy hardened defaults still drop ALL capabilities with no additions", async () => {
		expect(await runContainer(options)).toBe("container-id");
		const args = mocks.spawn.mock.calls[0][1] as string[];
		expect(args).toEqual(
			expect.arrayContaining([
				"--cap-drop",
				"ALL",
				"--security-opt",
				"no-new-privileges",
			]),
		);
		expect(args).not.toContain("--cap-add");
	});
	test("trusted supervisor profile adds exactly the proven five capabilities", async () => {
		await runContainer({ ...options, capabilityProfile: "task-supervisor" });
		const args = mocks.spawn.mock.calls[0][1] as string[];
		const additions = args.flatMap((value, index) =>
			value === "--cap-add" ? [args[index + 1]] : [],
		);
		expect(additions).toEqual([
			"CHOWN",
			"SETUID",
			"SETGID",
			"KILL",
			"DAC_OVERRIDE",
		]);
		expect(args).toEqual(
			expect.arrayContaining(["--cap-drop", "ALL", "no-new-privileges"]),
		);
		expect(args).not.toContain("--privileged");
		expect(args).not.toContain("SYS_ADMIN");
	});
	test("minimal supervisor profile is hardened and adds only CHOWN, SETUID and SETGID", async () => {
		await runContainer({ ...options, capabilityProfile: "minimal-supervisor" });
		const args = mocks.spawn.mock.calls[0][1] as string[];
		const additions = args.flatMap((value, index) =>
			value === "--cap-add" ? [args[index + 1]] : [],
		);
		expect(additions).toEqual(["CHOWN", "SETUID", "SETGID"]);
		const at = (flag: string) => args[args.indexOf(flag) + 1];
		expect(at("--cap-drop")).toBe("ALL");
		expect(at("--security-opt")).toBe("no-new-privileges");
		expect(at("--pids-limit")).toBe("512");
		// The capability drop precedes every addition.
		expect(args.indexOf("--cap-drop")).toBeLessThan(args.indexOf("--cap-add"));
		for (const forbidden of [
			"KILL",
			"DAC_OVERRIDE",
			"SYS_ADMIN",
			"--privileged",
			"/var/run/docker.sock",
		]) {
			expect(args.join(" ")).not.toContain(forbidden);
		}
		// Only the sandbox's own named volume is mounted; never a host path.
		const mounts = args.flatMap((value, index) =>
			value === "-v" ? [args[index + 1]] : [],
		);
		expect(mounts).toEqual(["volume:/sandbox"]);
	});
	test("hardened sandboxes without resources get default memory, CPU and process bounds", async () => {
		await runContainer({ ...options, capabilityProfile: "minimal-supervisor" });
		const args = mocks.spawn.mock.calls[0][1] as string[];
		const at = (flag: string) => args[args.indexOf(flag) + 1];
		expect(at("--memory")).toBe(`${String(HARDENED_SANDBOX_MEMORY_MB)}m`);
		expect(at("--memory-swap")).toBe(`${String(HARDENED_SANDBOX_MEMORY_MB)}m`);
		expect(at("--cpus")).toBe(String(HARDENED_SANDBOX_CPUS));
		expect(HARDENED_SANDBOX_MEMORY_MB).toBe(4096);
		expect(HARDENED_SANDBOX_CPUS).toBe(2);
		expect(at("--pids-limit")).toBe("512");
		// RLIMIT_NPROC is per kernel UID across the host: never a shared finite value.
		expect(at("--ulimit")).toBe("nproc=-1:-1");
		// The container options precede the image.
		expect(args.indexOf("--memory")).toBeLessThan(args.indexOf(options.image));
	});
	test("explicit resources override the hardened defaults", async () => {
		await runContainer({
			...options,
			resources: { memoryMb: 8192, cpus: 4, pids: 256 },
		});
		const args = mocks.spawn.mock.calls[0][1] as string[];
		const at = (flag: string) => args[args.indexOf(flag) + 1];
		expect(at("--memory")).toBe("8192m");
		expect(at("--memory-swap")).toBe("8192m");
		expect(at("--cpus")).toBe("4");
		expect(at("--pids-limit")).toBe("256");
	});
	test("unhardened containers keep no implicit limits", async () => {
		await runContainer({ ...options, harden: false });
		const args = mocks.spawn.mock.calls[0][1] as string[];
		for (const flag of ["--memory", "--cpus", "--pids-limit", "--ulimit"]) {
			expect(args).not.toContain(flag);
		}
	});
	test.each(["task-supervisor", "minimal-supervisor"] as const)(
		"%s capabilities fail before Docker if hardening is disabled",
		async (capabilityProfile) => {
			await expect(
				runContainer({ ...options, harden: false, capabilityProfile }),
			).rejects.toThrow("require hardened");
			expect(mocks.spawn).not.toHaveBeenCalled();
		},
	);
	test("arbitrary capability profiles cannot cross the runtime boundary", async () => {
		await expect(
			runContainer({
				...options,
				capabilityProfile: "SYS_ADMIN" as SandboxCapabilityProfile,
			}),
		).rejects.toThrow("Unsupported");
		expect(mocks.spawn).not.toHaveBeenCalled();
	});
}

describe("sandbox capability boundary", capabilityTests);
