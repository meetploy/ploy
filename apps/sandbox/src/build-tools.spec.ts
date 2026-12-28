import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { expect, test } from "vitest";

const exec = promisify(execFile);

test("installs the default Node before package managers regardless of list order", async () => {
	const root = await mkdtemp(join(tmpdir(), "ploy-build-tools-"));
	try {
		const bin = join(root, "bin");
		const asdf = join(root, "asdf");
		await mkdir(bin);
		await mkdir(join(asdf, "bin"), { recursive: true });
		for (const tool of ["curl", "tar"]) {
			await writeFile(join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		}
		await writeFile(
			join(asdf, "bin/asdf"),
			`#!/bin/sh
set -eu
if [ "$1" != install ]; then exit 0; fi
if [ "$2" = nodejs ]; then
 touch "$ASDF_DATA_DIR/node-$3"
else
 test -f "$ASDF_DATA_DIR/node-$ASDF_NODEJS_VERSION" || exit 126
fi
printf '%s %s\\n' "$2" "$3" >> "$ASDF_DATA_DIR/installed"
`,
			{ mode: 0o700 },
		);
		const cached = join(root, "cached");
		const defaults = join(root, "defaults");
		await writeFile(cached, "pnpm 10.29.2\nnodejs 24.13.0\nyarn 1.22.22\n");
		await writeFile(defaults, "nodejs 24.13.1\npnpm 10.28.1\nyarn 1.22.22\n");
		await exec(
			"bash",
			[
				fileURLToPath(
					new URL("../../../infra/sandbox/build-tools.sh", import.meta.url),
				),
				cached,
				defaults,
			],
			{
				cwd: root,
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					ASDF_DATA_DIR: asdf,
				},
			},
		);
		expect(
			(await readFile(join(asdf, "installed"), "utf8")).trim().split("\n"),
		).toEqual([
			"nodejs 24.13.0",
			"nodejs 24.13.1",
			"pnpm 10.29.2",
			"pnpm 10.28.1",
			"yarn 1.22.22",
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("retries a failed install after dropping its download", async () => {
	const root = await mkdtemp(join(tmpdir(), "ploy-build-tools-"));
	try {
		const bin = join(root, "bin");
		const asdf = join(root, "asdf");
		await mkdir(bin);
		await mkdir(join(asdf, "bin"), { recursive: true });
		for (const tool of ["curl", "tar", "sleep"]) {
			await writeFile(join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		}
		await writeFile(
			join(asdf, "bin/asdf"),
			`#!/bin/sh
set -eu
if [ "$1" != install ]; then exit 0; fi
download="$ASDF_DATA_DIR/downloads/$2/$3"
if [ "$2" = yarn ] && [ ! -f "$ASDF_DATA_DIR/yarn-failed" ]; then
 mkdir -p "$download"
 touch "$download/corrupt.tar.gz" "$ASDF_DATA_DIR/yarn-failed"
 exit 1
fi
test ! -e "$download/corrupt.tar.gz"
printf '%s %s\\n' "$2" "$3" >> "$ASDF_DATA_DIR/installed"
`,
			{ mode: 0o700 },
		);
		const cached = join(root, "cached");
		const defaults = join(root, "defaults");
		await writeFile(cached, "yarn 1.22.22\n");
		await writeFile(defaults, "nodejs 24.13.1\npnpm 10.28.1\n");
		await exec(
			"bash",
			[
				fileURLToPath(
					new URL("../../../infra/sandbox/build-tools.sh", import.meta.url),
				),
				cached,
				defaults,
			],
			{
				cwd: root,
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					ASDF_DATA_DIR: asdf,
				},
			},
		);
		expect(
			(await readFile(join(asdf, "installed"), "utf8")).trim().split("\n"),
		).toEqual(["nodejs 24.13.1", "pnpm 10.28.1", "yarn 1.22.22"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
