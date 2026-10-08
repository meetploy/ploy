import { exec } from "child_process";
import { access, readFile, rm, writeFile } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
import { setTimeout as sleep } from "timers/promises";
import { promisify } from "util";

import { logger } from "@meetploy/logger";

import { getChildEnvironment } from "./exec-stream.js";

import type { ExecOptions } from "node:child_process";

const rawExec = promisify(exec);
const execAsync = (command: string, options: ExecOptions = {}) =>
	rawExec(command, {
		...options,
		env: getChildEnvironment(options.env),
		encoding: "utf8",
	});

const REPAIR_ATTEMPTS = 3;
const REPAIR_RETRY_DELAY_MS = 2000;

/**
 * Serializes all asdf operations (install, uninstall, health check, repair)
 * across the concurrent builds running in this process. asdf mutates shared
 * state under $ASDF_DATA_DIR — without this lock, one build's health check can
 * observe another build's half-extracted install and "repair" it with an
 * uninstall, corrupting a version that was healthy or actively installing.
 * That race is self-perpetuating on busy hosts, which is why unlocked repair
 * kept failing repeatedly.
 */
let asdfLock: Promise<unknown> = Promise.resolve();

function withAsdfLock<T>(task: () => Promise<T>): Promise<T> {
	const run = asdfLock.then(task, task);
	asdfLock = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

const DEFAULT_VERSIONS: Record<string, string> = {
	pnpm: "10.14.0",
	npm: "10.9.2",
	yarn: "1.22.22",
};

const SUPPORTED_PACKAGE_MANAGERS = ["pnpm", "npm", "yarn"] as const;
type SupportedPackageManager = (typeof SUPPORTED_PACKAGE_MANAGERS)[number];

export interface ParsedPackageManager {
	name: SupportedPackageManager;
	version: string;
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Parses the package manager name and version from the packageManager field in package.json.
 * The packageManager field format is: "<name>@version" or "<name>@version+sha..."
 *
 * @param packageManagerValue - The value of the packageManager field
 * @returns The parsed package manager name and version, or null if not supported
 */
function parsePackageManager(
	packageManagerValue: string,
): ParsedPackageManager | null {
	for (const pm of SUPPORTED_PACKAGE_MANAGERS) {
		if (packageManagerValue.startsWith(`${pm}@`)) {
			// Extract version: "pnpm@10.14.0" or "pnpm@10.14.0+sha256.abc..."
			const versionPart = packageManagerValue.slice(pm.length + 1); // Remove "<pm>@"
			const version = versionPart.split("+")[0]; // Remove any +sha... suffix

			if (version) {
				return { name: pm, version };
			}
		}
	}

	return null;
}

/**
 * Resolves the pinned package manager from an existing .tool-versions file.
 * Lines look like "pnpm 10.14.0" / "nodejs 24.13.1"; we return the first
 * supported package-manager line found.
 */
async function resolvePackageManagerFromToolVersions(
	toolVersionsPath: string,
): Promise<ParsedPackageManager | null> {
	try {
		const content = await readFile(toolVersionsPath, "utf-8");
		for (const line of content.split("\n")) {
			const [tool, version] = line.trim().split(/\s+/);
			if (
				SUPPORTED_PACKAGE_MANAGERS.includes(tool as SupportedPackageManager) &&
				version
			) {
				return {
					name: tool as SupportedPackageManager,
					version: version.split("+")[0],
				};
			}
		}
	} catch {
		// Unreadable .tool-versions; treat as no pin
	}
	return null;
}

/**
 * Resolves the package manager from the packageManager field in package.json.
 */
async function resolvePackageManagerFromPackageJson(
	packageJsonPath: string,
): Promise<ParsedPackageManager | null> {
	try {
		const content = await readFile(packageJsonPath, "utf-8");
		const packageJson = JSON.parse(content) as { packageManager?: string };
		if (packageJson.packageManager) {
			return parsePackageManager(packageJson.packageManager);
		}
	} catch {
		logger.debug("Could not read package.json for packageManager field", {
			path: packageJsonPath,
		});
	}
	return null;
}

/**
 * Checks if asdf is available on the system.
 */
async function isAsdfAvailable(): Promise<boolean> {
	try {
		await execAsync("which asdf");
		return true;
	} catch {
		return false;
	}
}

/**
 * Runs `asdf install` for the project's .tool-versions. Best-effort: a failure
 * here is logged but does not abort the build (the version may already be
 * present, or another tool line may have failed).
 */
async function runAsdfInstall(projectDir: string): Promise<void> {
	try {
		await execAsync("asdf install", { cwd: projectDir });
		logger.info("Successfully ran asdf install", { path: projectDir });
	} catch (error) {
		logger.warn("Failed to run asdf install; continuing build", {
			path: projectDir,
			error: toErrorMessage(error),
		});
	}
}

/**
 * Runs a command, ignoring (but logging) any failure. Used for best-effort
 * repair steps where the follow-up health check is the real source of truth.
 */
async function execIgnoringErrors(command: string): Promise<void> {
	try {
		await execAsync(command);
	} catch (error) {
		logger.debug("Command failed (ignored)", {
			command,
			error: toErrorMessage(error),
		});
	}
}

interface CapturedExecResult {
	ok: boolean;
	output: string;
}

/**
 * Runs a command and captures its combined output whether it succeeds or
 * fails. Used for the targeted repair install so the real asdf failure
 * (version not found, network error, rate limit, missing plugin) can be
 * surfaced instead of being swallowed and misreported as a corrupted binary.
 */
async function execCapturingOutput(
	command: string,
): Promise<CapturedExecResult> {
	try {
		const { stdout, stderr } = await execAsync(command);
		return { ok: true, output: `${stdout}\n${stderr}`.trim() };
	} catch (error) {
		const execError = error as Error & { stdout?: string; stderr?: string };
		const output =
			`${execError.stdout ?? ""}\n${execError.stderr ?? ""}`.trim();
		return { ok: false, output: output || toErrorMessage(error) };
	}
}

const VERSION_UNAVAILABLE_PATTERNS = [
	/no such version/i,
	/version .* not found/i,
	/not found in the repository/i,
	/unknown version/i,
	/doesn'?t exist/i,
	/does not exist/i,
	/404/,
];

function versionLooksUnavailable(installOutput: string): boolean {
	return VERSION_UNAVAILABLE_PATTERNS.some((pattern) =>
		pattern.test(installOutput),
	);
}

/**
 * Builds the terminal error for a package manager that stayed broken after
 * all repair attempts. Only claims the version is invalid/unpublished when
 * the asdf install output actually says so; otherwise the failure is most
 * likely transient (network, registry, rate limit) and the message says that
 * instead — the old message blamed valid, published versions.
 */
export function buildRepairFailureMessage(
	pm: ParsedPackageManager,
	lastFailure: string,
): string {
	const detail = lastFailure
		? `\n\nLast error:\n${lastFailure.slice(-600)}`
		: "";

	if (versionLooksUnavailable(lastFailure)) {
		return (
			`The pinned package manager ${pm.name}@${pm.version} could not be ` +
			`installed on the build host: asdf does not know this version, so it ` +
			`is likely invalid or unpublished. Pin a valid ${pm.name} version in ` +
			`your package.json "packageManager" field or .tool-versions.${detail}`
		);
	}

	return (
		`The pinned package manager ${pm.name}@${pm.version} failed its ` +
		`"${pm.name} --version" health check and could not be repaired after ` +
		`${String(REPAIR_ATTEMPTS)} clean reinstall attempts. This is usually a ` +
		`transient download or registry problem on the build host — retry the ` +
		`deployment. If it keeps failing, pin a different ${pm.name} version in ` +
		`your package.json "packageManager" field or .tool-versions.${detail}`
	);
}

/**
 * Resolves asdf's data directory the same way the asdf CLI does: an explicit
 * ASDF_DATA_DIR wins, then a legacy ASDF_DIR, then the default ~/.asdf.
 */
function resolveAsdfDataDir(): string {
	return (
		process.env.ASDF_DATA_DIR ||
		process.env.ASDF_DIR ||
		join(homedir(), ".asdf")
	);
}

/**
 * Removes asdf's cached download for a pinned version.
 *
 * `asdf uninstall` only deletes the *install* directory; the interrupted,
 * truncated tarball lives on under `$ASDF_DATA_DIR/downloads/<plugin>/<version>`
 * and gets re-extracted verbatim by the next `asdf install`. That's why a plain
 * uninstall+reinstall can't self-heal a corrupted binary. Deleting the download
 * cache forces asdf to fetch a fresh copy, which is the automated equivalent of
 * the manual "clear the asdf cache" step the failure message used to require.
 */
async function clearAsdfDownloadCache(pm: ParsedPackageManager): Promise<void> {
	const downloadPath = join(
		resolveAsdfDataDir(),
		"downloads",
		pm.name,
		pm.version,
	);
	try {
		await rm(downloadPath, { recursive: true, force: true });
		logger.info("Cleared asdf download cache before reinstall", {
			path: downloadPath,
		});
	} catch (error) {
		logger.warn("Failed to clear asdf download cache; continuing", {
			path: downloadPath,
			error: toErrorMessage(error),
		});
	}
}

/**
 * Verifies the pinned package manager can actually execute by running
 * `<name> --version` from the project directory (which resolves through the
 * asdf shim to the pinned version). A truncated/corrupted binary — e.g. from
 * an interrupted asdf download — fails here with a cryptic Node SyntaxError
 * instead of a clean exit, so this is where we catch it.
 */
async function packageManagerRuns(
	projectDir: string,
	name: SupportedPackageManager,
): Promise<boolean> {
	try {
		await execAsync(`${name} --version`, { cwd: projectDir });
		return true;
	} catch (error) {
		logger.warn("Package manager health check failed", {
			name,
			error: toErrorMessage(error),
		});
		return false;
	}
}

/**
 * Ensures the pinned package manager is installed AND executable.
 *
 * `asdf install` is idempotent and only checks whether the version directory
 * exists — so if a previous install was interrupted and left a truncated
 * binary, every subsequent build silently reuses the corrupted install and
 * crashes deep inside `<pm> install` with an opaque
 * "SyntaxError: Invalid or unexpected token". To prevent that, we health-check
 * the binary and, on failure, force a clean reinstall of the pinned version,
 * retrying a few times because failed downloads are usually transient. If it
 * is still broken, we throw a clear error so the deployment fails with an
 * actionable message rather than a raw V8 stack trace.
 *
 * Everything runs under the process-wide asdf lock so concurrent builds never
 * install, health-check, or uninstall shared versions at the same time.
 */
async function ensurePackageManagerHealthy(
	projectDir: string,
	pm: ParsedPackageManager | null,
): Promise<void> {
	await withAsdfLock(async () => {
		await runAsdfInstall(projectDir);

		// Without a concrete pinned version we can't target a reinstall; the
		// best-effort asdf install above is all we can safely do.
		if (!pm) {
			return;
		}

		if (await packageManagerRuns(projectDir, pm.name)) {
			return;
		}

		let lastFailure = "";

		for (let attempt = 1; attempt <= REPAIR_ATTEMPTS; attempt++) {
			logger.warn(
				"Pinned package manager failed its health check; attempting clean reinstall",
				{
					name: pm.name,
					version: pm.version,
					attempt,
					maxAttempts: REPAIR_ATTEMPTS,
				},
			);

			// asdf install skips versions whose directory already exists, so a
			// poisoned install persists until explicitly uninstalled. Clearing the
			// download cache as well guarantees the reinstall re-downloads instead
			// of re-extracting the same truncated tarball.
			await execIgnoringErrors(`asdf uninstall ${pm.name} ${pm.version}`);
			await clearAsdfDownloadCache(pm);

			// Targeted install with captured output: unlike the blanket
			// `asdf install`, this tells us exactly why the pinned version failed
			// (version not found vs. network error) instead of swallowing it.
			const install = await execCapturingOutput(
				`asdf install ${pm.name} ${pm.version}`,
			);

			if (!install.ok) {
				lastFailure = install.output;
				logger.warn("asdf install failed during repair attempt", {
					name: pm.name,
					version: pm.version,
					attempt,
					output: install.output,
				});

				// A version asdf doesn't know won't appear on retry — fail fast
				// with the pin-a-different-version message.
				if (versionLooksUnavailable(install.output)) {
					break;
				}
			} else {
				await execIgnoringErrors(`asdf reshim ${pm.name} ${pm.version}`);

				if (await packageManagerRuns(projectDir, pm.name)) {
					logger.info("Package manager binary healthy after reinstall", {
						name: pm.name,
						version: pm.version,
						attempt,
					});
					return;
				}

				lastFailure = `"${pm.name} --version" still fails after a successful reinstall of ${pm.name}@${pm.version}`;
			}

			if (attempt < REPAIR_ATTEMPTS) {
				await sleep(attempt * REPAIR_RETRY_DELAY_MS);
			}
		}

		throw new Error(buildRepairFailureMessage(pm, lastFailure));
	});
}

/**
 * Ensures a .tool-versions file exists in the project directory with a package manager version.
 * If .tool-versions already exists, it is not modified.
 * If packageManager is defined in package.json, that package manager and version is used.
 * Otherwise, pnpm with the default version is used.
 *
 * After resolving the version, the pinned package manager is installed via asdf
 * and health-checked so a corrupted/truncated binary is repaired (or reported
 * clearly) before the install step runs.
 *
 * @param projectDir - The directory to check/create .tool-versions in
 * @returns Whether a new .tool-versions file was created
 */
export async function setDefaultToolVersion(
	projectDir: string,
): Promise<boolean> {
	const toolVersionsPath = join(projectDir, ".tool-versions");
	const packageJsonPath = join(projectDir, "package.json");

	// Check if .tool-versions already exists
	let toolVersionsExists = false;
	try {
		await access(toolVersionsPath);
		toolVersionsExists = true;
		logger.debug(".tool-versions already exists", { path: toolVersionsPath });
	} catch {
		// File doesn't exist, continue to create it
	}

	// Resolve the pinned package manager: honor an existing .tool-versions, then
	// the packageManager field, then fall back to the default pnpm version.
	let packageManager: ParsedPackageManager | null;
	if (toolVersionsExists) {
		packageManager =
			await resolvePackageManagerFromToolVersions(toolVersionsPath);
	} else {
		const fromPackageJson =
			await resolvePackageManagerFromPackageJson(packageJsonPath);
		packageManager = fromPackageJson ?? {
			name: "pnpm",
			version: DEFAULT_VERSIONS.pnpm,
		};

		if (fromPackageJson) {
			logger.info("Using package manager from packageManager field", {
				name: packageManager.name,
				version: packageManager.version,
			});
		}

		await writeFile(
			toolVersionsPath,
			`${packageManager.name} ${packageManager.version}\n`,
			"utf-8",
		);
		logger.info("Created .tool-versions with package manager version", {
			path: toolVersionsPath,
			name: packageManager.name,
			version: packageManager.version,
		});
	}

	if (await isAsdfAvailable()) {
		await ensurePackageManagerHealthy(projectDir, packageManager);
	} else {
		logger.debug("asdf not available, skipping asdf install", {
			path: projectDir,
		});
	}

	return !toolVersionsExists;
}
