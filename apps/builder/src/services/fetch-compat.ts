import { readdir, readFile } from "fs/promises";
import { join, relative, resolve, sep } from "path";

/**
 * Ploy's runtime rejects `redirect: "error"` in a fetch or Request init with
 * `TypeError: Invalid redirect value`. TypeScript with the DOM lib accepts it
 * and Node runs it, so it only surfaces once a deployed worker makes the
 * request. This scan finds the literal in a built worker bundle so the build
 * log can say so before then.
 *
 * It reports rather than fails: a bundle can carry code that never runs
 * there, such as browser-only modules that were bundled for server
 * rendering, or a library that only uses the option with its own HTTP client.
 */

export const FETCH_RUNTIME_DOCS_URL =
	"https://docs.meetploy.com/workers/runtime-differences";

const REDIRECT_ERROR_PATTERN = /\bredirect\s*:\s*(["'`])error\1/g;

// undici's internal request records (WebSocket handshakes, its own fetch
// implementation) set `redirect: "error"` next to `urlList`. Those are not a
// fetch init and are bundled into many Node-targeted dependencies.
const INTERNAL_REQUEST_MARKER = /\burlList\s*:/;
const INTERNAL_REQUEST_LOOKBEHIND = 400;

const SNIPPET_RADIUS = 60;
const MAX_REPORTED_FILES = 5;
const BUNDLE_EXTENSIONS = [".js", ".mjs", ".cjs"];

export interface RedirectErrorMatch {
	index: number;
	snippet: string;
}

export interface RedirectErrorFinding {
	file: string;
	count: number;
	snippet: string;
}

export function findRedirectErrorInits(source: string): RedirectErrorMatch[] {
	const matches: RedirectErrorMatch[] = [];
	for (const match of source.matchAll(REDIRECT_ERROR_PATTERN)) {
		const index = match.index;
		const before = source.slice(
			Math.max(0, index - INTERNAL_REQUEST_LOOKBEHIND),
			index,
		);
		const objectStart = before.lastIndexOf("{");
		const sameObject = objectStart === -1 ? before : before.slice(objectStart);
		if (INTERNAL_REQUEST_MARKER.test(sameObject)) {
			continue;
		}
		matches.push({
			index,
			snippet: source
				.slice(
					Math.max(0, index - SNIPPET_RADIUS),
					index + match[0].length + SNIPPET_RADIUS,
				)
				.replace(/\s+/g, " ")
				.trim(),
		});
	}
	return matches;
}

async function listBundleFiles(
	dir: string,
	excluded: string[],
): Promise<string[]> {
	const files: string[] = [];
	const entries = await readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules") {
				continue;
			}
			const resolved = resolve(path);
			if (
				excluded.some(
					(exclude) =>
						resolved === exclude || resolved.startsWith(exclude + sep),
				)
			) {
				continue;
			}
			files.push(...(await listBundleFiles(path, excluded)));
		} else if (
			entry.isFile() &&
			BUNDLE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))
		) {
			files.push(path);
		}
	}
	return files;
}

/**
 * Scans the JavaScript files of a built worker for a `redirect: "error"`
 * fetch init. `excludeDirs` holds directories served to browsers (static
 * assets), where the option is valid.
 */
export async function scanWorkerBundleForRedirectError(
	outputDir: string,
	excludeDirs: (string | undefined)[] = [],
): Promise<RedirectErrorFinding[]> {
	const excluded = excludeDirs
		.filter((dir): dir is string => Boolean(dir))
		.map((dir) => resolve(dir));
	const findings: RedirectErrorFinding[] = [];
	for (const file of await listBundleFiles(outputDir, excluded)) {
		const matches = findRedirectErrorInits(await readFile(file, "utf-8"));
		if (matches.length > 0) {
			findings.push({
				file: relative(outputDir, file),
				count: matches.length,
				snippet: matches[0].snippet,
			});
		}
	}
	return findings;
}

export function formatRedirectErrorWarning(
	findings: RedirectErrorFinding[],
): string {
	const total = findings.reduce((sum, finding) => sum + finding.count, 0);
	const locations = findings
		.slice(0, MAX_REPORTED_FILES)
		.map(
			(finding) =>
				`  ${finding.file} (${String(finding.count)}x): …${finding.snippet}…`,
		);
	if (findings.length > MAX_REPORTED_FILES) {
		locations.push(
			`  …and ${String(findings.length - MAX_REPORTED_FILES)} more files`,
		);
	}
	return [
		`The worker bundle sets redirect: "error" on a fetch or Request ${total === 1 ? "once" : `${String(total)} times`}. Ploy rejects that option at runtime: the call fails with TypeError: Invalid redirect value.`,
		...locations,
		`Use redirect: "manual" and treat a 3xx response.status as the error. If this code only runs in the browser, you can ignore this warning. See ${FETCH_RUNTIME_DOCS_URL}`,
	].join("\n");
}
