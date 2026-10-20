import { execFile } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { expect, test } from "vitest";

const exec = promisify(execFile);
const script = fileURLToPath(
	new URL("../../../infra/sandbox/install-empryo.sh", import.meta.url),
);

test.each([
	["aarch64", "arm64"],
	["x86_64", "x64-baseline"],
])(
	"rejects corrupted %s archives before extraction and removes staging",
	async (machine, variant) => {
		const root = await mkdtemp(join(tmpdir(), "ploy-empryo-test-"));
		try {
			const bin = join(root, "bin");
			const scratch = join(root, "scratch");
			await mkdir(bin);
			await mkdir(scratch);
			await writeFile(
				join(bin, "uname"),
				`#!/bin/sh\nif [ "$1" = -s ]; then echo Linux; else echo ${machine}; fi\n`,
				{ mode: 0o700 },
			);
			await writeFile(
				join(bin, "curl"),
				`#!/bin/sh
printf '%s\\n' "$@" > "$PLOY_TEST_ROOT/download-args"
while [ "$1" != -o ]; do shift; done
printf tampered > "$2"
`,
				{ mode: 0o700 },
			);
			await writeFile(
				join(bin, "tar"),
				'#!/bin/sh\ntouch "$PLOY_TEST_ROOT/extracted"\nexit 99\n',
				{ mode: 0o700 },
			);
			await expect(
				exec("bash", [script], {
					env: {
						...process.env,
						PATH: `${bin}:${process.env.PATH ?? ""}`,
						TMPDIR: scratch,
						PLOY_TEST_ROOT: root,
					},
				}),
			).rejects.toMatchObject({ code: 1 });
			expect(await readFile(join(root, "download-args"), "utf8")).toContain(
				`https://dl.empryo.com/v3.10.2-beta/empryo-3.10.2-beta-linux-${variant}.tar.gz`,
			);
			expect(await readdir(root)).not.toContain("extracted");
			expect(await readdir(scratch)).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);
