import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { beforeEach, describe, expect, test, vi } from "vitest";

import { DockerRuntime } from "./docker-runtime.js";
import { inspectContainerState } from "./docker.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
let stdout = "";
let stderr = "";
let exitCode = 0;
beforeEach(() => {
	stdout = "";
	stderr = "";
	exitCode = 0;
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
				child.stdout.emit("data", Buffer.from(stdout));
				child.stderr.emit("data", Buffer.from(stderr));
				child.emit("close", exitCode);
			}),
		);
		return child;
	});
});
function dockerInspectionCases() {
	const base = {
		Running: false,
		Paused: false,
		Restarting: false,
		Dead: false,
	};
	test.each([
		{
			name: "fully running",
			state: { ...base, Status: "running", Running: true },
			expected: "running",
		},
		{
			name: "confirmed fully stopped",
			state: { ...base, Status: "exited" },
			expected: "stopped",
		},
		{
			name: "paused",
			state: { ...base, Status: "paused", Running: true, Paused: true },
			expected: "transitioning",
		},
		{
			name: "restarting",
			state: { ...base, Status: "restarting", Restarting: true },
			expected: "transitioning",
		},
		{
			name: "removing",
			state: { ...base, Status: "removing" },
			expected: "transitioning",
		},
		{
			name: "created",
			state: { ...base, Status: "created" },
			expected: "transitioning",
		},
		{
			name: "dead",
			state: { ...base, Status: "dead", Dead: true },
			expected: "unknown",
		},
		{ name: "coarse exited", state: { Status: "exited" }, expected: "unknown" },
		{
			name: "malformed fields",
			state: { Status: "exited", Running: "false" },
			expected: "unknown",
		},
	])(
		"maps $name using read-only Docker inspect evidence",
		async ({ state, expected }) => {
			stdout = JSON.stringify(state);
			expect(await new DockerRuntime().inspectState("handle")).toBe(expected);
			expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(
				"docker",
				[
					"inspect",
					"--type",
					"container",
					"--format",
					"{{json .State}}",
					"--",
					"handle",
				],
				{ stdio: "pipe" },
			);
		},
	);
	test.each([
		"Error: No such object: handle",
		"Error response from daemon: No such container: handle",
	])("recognizes definite absence only: %s", async (message) => {
		exitCode = 1;
		stderr = message;
		expect(await inspectContainerState("handle")).toBe("missing");
	});
	test.each([
		"permission denied",
		"Cannot connect to the Docker daemon",
		"Error: No such object: another-handle",
		"Error: No such object: handle\npermission denied",
	])(
		"does not turn an arbitrary Docker error into absence: %s",
		async (message) => {
			exitCode = 1;
			stderr = message;
			expect(await inspectContainerState("handle")).toBe("unknown");
		},
	);
	test("malformed provider output is unknown", async () => {
		stdout = "false";
		expect(await inspectContainerState("handle")).toBe("unknown");
	});
	test("missing Docker executable is unknown and never launches a container", async () => {
		mocks.spawn.mockImplementation(() => {
			throw new Error("ENOENT");
		});
		expect(await inspectContainerState("handle")).toBe("unknown");
		expect(mocks.spawn).toHaveBeenCalledTimes(1);
	});
}
describe("precise read-only Docker state inspection", dockerInspectionCases);
