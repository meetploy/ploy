/**
 * Init Command - Scaffold a new Ploy project from a bundled template
 *
 * Templates ship inside the CLI package (dist/templates, copied from the
 * repository's templates/ directory at build time), so `ploy init` works
 * offline and always matches the installed CLI version.
 */

import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Command, InvalidArgumentError } from "commander";

/** A user-facing problem with the init arguments, reported without a stack trace. */
export class InitError extends Error {}

export const DEFAULT_TEMPLATE = "worker";

/** Files and directories never copied out of a template. */
export const SKIPPED_TEMPLATE_ENTRIES = new Set([
	"node_modules",
	".next",
	".turbo",
	".wrangler",
	".ploy",
	".pnpm-store",
	"dist",
	"pnpm-lock.yaml",
]);

/** Entries an otherwise empty target directory may already contain. */
const IGNORABLE_TARGET_ENTRIES = new Set([".git", ".DS_Store"]);

/**
 * npm drops `.gitignore` files from published packages, so the build stores
 * them as `gitignore` and init restores the dot.
 */
export const PACKED_GITIGNORE = "gitignore";

export interface ProjectTemplate {
	name: string;
	title: string;
}

export interface ScaffoldOptions {
	templatesDir: string;
	template: string;
	targetDir: string;
	projectName?: string;
	force?: boolean;
}

export interface ScaffoldResult {
	targetDir: string;
	projectName: string;
	files: string[];
	/** Script names from the generated package.json. */
	scripts: string[];
}

interface InitCommandOptions {
	template: string;
	force?: boolean;
	list?: boolean;
}

/**
 * Locates the bundled templates: next to the bundled CLI in a published
 * package (dist/templates), or the repository's templates/ directory when
 * running from source.
 */
export function resolveTemplatesDir(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		join(here, "templates"),
		join(here, "..", "templates"),
		join(here, "..", "..", "..", "..", "templates"),
	];
	const found = candidates.find((dir) =>
		existsSync(join(dir, DEFAULT_TEMPLATE, "ploy.yaml")),
	);
	if (!found) {
		throw new Error(
			`Project templates not found; looked in ${candidates.join(", ")}`,
		);
	}
	return found;
}

function readTemplateTitle(templateDir: string, name: string): string {
	const readmePath = join(templateDir, "README.md");
	if (!existsSync(readmePath)) {
		return name;
	}
	const heading = /^#\s+(.+)$/m.exec(readFileSync(readmePath, "utf-8"));
	return heading?.[1]?.trim() ?? name;
}

/** Every directory in the templates root that contains a ploy.yaml. */
export function listTemplates(templatesDir: string): ProjectTemplate[] {
	return readdirSync(templatesDir)
		.filter((entry) => existsSync(join(templatesDir, entry, "ploy.yaml")))
		.sort()
		.map((name) => ({
			name,
			title: readTemplateTitle(join(templatesDir, name), name),
		}));
}

/**
 * Turns a directory name into a valid npm package name: lowercase, URL-safe
 * characters only, no leading dot or underscore.
 */
export function toPackageName(name: string): string {
	const sanitized = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._~-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[._-]+/, "")
		.replace(/[-.]+$/, "");
	return sanitized || "ploy-app";
}

function isDirectoryNonEmpty(dir: string): boolean {
	if (!existsSync(dir)) {
		return false;
	}
	if (!statSync(dir).isDirectory()) {
		throw new InitError(`${dir} exists and is not a directory`);
	}
	return readdirSync(dir).some((entry) => !IGNORABLE_TARGET_ENTRIES.has(entry));
}

function collectTemplateFiles(dir: string, root: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir).sort()) {
		if (SKIPPED_TEMPLATE_ENTRIES.has(entry)) {
			continue;
		}
		const fullPath = join(dir, entry);
		if (statSync(fullPath).isDirectory()) {
			files.push(...collectTemplateFiles(fullPath, root));
		} else {
			files.push(relative(root, fullPath));
		}
	}
	return files;
}

function targetPathFor(templatePath: string): string {
	return basename(templatePath) === PACKED_GITIGNORE
		? join(dirname(templatePath), ".gitignore")
		: templatePath;
}

function rewritePackageJson(
	content: string,
	projectName: string,
): { content: string; scripts: string[] } {
	const pkg = JSON.parse(content) as Record<string, unknown>;
	pkg.name = projectName;
	const scripts =
		pkg.scripts && typeof pkg.scripts === "object"
			? Object.keys(pkg.scripts)
			: [];
	return { content: JSON.stringify(pkg, null, "\t") + "\n", scripts };
}

/** Copies a template into targetDir and names the package after it. */
export function scaffoldProject(options: ScaffoldOptions): ScaffoldResult {
	const available = listTemplates(options.templatesDir);
	if (!available.some((t) => t.name === options.template)) {
		throw new InitError(
			`Unknown template "${options.template}". Available templates: ${available
				.map((t) => t.name)
				.join(", ")}`,
		);
	}

	const targetDir = resolve(options.targetDir);
	if (!options.force && isDirectoryNonEmpty(targetDir)) {
		throw new InitError(
			`${targetDir} is not empty. Choose an empty directory or pass --force to write into it anyway.`,
		);
	}

	const projectName = toPackageName(options.projectName ?? basename(targetDir));
	const templateDir = join(options.templatesDir, options.template);
	const written: string[] = [];
	let scripts: string[] = [];

	for (const templatePath of collectTemplateFiles(templateDir, templateDir)) {
		const outputPath = targetPathFor(templatePath);
		const destination = join(targetDir, outputPath);
		let content = readFileSync(join(templateDir, templatePath), "utf-8");
		if (outputPath === "package.json") {
			const rewritten = rewritePackageJson(content, projectName);
			content = rewritten.content;
			scripts = rewritten.scripts;
		}
		mkdirSync(dirname(destination), { recursive: true });
		writeFileSync(destination, content);
		written.push(outputPath);
	}

	return { targetDir, projectName, files: written.sort(), scripts };
}

export function nextSteps(result: ScaffoldResult, cwd: string): string[] {
	const steps: string[] = [];
	const relativeDir = relative(cwd, result.targetDir);
	if (relativeDir) {
		steps.push(
			`cd ${relativeDir.includes(" ") ? `"${relativeDir}"` : relativeDir}`,
		);
	}
	steps.push("pnpm install");
	if (result.scripts.includes("types")) {
		steps.push("pnpm types");
	}
	if (result.scripts.includes("dev")) {
		steps.push("pnpm dev");
	}
	return steps;
}

export function initCommand(
	directory: string,
	options: InitCommandOptions,
): void {
	const templatesDir = resolveTemplatesDir();

	if (options.list) {
		for (const template of listTemplates(templatesDir)) {
			console.log(`${template.name.padEnd(14)} ${template.title}`);
		}
		return;
	}

	const result = scaffoldProject({
		templatesDir,
		template: options.template,
		targetDir: directory,
		force: options.force,
	});

	console.log(
		`Created ${result.projectName} from the ${options.template} template in ${result.targetDir}`,
	);
	console.log("");
	console.log("Next steps:");
	for (const step of nextSteps(result, process.cwd())) {
		console.log(`  ${step}`);
	}
}

function parseTemplateName(value: string): string {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) {
		throw new InvalidArgumentError(
			"Template names contain only lowercase letters, digits, and dashes.",
		);
	}
	return value;
}

export function createInitCommand(): Command {
	return new Command("init")
		.description("Create a new Ploy project from a template")
		.argument("[directory]", "Directory to create the project in", ".")
		.option(
			"-t, --template <name>",
			"Template to use (see --list)",
			parseTemplateName,
			DEFAULT_TEMPLATE,
		)
		.option("-f, --force", "Write into a directory that is not empty")
		.option("-l, --list", "List the available templates")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy init my-app                      Create a worker project in ./my-app",
				"  ploy init my-app -t nextjs            Create a Next.js project",
				"  ploy init my-app -t nextjs-auth       Create a Next.js project with Ploy Auth",
				"  ploy init --list                      List the available templates",
			].join("\n"),
		)
		.action(
			(directory: string, options: InitCommandOptions, command: Command) => {
				try {
					initCommand(directory, options);
				} catch (error) {
					if (error instanceof InitError) {
						command.error(`error: ${error.message}`);
					}
					throw error;
				}
			},
		);
}
