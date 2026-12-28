import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join } from "node:path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

/**
 * Where a line of the compacted bundle ends, give or take a token. Without a
 * limit whole modules end up on one line and every stack trace points at
 * column 500,000 of it; with it an error's line and column stay as small as in
 * the bundle before, for about 1% of its size.
 */
const LINE_LENGTH = 120;

const BASE64 =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Reads the first number of a source map segment: its column in the bundle. */
function readColumn(segment: string): { column: number; length: number } {
	let value = 0;
	let length = 0;
	let digit: number;
	do {
		digit = BASE64.indexOf(segment[length]);
		value += (digit & 31) * 2 ** (5 * length);
		length++;
	} while (digit & 32);
	return { column: value % 2 ? -(value - 1) / 2 : value / 2, length };
}

function writeColumn(column: number): string {
	let value = column < 0 ? -column * 2 + 1 : column * 2;
	let text = "";
	do {
		const digit = value % 32;
		value = Math.floor(value / 32);
		text += BASE64[value > 0 ? digit + 32 : digit];
	} while (value > 0);
	return text;
}

/** Appends a line of a source map to the one before, `width` columns in. */
function joinMappedLines(line: string, next: string, width: number): string {
	if (next === "") {
		return line;
	}
	// Columns count from the segment before, and from 0 on a new line.
	const last = line
		.split(",")
		.reduce(
			(sum, segment) => sum + (segment ? readColumn(segment).column : 0),
			0,
		);
	const { column, length } = readColumn(next);
	return `${line}${line && ","}${writeColumn(width + column - last)}${next.slice(length)}`;
}

/**
 * esbuild's line limit also ends lines inside strings, as a backslash and a
 * line break. That is the same string, but `"use strict"` is no directive any
 * more (evanw/esbuild, up to at least 0.28.2). Puts those two lines together
 * again, in the source map too. Text that only looks like a directive, such as
 * code inside a string, keeps its value.
 */
export function joinSplitDirectives(
	code: string,
	mappings = "",
): { code: string; mappings: string } {
	const mapped = mappings.split(";");
	const lines: string[] = [];
	const mappedLines: string[] = [];
	for (const [index, line] of code.split("\n").entries()) {
		const previous = lines.at(-1);
		if (previous?.endsWith("\\")) {
			const start = previous.slice(0, -1);
			const quote = Math.max(start.lastIndexOf('"'), start.lastIndexOf("'"));
			if (quote >= 0 && /^(["'])use strict\1/.test(start.slice(quote) + line)) {
				lines[lines.length - 1] = start + line;
				mappedLines[mappedLines.length - 1] = joinMappedLines(
					mappedLines[mappedLines.length - 1],
					mapped[index] ?? "",
					start.length,
				);
				continue;
			}
		}
		lines.push(line);
		mappedLines.push(mapped[index] ?? "");
	}
	return {
		code: lines.join("\n"),
		mappings: mappings && mappedLines.join(";"),
	};
}

/**
 * The way back for the whole step: with BUILD_COMPACT_WORKER set to anything
 * but true, bundles are deployed the way the bundlers printed them. Sandbox
 * builds get the builder's setting with their job.
 */
export function compactsWorkers(): boolean {
	return (process.env.BUILD_COMPACT_WORKER || "true") === "true";
}

export interface CompactWorkerFileOptions {
	file: string;
	workingDir: string;
	/** Rewrite the source map next to the file, so it fits the new lines. */
	sourceMap?: boolean;
	deploymentId?: string;
}

/**
 * Removes indentation, spaces and comments from a bundled worker file. The
 * runtime keeps a worker's source in memory for as long as the worker is
 * loaded, twice, so what a bundler adds to make its output pretty costs every
 * running copy of the app.
 *
 * Only that: names stay as they are, so `error.name`, `constructor.name` and
 * the functions in a stack trace read as before, no code is rewritten, and
 * licence comments (`@license`, `@preserve`, `/*!`) are kept.
 *
 * The file works without this, so a failure is a warning and leaves it as it was.
 */
export async function compactWorkerFile({
	file,
	workingDir,
	sourceMap = false,
	deploymentId,
}: CompactWorkerFileOptions): Promise<boolean> {
	if (!compactsWorkers()) {
		return false;
	}
	const name = basename(file);
	// Next to the file, where the bundle's own source map reference still holds.
	const original = file.replace(/\.js$/, ".original.js");
	try {
		const before = (await stat(file)).size;
		const startTime = Date.now();
		// The esbuild that wrangler has just printed the bundle with, so it reads
		// whatever syntax that one wrote.
		const wrangler = createRequire(join(workingDir, "package.json")).resolve(
			"wrangler/package.json",
		);
		const esbuild = createRequire(wrangler).resolve("esbuild/bin/esbuild");
		await rename(file, original);
		const result = await execStream(
			[
				esbuild,
				original,
				`--outfile=${file}`,
				"--minify-whitespace",
				`--line-limit=${String(LINE_LENGTH)}`,
				"--legal-comments=inline",
				"--platform=neutral",
				"--target=esnext",
				// The app's tsconfig.json is about its sources, not this bundle.
				"--tsconfig-raw={}",
				"--log-level=error",
				// esbuild follows the reference in the bundle and maps to its sources.
				...(sourceMap ? ["--sourcemap=linked", "--allow-overwrite"] : []),
			],
			{ cwd: workingDir, deploymentId, command: `compact ${name}` },
		);
		if (result.exitCode !== 0) {
			throw new Error(String(result.stderr).trim());
		}

		const map = sourceMap
			? (JSON.parse(await readFile(`${file}.map`, "utf-8")) as {
					mappings: string;
				})
			: undefined;
		const joined = joinSplitDirectives(
			await readFile(file, "utf-8"),
			map?.mappings,
		);
		await writeFile(file, joined.code, "utf-8");
		if (map) {
			map.mappings = joined.mappings;
			await writeFile(`${file}.map`, JSON.stringify(map), "utf-8");
		}
		await rm(original);

		const after = (await stat(file)).size;
		const message = `Compacted ${name} from ${(before / 1e6).toFixed(1)} MB to ${(after / 1e6).toFixed(1)} MB in ${String(Date.now() - startTime)}ms`;
		logger.info(message);
		if (deploymentId) {
			await addLogEntry(deploymentId, BuildLogLevel.INFO, message);
		}
		return true;
	} catch (error) {
		await rename(original, file).catch(() => undefined);
		const message = `Could not compact ${name}, deploying it as it is: ${error instanceof Error ? error.message : String(error)}`;
		logger.warn(message);
		if (deploymentId) {
			await addLogEntry(deploymentId, BuildLogLevel.WARNING, message);
		}
		return false;
	}
}
