import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { SandboxManager, type SandboxRecord } from "./manager.js";

import type { SandboxRuntime } from "./runtime.js";

const run = promisify(execFile);
const scope = {
	organizationId: "org",
	projectId: "project",
	bindingName: "SANDBOX",
	externalId: "task",
};

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "ploy-env-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

/** A machine with a real shell and disk, used by any number of instances. */
function machine() {
	const commands: string[] = [];
	let isUp = true;
	let launchEnv: Record<string, string> = {};
	let record: SandboxRecord = {
		id: "record",
		externalId: "task",
		containerId: "machine",
		status: "running",
		volumeName: "volume",
		image: "image",
		lastActiveAt: new Date(),
	};
	const secretEnvFile = join(root, "private/secret.env");
	const shell = async (
		command: string,
		options?: { env?: Record<string, string> },
	) => {
		commands.push(command);
		const { stdout, stderr } = await run("sh", ["-c", command], {
			cwd: root,
			// Like Docker: the container's own env is there before any file.
			env: { PATH: process.env.PATH, BAKED: "image", ...options?.env },
		});
		return { stdout, stderr, exitCode: 0 };
	};
	const runtime = {
		name: "local",
		workdir: root,
		procDir: join(root, "processes"),
		secretEnvFile,
		isAvailable: async () => true,
		launch: vi.fn(async () => {
			isUp = true;
			return "machine";
		}),
		state: async () => (isUp ? ("running" as const) : "exited"),
		startedAt: async () => null,
		exec: async (_handle, command, options) => await shell(command, options),
		execDetached: async (_handle, command, options) => {
			await shell(command.replace("setsid sh ", "sh "), options);
		},
		execStream: () => {
			throw new Error("unused");
		},
		writeFile: async (_handle, path, content) => {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, content);
		},
		stop: async () => {
			isUp = false;
		},
		destroy: async () => {
			isUp = false;
			await rm(dirname(secretEnvFile), { recursive: true, force: true });
		},
	} satisfies SandboxRuntime;
	return {
		commands,
		privateDir: dirname(secretEnvFile),
		launchWith: (env: Record<string, string>) => {
			launchEnv = env;
		},
		instance: () =>
			new SandboxManager({
				runtime,
				prepareLaunch: async () => ({ env: {}, privateEnv: launchEnv }),
				logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
				store: {
					find: async () => record,
					create: async () => record,
					update: async (_id, patch) => (record = { ...record, ...patch }),
					touch: async () => {},
				},
			}),
	};
}

const value = async (
	manager: SandboxManager,
	name: string,
	env?: Record<string, string>,
) =>
	(await manager.exec(scope, `printf '%s' "$${name}"`, env && { env })).stdout;

describe("setEnvVars on two instances", () => {
	test("commands on either instance, and on a later one, get the values", async () => {
		const m = machine();
		const [old, next] = [m.instance(), m.instance()];
		const awkward = 'it\'s "$HOME" `x` \\n %s\nline two';
		await old.setEnvVars(scope, { A: awkward, B: "old" });
		await next.setEnvVars(scope, { B: "next", C: "" });
		for (const manager of [old, next, m.instance()]) {
			expect(await value(manager, "A")).toBe(awkward);
			expect(await value(manager, "B")).toBe("next");
			expect(await value(manager, "{C-unset}")).toBe("");
		}
	});

	test("calls at the same time lose no variable", async () => {
		const m = machine();
		const managers = [m.instance(), m.instance()];
		const names = Array.from({ length: 12 }, (_, i) => `KEY_${String(i)}`);
		await Promise.all(
			names.map((name, i) =>
				managers[i % 2].setEnvVars(scope, { [name]: name }),
			),
		);
		for (const name of names) {
			expect(await value(managers[0], name)).toBe(name);
		}
	});

	test("they win over launch variables and lose against the command's own", async () => {
		const m = machine();
		m.launchWith({ LAUNCHED: "launch", OTHER: "launch" });
		const [old, next] = [m.instance(), m.instance()];
		await old.stop(scope);
		await old.launch(scope);
		await old.setEnvVars(scope, { LAUNCHED: "set", BAKED: "set" });
		expect(await value(next, "LAUNCHED")).toBe("set");
		expect(await value(next, "OTHER")).toBe("launch");
		expect(await value(next, "BAKED")).toBe("set");
		expect(await value(next, "LAUNCHED", { LAUNCHED: "own" })).toBe("own");
		expect(await value(next, "BAKED", { LAUNCHED: "own" })).toBe("set");
	});

	test.each([undefined, "named"])(
		"a background process (id %s) gets them too",
		async (processId) => {
			const m = machine();
			await m.instance().setEnvVars(scope, { A: "set", B: "set" });
			const next = m.instance();
			const { id } = await next.startProcess(scope, 'printf %s "$A $B"', {
				processId,
				env: { B: "own" },
			});
			expect((await next.getProcessLogs(scope, id)).logs).toBe("set own");
		},
	);

	test("no value is in a command's text, and no script is left behind", async () => {
		const m = machine();
		await m.instance().setEnvVars(scope, { TOKEN: "private-value" });
		await value(m.instance(), "TOKEN");
		expect(m.commands.join("\n")).not.toContain("private-value");
		expect(await readdir(m.privateDir)).toEqual(["secret.env.vars"]);
		expect(await readdir(join(m.privateDir, "secret.env.vars"))).toEqual([
			"TOKEN",
		]);
	});

	test("an invalid name fails at once", async () => {
		await expect(
			machine().instance().setEnvVars(scope, { "A;B": "x" }),
		).rejects.toThrow("Invalid environment variable name");
	});

	test("a recreated container gets them again, a kept disk keeps its own", async () => {
		const m = machine();
		const [old, next] = [m.instance(), m.instance()];
		await old.setEnvVars(scope, { A: "first" });
		await next.setEnvVars(scope, { A: "second" });
		await old.stop(scope);
		expect(await value(old, "A")).toBe("second");
		await next.stop(scope);
		await rm(m.privateDir, { recursive: true });
		expect(await value(next, "A")).toBe("second");
	});

	test("after a destroy on one instance neither brings them back", async () => {
		const m = machine();
		const [old, next] = [m.instance(), m.instance()];
		await old.setEnvVars(scope, { A: "old life" });
		await next.destroy(scope);
		expect(await value(old, "A")).toBe("");
	});

	test("a session of the other instance fails instead of starting empty", async () => {
		const m = machine();
		const [old, next] = [m.instance(), m.instance()];
		const { sessionId } = await old.createSession(scope, {
			env: { A: "session" },
		});
		await expect(next.setEnvVars(scope, { B: "x" }, sessionId)).rejects.toThrow(
			"Unknown sandbox session",
		);
		await expect(
			next.exec(scope, "true", undefined, undefined, sessionId),
		).rejects.toThrow("Unknown sandbox session");
		await old.setEnvVars(scope, { B: "x" }, sessionId);
		const both = await old.exec(
			scope,
			'printf %s "$A $B"',
			undefined,
			undefined,
			sessionId,
		);
		expect(both.stdout).toBe("session x");
		expect(await value(old, "B")).toBe("");
	});
});
