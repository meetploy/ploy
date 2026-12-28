import { z } from "zod";

export const buildJobSchema = z.object({
	version: z.literal(1),
	artifactLimits: z
		.object({
			maxBytes: z.number().int().positive(),
			maxFiles: z.number().int().positive(),
		})
		.optional(),
	deploymentId: z.string().min(1),
	projectId: z.string().min(1),
	cloneUrl: z.string().url(),
	branch: z.string().min(1),
	commitSha: z.string().regex(/^[a-f0-9]{40}$/i),
	gitToken: z.string().min(1),
	gitUsername: z.string().min(1).optional(),
	environmentVariables: z.record(z.string(), z.string()),
	projectKind: z.enum(["static", "dynamic"]),
	customBuildCommand: z.string().optional(),
	customOutDir: z.string().optional(),
	basePath: z.string().optional(),
	isMonorepo: z.boolean().optional(),
	baseDirectory: z.string().optional(),
	installBase: z.string().optional(),
	buildCommandInInstallBase: z.boolean().optional(),
	ployConfigPath: z.string().optional(),
	compactWorkers: z.boolean().optional(),
});
export type BuildJob = z.infer<typeof buildJobSchema>;
export const resultSchema = z.object({
	version: z.literal(1),
	outputDir: z.literal("output"),
	assetsDir: z.literal("assets").optional(),
	migrationsDir: z.literal("migrations").optional(),
	hasHandlers: z.boolean().optional(),
	ployConfig: z.record(z.string(), z.unknown()).nullable(),
	ployConfigChain: z.array(z.string()).max(100).optional(),
	assetConfig: z
		.object({
			binding: z.string().optional(),
			notFoundHandling: z
				.enum(["none", "404-page", "single-page-application"])
				.optional(),
			runWorkerFirst: z.union([z.boolean(), z.array(z.string())]).optional(),
		})
		.optional(),
});
export const logSchema = z.object({
	type: z.literal("log"),
	level: z.enum(["info", "warning", "error"]),
	message: z.string().max(16384),
	command: z.string().max(4096).optional(),
});
