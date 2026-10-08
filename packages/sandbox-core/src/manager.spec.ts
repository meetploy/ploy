import { describe, expect, test } from "vitest";

import { SandboxManager, type SandboxRecord } from "./manager.js";

import type {
	RuntimeExecResult,
	RuntimeExecStream,
	SandboxRuntime,
} from "./runtime.js";

const scope = {
	organizationId: "org",
	projectId: "proj",
	bindingName: "SANDBOX",
	externalId: "logs",
};

/** A follow command that emits `output` once and then ends. */
function endedStream(output: string): RuntimeExecStream {
	let onStdout: ((chunk: Buffer) => void) | undefined;
	return {
		onStdout: (cb) => {
			onStdout = cb;
		},
		onStderr: () => undefined,
		onError: () => undefined,
		onClose: (cb) => {
			queueMicrotask(() => {
				if (output) {
					onStdout?.(Buffer.from(output));
				}
				cb();
			});
		},
		kill: () => undefined,
	};
}

/**
 * Runtime whose log follows end after one chunk each; `checks` scripts the
 * exit codes of the "is the process still running" check after each follow.
 */
function fakeRuntime(chunks: string[], checks: number[]) {
	const follows: string[] = [];
	const runtime: SandboxRuntime = {
		name: "fake",
		workdir: "/",
		procDir: "/proc-dir",
		isAvailable: () => Promise.resolve(true),
		launch: () => Promise.resolve("handle"),
		state: () => Promise.resolve("running"),
		startedAt: () => Promise.resolve(null),
		exec: (): Promise<RuntimeExecResult> =>
			Promise.resolve({
				stdout: "",
				stderr: "",
				exitCode: checks.shift() ?? 0,
			}),
		execStream: (_handle, command) => {
			follows.push(command);
			return endedStream(chunks.shift() ?? "");
		},
		execDetached: () => Promise.resolve(),
		writeFile: () => Promise.resolve(),
		stop: () => Promise.resolve(),
		destroy: () => Promise.resolve(),
	};
	return { runtime, follows };
}

function managerWith(runtime: SandboxRuntime): SandboxManager {
	let record: SandboxRecord | null = null;
	return new SandboxManager({
		runtime,
		prepareLaunch: () => Promise.resolve({ env: {} }),
		store: {
			find: () => Promise.resolve(record),
			create: (_scope, init) => {
				record = {
					id: "rec",
					externalId: scope.externalId,
					containerId: null,
					status: "provisioning",
					volumeName: init.volumeName,
					image: init.image,
					lastActiveAt: new Date(),
				};
				return Promise.resolve(record);
			},
			update: (_id, patch) => {
				record = { ...(record as SandboxRecord), ...patch };
				return Promise.resolve(record);
			},
			touch: () => Promise.resolve(),
		},
	});
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
	let out = "";
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			return out;
		}
		out += Buffer.from(value).toString();
	}
}

describe("streamProcessLogs", () => {
	test("resumes from the bytes already sent while the process runs", async () => {
		const { runtime, follows } = fakeRuntime(["one\n", "two\n"], [42, 0]);
		const logs = await managerWith(runtime).streamProcessLogs(scope, "p1");

		expect(await readAll(logs)).toBe("one\ntwo\n");
		expect(follows).toHaveLength(2);
		expect(follows[0]).toContain("tail -c +1 ");
		expect(follows[1]).toContain("tail -c +5 ");
	});

	test("ends when the sandbox is gone instead of re-following", async () => {
		// Docker returns a non-zero exit (not the "still running" code) when the
		// container no longer exists.
		const { runtime, follows } = fakeRuntime(["partial\n"], [1, 1, 1]);
		const logs = await managerWith(runtime).streamProcessLogs(scope, "p1");

		expect(await readAll(logs)).toBe("partial\n");
		expect(follows).toHaveLength(1);
	});
});
