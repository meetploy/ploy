import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createRequire, SourceMap } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { compactWorkerFile, joinSplitDirectives } from "./compact-worker.js";

const WORKER = `/*! kept-licence */
// a plain comment
class PaymentDeclinedError extends Error {
  constructor(message) {
    super(message);
    this.name = "PaymentDeclinedError";
  }
}
function chargeCustomer(amount) {
  if (amount > 100) {
    throw new PaymentDeclinedError(\`too much:
    \${amount}\`);
  }
  return amount;
}
${Array.from({ length: 150 }, (_, i) => `var ${"x".repeat(i + 1)}$ = function() {\n  "use strict";\n  return this;\n};`).join("\n")}
var strict = [${Array.from({ length: 150 }, (_, i) => `${"x".repeat(i + 1)}$`).join(", ")}];
var long = "${"word ".repeat(100)}";
var embedded = [${Array.from({ length: 150 }, (_, i) => JSON.stringify(`${"y".repeat(i)}{"use strict";\n\treturn 1}`)).join(", ")}];
export {
  PaymentDeclinedError,
  chargeCustomer,
  embedded,
  long,
  strict
};
`;

let root: string;
let file: string;

async function load() {
	const url = `${pathToFileURL(file).href}?${String(Math.random())}`;
	return (await import(/* @vite-ignore */ url)) as {
		PaymentDeclinedError: new (message: string) => Error;
		chargeCustomer: (amount: number) => number;
		embedded: string[];
		long: string;
		strict: (() => unknown)[];
	};
}

beforeEach(async () => {
	vi.stubEnv("BUILD_COMPACT_WORKER", "");
	root = await realpath(await mkdtemp(join(tmpdir(), "ploy-compact-")));
	const esbuild = dirname(
		createRequire(import.meta.url).resolve("esbuild/package.json"),
	);
	await mkdir(join(root, "node_modules/wrangler/node_modules"), {
		recursive: true,
	});
	await writeFile(join(root, "node_modules/wrangler/package.json"), "{}");
	await symlink(
		esbuild,
		join(root, "node_modules/wrangler/node_modules/esbuild"),
	);
	await writeFile(join(root, "package.json"), '{"type":"module"}');
	await mkdir(join(root, "dist"));
	file = join(root, "dist/worker.js");
	await writeFile(file, WORKER);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

describe("compactWorkerFile", () => {
	it("removes spaces and comments and keeps names, strings and licences", async () => {
		const original = await load();
		expect(await compactWorkerFile({ file, workingDir: root })).toBe(true);

		const code = await readFile(file, "utf8");
		expect(code.length).toBeLessThan(WORKER.length);
		expect(code).toContain("kept-licence");
		expect(code).not.toContain("a plain comment");
		expect(await readdir(join(root, "dist"))).toEqual(["worker.js"]);

		const compacted = await load();
		expect(compacted.PaymentDeclinedError.name).toBe("PaymentDeclinedError");
		expect(compacted.chargeCustomer.name).toBe("chargeCustomer");
		expect(compacted.long).toBe(original.long);
		expect(compacted.embedded).toEqual(original.embedded);
		expect(() => compacted.chargeCustomer(101)).toThrow("too much:\n    101");
	});

	it("points an error at a line and a small column of the same function", async () => {
		await compactWorkerFile({ file, workingDir: root });
		const { chargeCustomer } = await load();

		let error: unknown;
		try {
			chargeCustomer(101);
		} catch (thrown) {
			error = thrown;
		}
		const { name, stack = "" } = error as Error;
		expect(name).toBe("PaymentDeclinedError");
		const [, line, column] = /at chargeCustomer \(.*:(\d+):(\d+)\)/.exec(
			stack,
		)!;
		expect(Number(column)).toBeLessThan(200);
		expect(
			(await readFile(file, "utf8")).split("\n")[Number(line) - 1],
		).toMatch(/throw|PaymentDeclinedError/);
	});

	it("keeps every directive in one piece", async () => {
		await compactWorkerFile({ file, workingDir: root });
		const code = await readFile(file, "utf8");
		expect(code.match(/\{\n?"use strict";\n?return this/g)).toHaveLength(150);
		// Outside a module only the directive makes a function strict.
		for (const read of (await load()).strict) {
			expect(runInNewContext(`(${String(read)})()`)).toBeUndefined();
		}
	});

	it("rewrites the source map for the new lines", async () => {
		const { transform } = await import("esbuild");
		const source = WORKER.replaceAll(/^ {2,}/gm, "");
		const bundled = await transform(source, {
			sourcemap: true,
			sourcefile: "app.ts",
			loader: "ts",
		});
		await writeFile(
			file,
			`${bundled.code}//# sourceMappingURL=worker.js.map\n`,
		);
		await writeFile(`${file}.map`, bundled.map);

		await compactWorkerFile({ file, workingDir: root, sourceMap: true });

		const code = (await readFile(file, "utf8")).split("\n");
		const map = new SourceMap(
			JSON.parse(
				await readFile(`${file}.map`, "utf8"),
			) as ConstructorParameters<typeof SourceMap>[0],
		);
		const original = source.split("\n");
		const checked = code.flatMap((text, line) =>
			[...text.matchAll(/return this/g)].map(({ index }) => {
				const entry = map.findEntry(line, index);
				if (!("originalLine" in entry)) {
					throw new Error("not mapped");
				}
				expect(entry.originalSource).toMatch(/app\.ts$/);
				return original[entry.originalLine].slice(entry.originalColumn);
			}),
		);
		expect(checked).toHaveLength(150);
		expect(new Set(checked)).toEqual(new Set(["return this;"]));
		expect(await readdir(join(root, "dist"))).toEqual([
			"worker.js",
			"worker.js.map",
		]);
	});

	it("leaves the file as it was when the bundle cannot be read", async () => {
		await writeFile(file, "export {");
		expect(await compactWorkerFile({ file, workingDir: root })).toBe(false);
		expect(await readFile(file, "utf8")).toBe("export {");
		expect(await readdir(join(root, "dist"))).toEqual(["worker.js"]);
	});

	it.each(["false", "0", "off"])(
		"does nothing when BUILD_COMPACT_WORKER is %s",
		async (value) => {
			vi.stubEnv("BUILD_COMPACT_WORKER", value);
			expect(await compactWorkerFile({ file, workingDir: root })).toBe(false);
			expect(await readFile(file, "utf8")).toBe(WORKER);
			expect(await readdir(join(root, "dist"))).toEqual(["worker.js"]);
		},
	);

	it("never leaves half a file when the step is killed while writing", async () => {
		const esbuild = join(root, "node_modules/wrangler/node_modules/esbuild");
		await rm(esbuild, { recursive: true });
		await mkdir(join(esbuild, "bin"), { recursive: true });
		await writeFile(
			join(esbuild, "bin/esbuild"),
			`#!/bin/sh\nprintf 'export {' > "\${2#--outfile=}"\nkill -9 $$\n`,
			{ mode: 0o755 },
		);
		expect(await compactWorkerFile({ file, workingDir: root })).toBe(false);
		expect(await readFile(file, "utf8")).toBe(WORKER);
		expect(await readdir(join(root, "dist"))).toEqual(["worker.js"]);
	});
});

describe("joinSplitDirectives", () => {
	it("moves the source map along with what follows the directive", () => {
		// Columns 0 and 13 of the first line, 5 and 6 of the second.
		expect(
			joinSplitDirectives(
				`function a(){"use st\\\nrict";return b}\nc();`,
				"AAAA,aACA;KACA,CAAA;AACA",
			),
		).toEqual({
			code: `function a(){"use strict";return b}\nc();`,
			mappings: "AAAA,aACA,YACA,CAAA;AACA",
		});
	});

	it("leaves whole directives and other split strings alone", () => {
		const code = `"use strict";var a="some te\\\nxt";`;
		expect(joinSplitDirectives(code)).toEqual({ code, mappings: "" });
	});
});
