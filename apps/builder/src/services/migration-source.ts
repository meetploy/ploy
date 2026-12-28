import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

import { execStream } from "@/utils/exec-stream.js";

import { getMigrationsDir } from "@meetploy/tools/build";

import { gitBasicCredentials, type GitAuth } from "./git-operations.js";
import { resolveBuildPloyConfig } from "./ploy-config.js";

import type { BuildPloyConfigResolution, PloyConfig } from "./ploy-config.js";

/**
 * Settings a project uses to locate its ploy.yaml and app directory. Mirrors
 * the inputs `buildCheckout` resolves the migrations directory from.
 */
export interface MigrationLocationOptions {
	basePath?: string;
	baseDirectory?: string;
	ployConfigPath?: string;
}

export interface ResolvedMigrationLocation {
	ployConfig: PloyConfig | null;
	/** Absolute app directory the project builds from. */
	workingDir: string;
	/** Absolute migrations directory (may not exist). */
	migrationsDir: string;
}

/**
 * The app directory and migrations directory for a resolved ploy.yaml, exactly
 * as a build uses them. The `migrations` path may not leave the repository.
 */
export function migrationsLocation(
	projectDir: string,
	resolution: Pick<
		BuildPloyConfigResolution,
		"ployConfig" | "ployConfigDir" | "workingDir"
	>,
): ResolvedMigrationLocation {
	const { ployConfig, ployConfigDir } = resolution;
	const workingDir = ployConfig?.base
		? join(projectDir, ployConfig.base)
		: resolution.workingDir;
	const migrationsDir = ployConfig
		? getMigrationsDir(workingDir, ployConfig, ployConfigDir)
		: join(workingDir, "migrations");
	const relMigrationsDir = relative(projectDir, migrationsDir);
	if (relMigrationsDir.startsWith("..") || isAbsolute(relMigrationsDir)) {
		throw new Error(
			`'migrations' in ploy.yaml resolves outside the repository: ${ployConfig?.migrations ?? ""}`,
		);
	}
	return { ployConfig, workingDir, migrationsDir };
}

/** Reads a checkout's ploy.yaml and resolves its migrations directory. */
export async function resolveCheckoutMigrations(
	projectDir: string,
	options: MigrationLocationOptions,
): Promise<ResolvedMigrationLocation & { logMessage: string }> {
	const resolution = await resolveBuildPloyConfig(
		projectDir,
		join(projectDir, options.baseDirectory ?? options.basePath ?? ""),
		options.ployConfigPath,
	);
	return {
		...migrationsLocation(projectDir, resolution),
		logMessage: resolution.logMessage,
	};
}

export interface RepositoryCheckoutOptions {
	cloneUrl: string;
	/** Token with read access to the repository; never written to disk. */
	token: GitAuth | null;
	/** Authoritative branch in branch mode; display label in repository mode. */
	branch: string;
	/** Migrations require branch ancestry; builds require repository provenance. */
	verification?: "branch" | "repository";
	commitSha: string;
	/** Parent directory for the temporary checkout. */
	baseDir?: string;
}

export interface RepositoryCheckout {
	dir: string;
	dispose: () => Promise<void>;
}

// Only configuration and migration files are materialized. Nothing from the
// repository is executed: no hooks, filters, submodules, or symlinks.
const SPARSE_PATTERNS = ["*.yaml", "*.yml", "*.sql"];

const HARDENED_GIT_CONFIG = [
	"core.symlinks=false",
	"core.hooksPath=/dev/null",
	"core.fsmonitor=false",
	"submodule.recurse=false",
	"filter.lfs.smudge=",
	"filter.lfs.process=",
	"filter.lfs.required=false",
	"advice.detachedHead=false",
];

function gitEnv(
	cloneUrl: string,
	token: GitAuth | null,
): Record<string, string> {
	const env: Record<string, string> = {
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_LFS_SKIP_SMUDGE: "1",
	};
	if (token && /^https?:/.test(cloneUrl)) {
		const basic = gitBasicCredentials(token);
		env.GIT_CONFIG_COUNT = "1";
		env.GIT_CONFIG_KEY_0 = `http.${new URL(cloneUrl).origin}/.extraheader`;
		env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: Basic ${basic}`;
	}
	return env;
}

async function git(
	dir: string,
	args: string[],
	env: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const result = await execStream(
		[
			"git",
			...HARDENED_GIT_CONFIG.flatMap((config) => ["-c", config]),
			...args,
		],
		{ cwd: dir, env },
	);
	return {
		exitCode: result.exitCode,
		stdout: String(result.stdout),
		stderr: String(result.stderr),
	};
}

async function gitOrThrow(
	dir: string,
	args: string[],
	env: Record<string, string>,
	action: string,
): Promise<string> {
	const result = await git(dir, args, env);
	if (result.exitCode !== 0) {
		throw new Error(`Failed to ${action}: ${result.stderr.trim()}`);
	}
	return result.stdout;
}

/**
 * Checks out a commit after proving branch ancestry (migrations) or reachability
 * from repository-owned branches/tags (builds). Display labels are not refs.
 */
export async function checkoutVerifiedCommit(
	options: RepositoryCheckoutOptions,
): Promise<RepositoryCheckout> {
	if (!/^[0-9a-f]{40}$/i.test(options.commitSha)) {
		throw new Error(`Invalid commit SHA: ${options.commitSha}`);
	}
	const repositoryVerification = options.verification === "repository";
	if (
		!repositoryVerification &&
		(!options.branch || options.branch.startsWith("-"))
	) {
		throw new Error(`Invalid production branch: ${options.branch}`);
	}
	const dir = await mkdtemp(
		join(options.baseDir ?? tmpdir(), "ploy-migrations-"),
	);
	const dispose = () => rm(dir, { recursive: true, force: true });
	const env = gitEnv(options.cloneUrl, options.token);
	const branchRef = "refs/ploy/production";
	try {
		await gitOrThrow(dir, ["init", "-q"], env, "initialize repository");
		await gitOrThrow(
			dir,
			["remote", "add", "origin", options.cloneUrl],
			env,
			"configure remote",
		);
		if (!repositoryVerification) {
			const validBranch = await git(
				dir,
				["check-ref-format", `refs/heads/${options.branch}`],
				env,
			);
			if (validBranch.exitCode !== 0) {
				throw new Error(`Invalid production branch: ${options.branch}`);
			}
		}
		// GitHub may serve fork objects by SHA or PR ref; neither proves provenance.
		// Keep trees for direct tree tags without requesting unsupported tree depths.
		const repositoryRefs = "refs/ploy/source/";
		await gitOrThrow(
			dir,
			[
				"fetch",
				"--quiet",
				"--no-tags",
				repositoryVerification ? "--filter=blob:none" : "--filter=tree:0",
				"origin",
				...(repositoryVerification
					? [
							`+refs/heads/*:${repositoryRefs}heads/*`,
							`+refs/tags/*:${repositoryRefs}tags/*`,
						]
					: [`+refs/heads/${options.branch}:${branchRef}`]),
			],
			env,
			repositoryVerification
				? "fetch repository branches and tags"
				: `fetch branch ${options.branch}`,
		);
		const commitType = await git(
			dir,
			["cat-file", "-t", options.commitSha],
			env,
		);
		if (commitType.exitCode !== 0 || commitType.stdout.trim() !== "commit") {
			throw new Error(`Invalid repository commit: ${options.commitSha}`);
		}
		if (repositoryVerification) {
			const containingRefs = await git(
				dir,
				[
					"for-each-ref",
					"--format=%(refname)",
					`--contains=${options.commitSha}`,
					repositoryRefs,
				],
				env,
			);
			if (containingRefs.exitCode !== 0 || !containingRefs.stdout.trim()) {
				throw new Error(
					`Commit ${options.commitSha.slice(0, 7)} is not reachable from repository branches or tags; refusing to build it.`,
				);
			}
		} else {
			const ancestry = await git(
				dir,
				["merge-base", "--is-ancestor", options.commitSha, branchRef],
				env,
			);
			if (ancestry.exitCode !== 0) {
				throw new Error(
					`Commit ${options.commitSha.slice(0, 7)} is not on the production branch ${options.branch}; refusing to apply its migrations.`,
				);
			}
		}
		// Fetch trees only after verification; sparse blobs are loaded on demand.
		await git(
			dir,
			[
				"fetch",
				"--quiet",
				"--no-tags",
				"--depth=1",
				"--filter=blob:none",
				"origin",
				options.commitSha,
			],
			env,
		);
		await gitOrThrow(
			dir,
			["sparse-checkout", "set", "--no-cone", ...SPARSE_PATTERNS],
			env,
			"configure sparse checkout",
		);
		await gitOrThrow(
			dir,
			["checkout", "--quiet", "--detach", options.commitSha],
			env,
			`check out ${options.commitSha.slice(0, 7)}`,
		);
		return { dir, dispose };
	} catch (error) {
		await dispose();
		throw error;
	}
}

/**
 * Rejects tracked entries under `migrationsDir` that are not regular files:
 * symlinks (checked out as plain text with `core.symlinks=false`) and
 * submodules must never be read as migrations.
 */
export async function assertRegularMigrationFiles(
	checkoutDir: string,
	commitSha: string,
	migrationsDir: string,
): Promise<void> {
	const rel = relative(checkoutDir, migrationsDir).split(sep).join("/");
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error("Migrations directory must be inside the repository");
	}
	const listing = await gitOrThrow(
		checkoutDir,
		["ls-tree", "-r", "-z", "--full-tree", commitSha, "--", rel],
		{ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
		"list migrations",
	);
	for (const entry of listing.split("\0").filter(Boolean)) {
		const [meta, path] = entry.split("\t");
		const mode = meta?.split(" ")[0];
		if (mode !== "100644" && mode !== "100755") {
			throw new Error(
				`Unsupported entry in migrations directory: ${path ?? entry} (mode ${mode ?? "unknown"}). Migrations must be regular files.`,
			);
		}
	}

	// Defense in depth: nothing under the directory may resolve elsewhere.
	const root = await realpath(checkoutDir);
	async function visit(dir: string) {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			const stats = await lstat(path);
			if (stats.isSymbolicLink()) {
				throw new Error(
					`Symlink in migrations directory: ${relative(root, path)}`,
				);
			}
			if (stats.isDirectory()) {
				await visit(path);
			}
		}
	}
	try {
		const actual = await realpath(migrationsDir);
		if (relative(root, actual).startsWith("..")) {
			throw new Error("Migrations directory resolves outside the repository");
		}
		await visit(actual);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}
}
