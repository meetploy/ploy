import { execFileSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "configure-workerd-loader.sh");
const ENTRYPOINT = join(import.meta.dirname, "handler-entrypoint.sh");
const CONFIG = join(import.meta.dirname, "../apps/handler/workerd.capnp");

describe("configure-workerd-loader.sh", () => {
	let dir: string;
	let config: string;
	let supported: string;
	let reporting: string;
	let unsupported: string;
	let withTarget: string;
	let withReport: string;
	let withAll: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "configure-workerd-loader-"));
		config = join(dir, "workerd.capnp");
		supported = join(dir, "workerd-new");
		reporting = join(dir, "workerd-reporting");
		unsupported = join(dir, "workerd-old");
		copyFileSync(CONFIG, config);
		writeFileSync(
			supported,
			"\0maxCachedMemoryBytes\0workerMemoryLimitBytes\0",
		);
		writeFileSync(
			reporting,
			"\0maxCachedMemoryBytes\0workerMemoryLimitBytes\0workerMemoryReportSeconds\0",
		);
		writeFileSync(unsupported, "\0maxCachedMemoryBytes\0");
		withTarget = join(dir, "workerd-with-target");
		writeFileSync(
			withTarget,
			"\0maxCachedMemoryBytes\0workerMemoryLimitBytes\0processMemoryTargetBytes\0",
		);
		withReport = join(dir, "workerd-with-report");
		writeFileSync(
			withReport,
			"\0maxCachedMemoryBytes\0workerMemoryLimitBytes\0processMemoryTargetBytes\0reportNativeMemory\0",
		);
		withAll = join(dir, "workerd-with-all");
		writeFileSync(
			withAll,
			"\0maxCachedMemoryBytes\0workerMemoryLimitBytes\0processMemoryTargetBytes\0reportNativeMemory\0workerMemoryReportSeconds\0",
		);
	});

	afterEach(() => {
		rmSync(dir, { recursive: true });
	});

	function configure(
		binary: string,
		cacheBytes: string,
		env: Record<string, string> = {},
	): string {
		return execFileSync("sh", [SCRIPT, config, binary, cacheBytes], {
			encoding: "utf8",
			env: { PATH: process.env.PATH, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
	}

	function loader(): string | undefined {
		return /\(name = "loader", workerLoader = \(([^)]*)\)\)/.exec(
			readFileSync(config, "utf8"),
		)?.[1];
	}

	it("limits the cache and each worker by default", () => {
		configure(supported, "");
		expect(loader()).toBe(
			"maxCachedMemoryBytes = 1073741824, workerMemoryBudgetBytes = 536870912, workerMemoryLimitBytes = 1073741824",
		);
	});

	it("replaces the values it wrote before", () => {
		configure(supported, "");
		configure(supported, "2000000000", {
			WORKER_MEMORY_BUDGET_BYTES: "300000000",
			WORKER_MEMORY_LIMIT_BYTES: "600000000",
		});
		expect(loader()).toBe(
			"maxCachedMemoryBytes = 2000000000, workerMemoryBudgetBytes = 300000000, workerMemoryLimitBytes = 600000000",
		);
	});

	it("leaves out the limits a build does not know, and says so", () => {
		expect(configure(unsupported, "")).toContain("no memory limit per worker");
		expect(loader()).toBe("maxCachedMemoryBytes = 1073741824");
	});

	it("turns a limit off with 0", () => {
		configure(supported, "", { WORKER_MEMORY_BUDGET_BYTES: "0" });
		expect(loader()).toContain("workerMemoryBudgetBytes = 0,");
	});

	it("sets the target of the process, which is off by default", () => {
		configure(withTarget, "");
		expect(loader()).toMatch(/, processMemoryTargetBytes = 0$/);
		configure(withTarget, "", { HANDLER_MEMORY_TARGET_BYTES: "3000000000" });
		expect(loader()).toMatch(/, processMemoryTargetBytes = 3000000000$/);
	});

	it("leaves the target out for a build that only knows the limits", () => {
		const output = configure(supported, "", {
			HANDLER_MEMORY_TARGET_BYTES: "3000000000",
		});
		expect(output).toContain("no memory target for the process");
		expect(output).not.toContain("no memory limit per worker");
		expect(loader()).toContain("workerMemoryLimitBytes = 1073741824");
		expect(loader()).not.toContain("processMemoryTargetBytes");
	});

	it("reports native memory only if it is asked to", () => {
		configure(withReport, "");
		expect(loader()).toMatch(/, reportNativeMemory = false$/);
		configure(withReport, "", { WORKER_NATIVE_MEMORY_REPORT: "1" });
		expect(loader()).toMatch(/, reportNativeMemory = true$/);
	});

	it("leaves the report out for a build that does not know it", () => {
		const message = "cannot estimate the native memory";
		expect(configure(withTarget, "")).not.toContain(message);
		expect(
			configure(withTarget, "", { WORKER_NATIVE_MEMORY_REPORT: "1" }),
		).toContain(message);
		expect(loader()).toMatch(/, processMemoryTargetBytes = 0$/);
	});

	it("logs the memory of all workers only if asked to", () => {
		expect(configure(reporting, "")).not.toContain("cannot log");
		expect(loader()).toMatch(/, workerMemoryReportSeconds = 0$/);
		configure(reporting, "", { WORKER_MEMORY_REPORT_SECONDS: "600" });
		expect(loader()).toBe(
			"maxCachedMemoryBytes = 1073741824, workerMemoryBudgetBytes = 536870912, workerMemoryLimitBytes = 1073741824, workerMemoryReportSeconds = 600",
		);
	});

	it("leaves the log line out for a build that does not know it", () => {
		expect(configure(supported, "")).not.toContain("cannot log");
		expect(
			configure(supported, "", { WORKER_MEMORY_REPORT_SECONDS: "600" }),
		).toContain("cannot log the memory of all workers");
		expect(loader()).toBe(
			"maxCachedMemoryBytes = 1073741824, workerMemoryBudgetBytes = 536870912, workerMemoryLimitBytes = 1073741824",
		);
	});

	it("keeps the two reports apart for a build that knows both", () => {
		configure(withAll, "", {
			HANDLER_MEMORY_TARGET_BYTES: "3000000000",
			WORKER_NATIVE_MEMORY_REPORT: "1",
			WORKER_MEMORY_REPORT_SECONDS: "600",
		});
		expect(loader()).toMatch(
			/, processMemoryTargetBytes = 3000000000, reportNativeMemory = true, workerMemoryReportSeconds = 600$/,
		);
		configure(withAll, "", { WORKER_MEMORY_REPORT_SECONDS: "1" });
		expect(loader()).toMatch(
			/, reportNativeMemory = false, workerMemoryReportSeconds = 1$/,
		);
		configure(withAll, "", { WORKER_NATIVE_MEMORY_REPORT: "1" });
		expect(loader()).toMatch(
			/, reportNativeMemory = true, workerMemoryReportSeconds = 0$/,
		);
	});

	it.each([
		["100", { WORKER_NATIVE_MEMORY_REPORT: "yes" }],
		["100", { WORKER_MEMORY_REPORT_SECONDS: "10m" }],
		["100", { WORKER_MEMORY_REPORT_SECONDS: "4294967296" }],
		["100", { WORKER_MEMORY_BUDGET_BYTES: "512Mi" }],
		["100", { HANDLER_MEMORY_TARGET_BYTES: "60%" }],
		["1e9", {}],
		[
			"100",
			{
				WORKER_MEMORY_BUDGET_BYTES: "600000000",
				WORKER_MEMORY_LIMIT_BYTES: "500000000",
			},
		],
	])("refuses cache %s with %j", (cacheBytes, env) => {
		const before = readFileSync(config, "utf8");
		expect(() => configure(supported, cacheBytes, env)).toThrow();
		expect(readFileSync(config, "utf8")).toBe(before);
	});

	it.each([
		[{ WORKER_MEMORY_REPORT_SECONDS: "600" }, "configured 600\nstarted\n"],
		[{}, "started\n"],
	])("runs again at start-up with %j", (env, output) => {
		const stubs = {
			getent: "echo 127.0.0.1 STREAM localhost",
			sh: `case "$1" in
	*/configure-workerd-loader.sh) echo "configured $WORKER_MEMORY_REPORT_SECONDS" ;;
	*/handler-output.sh) echo started ;;
esac`,
		};
		for (const [name, script] of Object.entries(stubs)) {
			writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
			chmodSync(join(dir, name), 0o755);
		}
		const stdout = execFileSync("/bin/sh", [ENTRYPOINT], {
			encoding: "utf8",
			env: {
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				WORKERD_BIN: "/workerd",
				...env,
			},
		});
		expect(stdout.replace(/^Resolved: .*\n/, "")).toBe(output);
	});

	it("fails when the runtime binary is missing", () => {
		expect(() => configure(join(dir, "missing"), "")).toThrow();
	});
});
