import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ENTRYPOINT = join(import.meta.dirname, "handler-entrypoint.sh");
const GIB = 1024 ** 3;

describe("memory settings of handler-entrypoint.sh", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "handler-entrypoint-"));
		const stubs = {
			getent: "echo 127.0.0.1 STREAM localhost",
			// Runs instead of configure-workerd-loader.sh and handler-output.sh, with
			// the same arguments.
			sh: `case "$1" in
	*/configure-workerd-loader.sh) echo "cache=$4 target=\${HANDLER_MEMORY_TARGET_BYTES:-}" >"${join(dir, "configured")}" ;;
	*/handler-output.sh) echo started ;;
esac`,
		};
		for (const [name, script] of Object.entries(stubs)) {
			writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
			chmodSync(join(dir, name), 0o755);
		}
	});

	afterEach(() => {
		rmSync(dir, { recursive: true });
	});

	function start(env: Record<string, string>) {
		const result = spawnSync("/bin/sh", [ENTRYPOINT], {
			encoding: "utf8",
			env: {
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				WORKERD_BIN: "/workerd",
				...env,
			},
		});
		const file = join(dir, "configured");
		return {
			started: result.stdout.includes("started"),
			error: result.stderr,
			configured: existsSync(file) ? readFileSync(file, "utf8").trim() : null,
		};
	}

	const share = (request: number, percent: number) =>
		String(Math.floor(request / 100) * percent);

	it("takes both values from the memory request", () => {
		expect(
			start({ HANDLER_MEMORY_REQUEST_BYTES: String(4 * GIB) }),
		).toMatchObject({
			started: true,
			configured: `cache=${share(4 * GIB, 60)} target=${share(4 * GIB, 60)}`,
		});
	});

	it("has a share of its own for the target", () => {
		const { configured } = start({
			HANDLER_MEMORY_REQUEST_BYTES: String(4 * GIB),
			WORKER_CACHE_MEMORY_PERCENT: "30",
			HANDLER_MEMORY_TARGET_PERCENT: "70",
		});
		expect(configured).toBe(
			`cache=${share(4 * GIB, 30)} target=${share(4 * GIB, 70)}`,
		);
	});

	it("turns only the target off with 0", () => {
		const { configured } = start({
			HANDLER_MEMORY_REQUEST_BYTES: String(4 * GIB),
			HANDLER_MEMORY_TARGET_PERCENT: "0",
		});
		expect(configured).toBe(`cache=${share(4 * GIB, 60)} target=0`);
	});

	it("prefers byte counts that are set outright", () => {
		const { configured } = start({
			HANDLER_MEMORY_REQUEST_BYTES: String(4 * GIB),
			WORKER_CACHE_MEMORY_BYTES: "1000",
			HANDLER_MEMORY_TARGET_BYTES: "2000",
		});
		expect(configured).toBe("cache=1000 target=2000");
	});

	it.each([
		{ WORKER_NATIVE_MEMORY_REPORT: "1" },
		{ WORKER_MEMORY_REPORT_SECONDS: "600" },
	])("applies a memory report without any other value: %o", (env) => {
		expect(start(env)).toMatchObject({
			started: true,
			configured: "cache= target=",
		});
	});

	it("keeps what the image was built with if nothing is set", () => {
		expect(start({})).toMatchObject({ started: true, configured: null });
	});

	it.each(["91", "-1", "60%"])("refuses a target of %s percent", (percent) => {
		const result = start({
			HANDLER_MEMORY_REQUEST_BYTES: String(4 * GIB),
			HANDLER_MEMORY_TARGET_PERCENT: percent,
		});
		expect(result).toMatchObject({ started: false, configured: null });
		expect(result.error).toContain("HANDLER_MEMORY_TARGET_PERCENT");
	});
});
