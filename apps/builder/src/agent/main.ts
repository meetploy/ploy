import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { buildCheckout, type BuildResult } from "@/services/build.js";
import { cloneOrUpdateRepository } from "@/services/git-operations.js";
import { logSkippedFiles } from "@/services/static-output.js";
import { setBuildLogSink, addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { BuildLogLevel } from "@meetploy/shared/build-enums";

import { packArtifact } from "./artifact.js";
import { boxIgnoreFile, boxIgnoreRules } from "./boxignore.js";
import {
	isLazyMount,
	isSwapRace,
	readMounts,
	waitForHydration,
} from "./hydration.js";
import { buildJobSchema, resultSchema } from "./protocol.js";

async function main(): Promise<void> {
	process.env.NODE_ENV = "production";
	setBuildLogSink((_id, level, message, command) => {
		process.stdout.write(
			JSON.stringify({
				type: "log",
				level,
				message: message.slice(0, 16384),
				command: command?.slice(0, 4096),
			}) + "\n",
		);
	});
	const path = process.argv[2];
	const raw = await readFile(path, "utf8");
	await rm(path);
	const job = buildJobSchema.parse(JSON.parse(raw));
	process.env.BUILD_COMPACT_WORKER = String(job.compactWorkers ?? true);
	// Captured before Boat may swap the lazy home mount: afterwards this
	// process's own working directory is the retired mount, not the real disk.
	const home = process.cwd();
	const projectDir = resolve(home, "project");
	const log = (level: "info" | "warning", message: string) =>
		addLogEntry(
			job.deploymentId,
			level === "warning" ? BuildLogLevel.WARNING : BuildLogLevel.INFO,
			message,
		);
	const loading = isLazyMount(home, await readMounts());
	const fetchRepository = async () => {
		await mkdir(projectDir, { recursive: true });
		await cloneOrUpdateRepository(
			job.cloneUrl,
			job.gitUsername
				? { username: job.gitUsername, token: job.gitToken }
				: job.gitToken,
			projectDir,
			job.branch,
			job.commitSha,
			job.deploymentId,
			true,
		);
	};
	try {
		// Fetch while the build environment files are still loading.
		await fetchRepository();
	} catch (error) {
		if (!loading) {
			throw error;
		}
		// A rename racing Boat's disk swap fails; retry on the loaded disk.
		log(
			"warning",
			`Fetching the repository failed while build environment files were loading; retrying once they have loaded (${error instanceof Error ? error.message : String(error)})`,
		);
		await waitForHydration(home, log);
		process.chdir(home);
		await fetchRepository();
	}
	job.gitToken = "";
	// Install and build right away, while the files are still loading: Boat
	// handles writes, renames and deletes during loading like a local disk.
	const build = () => buildCheckout({ ...job, projectDir });
	// A rename that races the disk swap can still fail with EXDEV (and heavy
	// writes into the lazy layer have failed with EIO): retry once on the
	// loaded disk.
	const retryAfterLoading = async (failure: string) => {
		log(
			"warning",
			`The build hit a file error while build environment files were loading; retrying once they have loaded (${failure})`,
		);
		await waitForHydration(home, log);
		// Re-enter home on the real disk (child processes inherit the working
		// directory), and redo the checkout in case a write raced the swap.
		process.chdir(home);
		const reset = await execStream(["git", "reset", "--hard", job.commitSha], {
			cwd: projectDir,
		});
		if (reset.exitCode !== 0) {
			throw new Error(`Failed to reset repository: ${String(reset.stderr)}`);
		}
		return await build();
	};
	let result: BuildResult;
	try {
		result = await build();
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);
		if (!loading || !isSwapRace(failure)) {
			throw error;
		}
		result = await retryAfterLoading(failure);
	}
	if (!result.success && loading && isSwapRace(result.error ?? "")) {
		result = await retryAfterLoading(result.error ?? "");
	}
	if (!result.success) {
		throw new Error(result.error ?? "Build failed");
	}
	await writeFile(
		join(home, ".boxignore"),
		boxIgnoreFile(boxIgnoreRules(home, projectDir, result)),
	);
	const roots: Record<string, string> = { output: result.outputDir };
	const assets = result.assetsDir;
	if (
		assets &&
		(await stat(assets).then(
			(s) => s.isDirectory(),
			() => false,
		))
	) {
		roots.assets = assets;
	}
	if (
		result.migrationsDir &&
		(await stat(result.migrationsDir).then(
			(s) => s.isDirectory(),
			() => false,
		))
	) {
		roots.migrations = result.migrationsDir;
	}
	const manifest = resultSchema.parse({
		version: 1,
		outputDir: "output",
		assetsDir: roots.assets ? "assets" : undefined,
		migrationsDir: roots.migrations ? "migrations" : undefined,
		hasHandlers: result.hasHandlers,
		ployConfig: result.ployConfig ?? null,
		ployConfigChain: result.ployConfigChain,
		assetConfig: result.assetConfig,
	});
	const manifestPath = join(projectDir, ".ploy-build-result.json");
	await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
	roots["result.json"] = manifestPath;
	const skipped = await packArtifact(
		resolve("result.pack"),
		roots,
		projectDir,
		job.artifactLimits,
		(result.ployConfig?.kind ?? job.projectKind) === "static",
	);
	logSkippedFiles(job.deploymentId, skipped);
}
main().catch((error: unknown) => {
	process.stderr.write(
		JSON.stringify({
			type: "log",
			level: "error",
			message: (error instanceof Error ? error.message : "Build failed").slice(
				0,
				16384,
			),
		}) + "\n",
	);
	process.exitCode = 1;
});
