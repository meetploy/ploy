import { execFileSync } from "node:child_process";
import {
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
const CONFIG = join(import.meta.dirname, "../apps/handler/workerd.capnp");

describe("configure-workerd-loader.sh", () => {
	let dir: string;
	let config: string;
	let supported: string;
	let withoutReport: string;
	let unsupported: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "configure-workerd-loader-"));
		config = join(dir, "workerd.capnp");
		supported = join(dir, "workerd-new");
		withoutReport = join(dir, "workerd-without-report");
		unsupported = join(dir, "workerd-old");
		copyFileSync(CONFIG, config);
		writeFileSync(
			supported,
			"\0maxCachedMemoryBytes\0workerMemoryLimitBytes\0processMemoryTargetBytes\0workerMemoryReportSeconds\0",
		);
		writeFileSync(
			withoutReport,
			"\0maxCachedMemoryBytes\0workerMemoryLimitBytes\0",
		);
		writeFileSync(unsupported, "\0maxCachedMemoryBytes\0");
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

	it("limits the cache and each worker, and reports all of them, by default", () => {
		configure(supported, "");
		expect(loader()).toBe(
			"maxCachedMemoryBytes = 1073741824, workerMemoryBudgetBytes = 536870912, workerMemoryLimitBytes = 1073741824, processMemoryTargetBytes = 1610612736, workerMemoryReportSeconds = 600, reportNativeMemory = true",
		);
	});

	it("replaces the values it wrote before", () => {
		configure(supported, "");
		configure(supported, "2000000000", {
			WORKER_MEMORY_BUDGET_BYTES: "300000000",
			WORKER_MEMORY_LIMIT_BYTES: "600000000",
		});
		expect(loader()).toBe(
			"maxCachedMemoryBytes = 2000000000, workerMemoryBudgetBytes = 300000000, workerMemoryLimitBytes = 600000000, processMemoryTargetBytes = 3000000000, workerMemoryReportSeconds = 600, reportNativeMemory = true",
		);
	});

	it("leaves out the limits a build does not know, and says so", () => {
		expect(configure(unsupported, "")).toContain("no memory limit per worker");
		expect(loader()).toBe("maxCachedMemoryBytes = 1073741824");
	});

	it("keeps the limits of a build without the report, and says so", () => {
		expect(configure(withoutReport, "")).toContain(
			"cannot report the memory of all workers",
		);
		expect(loader()).toBe(
			"maxCachedMemoryBytes = 1073741824, workerMemoryBudgetBytes = 536870912, workerMemoryLimitBytes = 1073741824",
		);
	});

	it("has no target for the process without a limit for the cache", () => {
		configure(supported, "0");
		expect(loader()).toContain("processMemoryTargetBytes = 0,");
	});

	it("turns a limit off with 0", () => {
		configure(supported, "", { WORKER_MEMORY_BUDGET_BYTES: "0" });
		expect(loader()).toContain("workerMemoryBudgetBytes = 0,");
	});

	it.each([
		["100", { WORKER_MEMORY_BUDGET_BYTES: "512Mi" }],
		["1e9", {}],
		["010", {}],
		["1000000000000000", {}],
		["9223372036854775807", {}],
		["100", { WORKER_MEMORY_BUDGET_BYTES: "99999999999999999999" }],
		["100", { WORKER_MEMORY_LIMIT_BYTES: "99999999999999999999" }],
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

	it("fails when the runtime binary is missing", () => {
		expect(() => configure(join(dir, "missing"), "")).toThrow();
	});
});
