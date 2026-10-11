import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { buildCheckout } from "@/services/build.js";
import { cloneOrUpdateRepository } from "@/services/git-operations.js";
import { setBuildLogSink } from "@/utils/add-log-entry.js";

import { packArtifact } from "./artifact.js";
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
	const projectDir = resolve("project");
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
	job.gitToken = "";
	const result = await buildCheckout({ ...job, projectDir });
	if (!result.success) {
		throw new Error(result.error ?? "Build failed");
	}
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
	await packArtifact(
		resolve("result.pack"),
		roots,
		projectDir,
		job.artifactLimits,
	);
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
