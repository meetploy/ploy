import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

import { DockerRuntime } from "./docker-runtime.js";
import {
	containerShell,
	isMutableTag,
	shellQuote,
	TIMEOUT_FALLBACK,
} from "./docker.js";
import { redactCredentials } from "./log.js";

describe("shellQuote", () => {
	test("wraps plain values in single quotes", () => {
		expect(shellQuote("hello")).toBe("'hello'");
	});

	test("escapes embedded single quotes safely", () => {
		expect(shellQuote("it's")).toBe("'it'\\''s'");
	});

	test("leaves shell metacharacters inert", () => {
		expect(shellQuote("a; rm -rf /")).toBe("'a; rm -rf /'");
		expect(shellQuote("$(whoami)")).toBe("'$(whoami)'");
	});
});

describe("isMutableTag", () => {
	test("treats :latest and untagged images as mutable", () => {
		expect(isMutableTag("ploy-sandbox:latest")).toBe(true);
		expect(isMutableTag("ploy-sandbox")).toBe(true);
		expect(isMutableTag("ghcr.io/meetploy/ploy-sandbox-runtime")).toBe(true);
		expect(isMutableTag("ghcr.io/meetploy/ploy-sandbox-runtime:latest")).toBe(
			true,
		);
	});

	test("treats pinned tags and digests as immutable", () => {
		expect(isMutableTag("ploy-sandbox:1.2.3")).toBe(false);
		expect(isMutableTag("ghcr.io/meetploy/ploy-sandbox-runtime:v2")).toBe(
			false,
		);
		expect(isMutableTag("ploy-sandbox@sha256:abcdef")).toBe(false);
	});

	test("ignores a port in the registry host", () => {
		expect(isMutableTag("localhost:5000/ploy-sandbox")).toBe(true);
		expect(isMutableTag("localhost:5000/ploy-sandbox:latest")).toBe(true);
		expect(isMutableTag("localhost:5000/ploy-sandbox:1.0")).toBe(false);
	});
});

describe("containerShell", () => {
	test("runs the command directly without a timeout", () => {
		expect(containerShell("echo hi")).toEqual(["sh", "-c", "echo hi"]);
	});

	test("passes the command and a deadline one second past the timeout", () => {
		const argv = containerShell("echo hi", 2500);
		expect(argv.slice(-2)).toEqual(["4", "echo hi"]);
		expect(argv[2]).toContain('timeout -s KILL "$0"');
	});

	test("the fallback kills a command that outlives its deadline", () => {
		const started = Date.now();
		const result = spawnSync("sh", ["-c", TIMEOUT_FALLBACK, "1", "sleep 10"]);
		expect(Date.now() - started).toBeLessThan(5000);
		expect(result.status).toBe(137);
	});

	test("the fallback keeps the exit code and output of a command that finishes", () => {
		const result = spawnSync("sh", [
			"-c",
			TIMEOUT_FALLBACK,
			"5",
			"echo out; exit 3",
		]);
		expect(result.status).toBe(3);
		expect(result.stdout.toString()).toBe("out\n");
	});
});

describe("redactCredentials", () => {
	test("masks userinfo in URLs", () => {
		expect(
			redactCredentials(
				"fatal: could not read from https://x-access-token:ghs_abc@github.com/o/r.git",
			),
		).toBe("fatal: could not read from https://***@github.com/o/r.git");
	});
});

describe("DockerRuntime.isAvailable", () => {
	let bin: string | undefined;

	afterEach(async () => {
		vi.unstubAllEnvs();
		if (bin) {
			await rm(bin, { recursive: true });
			bin = undefined;
		}
	});

	test.each([
		["answers", "echo 28.0.0", true],
		["cannot reach its daemon", "exit 1", false],
		["hangs", "exec sleep 20", false],
	])("a docker command that %s", async (_name, script, expected) => {
		bin = await mkdtemp(join(tmpdir(), "ploy-docker-"));
		await writeFile(join(bin, "docker"), `#!/bin/sh\n${script}\n`, {
			mode: 0o755,
		});
		vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
		const startedAt = performance.now();
		expect(await new DockerRuntime().isAvailable()).toBe(expected);
		expect(performance.now() - startedAt).toBeLessThan(5000);
	});
});
