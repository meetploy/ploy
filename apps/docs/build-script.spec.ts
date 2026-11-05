import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { scripts } = JSON.parse(
	readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { scripts: { build: string } };

let fixture: string;

beforeEach(() => {
	fixture = mkdtempSync(join(tmpdir(), "docs-build-script-"));
	const bin = join(fixture, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "fumadocs-mdx"),
		'#!/bin/sh\nexit "$BUILD_TEST_FUMADOCS_STATUS"\n',
		{ mode: 0o755 },
	);
	writeFileSync(
		join(bin, "next"),
		[
			"#!/bin/sh",
			'test "$1" = build && test "$2" = --webpack || exit 98',
			'test "$BUILD_TEST_NEXT_STATUS" = 0 || exit "$BUILD_TEST_NEXT_STATUS"',
			"mkdir -p .next/static",
			"printf 'static asset' > .next/static/asset.txt",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
});

afterEach(() => {
	rmSync(fixture, { recursive: true, force: true });
});

function runBuild(fumadocsStatus = 0, nextStatus = 0) {
	return spawnSync("/bin/sh", ["-c", scripts.build], {
		cwd: fixture,
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${join(fixture, "bin")}:${process.env.PATH}`,
			BUILD_TEST_FUMADOCS_STATUS: String(fumadocsStatus),
			BUILD_TEST_NEXT_STATUS: String(nextStatus),
		},
	});
}

describe("docs build script", () => {
	it("preserves a failed fumadocs-mdx exit status", () => {
		const result = runBuild(23);

		expect(result.error).toBeUndefined();
		expect(result.status).toBe(23);
		expect(existsSync(join(fixture, ".next"))).toBe(false);
	});

	it("preserves a failed next build exit status", () => {
		const result = runBuild(0, 42);

		expect(result.error).toBeUndefined();
		expect(result.status).toBe(42);
		expect(existsSync(join(fixture, ".next"))).toBe(false);
	});

	it("succeeds without an optional public directory", () => {
		const result = runBuild();

		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		expect(
			readFileSync(
				join(fixture, ".next/standalone/apps/docs/.next/static/asset.txt"),
				"utf8",
			),
		).toBe("static asset");
		expect(existsSync(join(fixture, ".next/standalone/apps/docs/public"))).toBe(
			false,
		);
	});

	it("copies an existing public directory", () => {
		mkdirSync(join(fixture, "public"));
		writeFileSync(join(fixture, "public/asset.txt"), "public asset");

		const result = runBuild();

		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		expect(
			readFileSync(
				join(fixture, ".next/standalone/apps/docs/public/asset.txt"),
				"utf8",
			),
		).toBe("public asset");
	});
});
