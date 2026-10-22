import { access, readFile, writeFile } from "fs/promises";
import { join } from "path";

import {
	AI_SDK_GENERATED_MARKER,
	AI_SDK_INSTRUMENTATION_CODE,
	AI_SDK_INSTRUMENTATION_FILENAME,
	AI_SDK_PROVIDER_CODE,
	AI_SDK_PROVIDER_FILENAME,
	AI_SDK_PROVIDER_IMPORT,
} from "@meetploy/shared";

/**
 * Wires Ploy's AI gateway into a Next.js app as the AI SDK default provider.
 *
 * The AI SDK resolves bare model ids (`model: "anthropic/claude-sonnet-5"`)
 * through `globalThis.AI_SDK_DEFAULT_PROVIDER`, defaulting to the Vercel AI
 * Gateway. Registering Ploy's gateway there is what lets an app written against
 * the Vercel AI Gateway deploy to Ploy unchanged.
 *
 * The registration has to run inside the app's own bundle (it uses the app's
 * copy of `ai`), so it is written into the project as two small generated
 * files and pulled in through the Next.js `instrumentation` hook.
 */

/**
 * Instrumentation files Next.js recognises, in the order it resolves them.
 * `.cjs` is deliberately absent: prefixing it with an ESM import would break it.
 */
const INSTRUMENTATION_EXTENSIONS = ["ts", "tsx", "js", "jsx", "mts", "mjs"];

/** Minimum `ai` major that exposes `AI_SDK_DEFAULT_PROVIDER` and re-exports `createGateway`. */
const MIN_AI_MAJOR = 5;

export type AiSdkProviderOutcome =
	/** Both files were generated. */
	| "created"
	/** The provider import was prefixed onto an existing instrumentation file. */
	| "merged"
	/** Already wired up by a previous run. */
	| "unchanged"
	/** The project does not depend on `ai`. */
	| "no-ai-package"
	/** The installed `ai` predates the default-provider hook. */
	| "unsupported-ai-version";

export interface AiSdkProviderResult {
	outcome: AiSdkProviderOutcome;
	/** Version of `ai` found in the project, when one was resolved. */
	aiVersion?: string;
	/** Directory the generated files were written to, relative to `workingDir`. */
	directory?: string;
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

interface AiPackageJson {
	version?: string;
	dependencies?: Record<string, string>;
}

/**
 * Resolves the `ai` package from the app directory first, then from the
 * dependency install root, so monorepos that hoist to the workspace root and
 * apps with their own `node_modules` are both covered.
 */
async function readAiPackage(
	searchDirs: string[],
): Promise<AiPackageJson | null> {
	for (const dir of searchDirs) {
		const packageJsonPath = join(dir, "node_modules", "ai", "package.json");
		if (!(await exists(packageJsonPath))) {
			continue;
		}

		const contents = await readFile(packageJsonPath, "utf-8");
		return JSON.parse(contents) as AiPackageJson;
	}

	return null;
}

/**
 * The default-provider hook landed in `ai` v5, and the gateway provider it needs
 * is re-exported from `ai` only while `@ai-sdk/gateway` is one of its own
 * dependencies. Both have to hold for the generated module to compile.
 */
function supportsDefaultProvider(pkg: AiPackageJson): boolean {
	const major = Number.parseInt(pkg.version?.split(".")[0] ?? "", 10);
	if (Number.isNaN(major) || major < MIN_AI_MAJOR) {
		return false;
	}

	return Boolean(pkg.dependencies?.["@ai-sdk/gateway"]);
}

/**
 * Next.js looks for the instrumentation hook next to `app`/`pages`: in `src`
 * when the project keeps its routes there, otherwise in the project root.
 */
async function resolveInstrumentationDir(workingDir: string): Promise<string> {
	const usesSrcDir =
		(await exists(join(workingDir, "src", "app"))) ||
		(await exists(join(workingDir, "src", "pages")));

	return usesSrcDir ? join(workingDir, "src") : workingDir;
}

async function findInstrumentationFile(
	directory: string,
): Promise<string | null> {
	for (const extension of INSTRUMENTATION_EXTENSIONS) {
		const path = join(directory, `instrumentation.${extension}`);
		if (await exists(path)) {
			return path;
		}
	}

	return null;
}

export interface EnsureAiSdkProviderOptions {
	/** Directory of the Next.js app — where `next.config.*` lives. */
	workingDir: string;
	/** Directory dependencies were installed into (the monorepo root, if any). */
	projectDir?: string;
}

/**
 * Writes the generated provider module into the project and makes sure the
 * Next.js instrumentation hook imports it.
 *
 * Safe to call repeatedly: the provider module is rewritten each time, and an
 * existing instrumentation file is only ever prefixed once.
 */
export async function ensureAiSdkProvider(
	options: EnsureAiSdkProviderOptions,
): Promise<AiSdkProviderResult> {
	const { workingDir, projectDir } = options;

	const searchDirs =
		projectDir && projectDir !== workingDir
			? [workingDir, projectDir]
			: [workingDir];

	const aiPackage = await readAiPackage(searchDirs);
	if (!aiPackage) {
		return { outcome: "no-ai-package" };
	}

	if (!supportsDefaultProvider(aiPackage)) {
		return { outcome: "unsupported-ai-version", aiVersion: aiPackage.version };
	}

	const directory = await resolveInstrumentationDir(workingDir);
	await writeFile(
		join(directory, AI_SDK_PROVIDER_FILENAME),
		AI_SDK_PROVIDER_CODE,
		"utf-8",
	);

	const relativeDirectory = directory === workingDir ? "." : "src";
	const result = {
		aiVersion: aiPackage.version,
		directory: relativeDirectory,
	};

	const existing = await findInstrumentationFile(directory);
	if (!existing) {
		await writeFile(
			join(directory, AI_SDK_INSTRUMENTATION_FILENAME),
			AI_SDK_INSTRUMENTATION_CODE,
			"utf-8",
		);
		return { ...result, outcome: "created" };
	}

	const contents = await readFile(existing, "utf-8");
	if (contents.includes(AI_SDK_PROVIDER_IMPORT)) {
		return { ...result, outcome: "unchanged" };
	}

	// Prefix rather than replace so the app keeps its own `register` hook. The
	// import is a side effect only, so hoisting it above everything else is safe.
	await writeFile(
		existing,
		`// ${AI_SDK_GENERATED_MARKER}: registers Ploy's AI gateway as the AI SDK default provider.\n${AI_SDK_PROVIDER_IMPORT}\n${contents}`,
		"utf-8",
	);

	return { ...result, outcome: "merged" };
}

/** Human-readable summary of a run, for build logs and `ploy dev` output. */
export function describeAiSdkProviderResult(
	result: AiSdkProviderResult,
): string {
	switch (result.outcome) {
		case "created":
		case "merged":
		case "unchanged":
			return `Ploy AI gateway registered as the AI SDK default provider (ai@${result.aiVersion ?? "unknown"})`;
		case "no-ai-package":
			return "Skipped AI SDK default provider: the project does not depend on `ai`";
		case "unsupported-ai-version":
			return `Skipped AI SDK default provider: ai@${result.aiVersion ?? "unknown"} predates AI_SDK_DEFAULT_PROVIDER (needs v${String(MIN_AI_MAJOR)} or later)`;
	}
}
