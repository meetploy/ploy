import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { logger } from "@meetploy/logger";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

export const TEMPLATE_TYPES = ["nextjs", "nextjs-auth", "worker"] as const;

export type TemplateType = (typeof TEMPLATE_TYPES)[number];

interface TemplateFile {
	path: string;
	content: string;
}

const IGNORED_PATTERNS = [
	"node_modules",
	".turbo",
	".next",
	".wrangler",
	"dist",
	".pnpm-store",
];

function shouldIgnore(filePath: string): boolean {
	return IGNORED_PATTERNS.some(
		(pattern) => filePath.includes(pattern) || filePath.startsWith(pattern),
	);
}

function getFilesRecursively(dir: string, baseDir: string): TemplateFile[] {
	const files: TemplateFile[] = [];

	const entries = readdirSync(dir);
	for (const entry of entries) {
		const fullPath = join(dir, entry);
		const relativePath = relative(baseDir, fullPath);

		if (shouldIgnore(relativePath)) {
			continue;
		}

		const stat = statSync(fullPath);
		if (stat.isDirectory()) {
			files.push(...getFilesRecursively(fullPath, baseDir));
		} else {
			try {
				const content = readFileSync(fullPath, "utf-8");
				files.push({ path: relativePath, content });
			} catch (error: unknown) {
				logger.warn("Failed to read template file", {
					path: relativePath,
					error: error instanceof Error ? error : new Error(String(error)),
				});
			}
		}
	}

	return files;
}

export function getTemplateFiles(template: TemplateType): TemplateFile[] {
	const templateDir = join(
		__dirname,
		"..",
		"..",
		"..",
		"..",
		"templates",
		template,
	);

	logger.info("Loading template files", { template, templateDir });

	if (!existsSync(templateDir)) {
		throw new Error(`Template directory not found: ${templateDir}`);
	}

	const files = getFilesRecursively(templateDir, templateDir);

	// Transform package.json to remove workspace-specific config and add proper scripts
	return files.map((file) => {
		if (file.path === "package.json") {
			try {
				const pkg = JSON.parse(file.content) as Record<string, unknown>;
				// Remove workspace-specific name prefix
				if (
					typeof pkg.name === "string" &&
					pkg.name.startsWith("@ploy/template-")
				) {
					pkg.name = pkg.name.replace("@ploy/template-", "");
				}
				// Add appropriate scripts based on template type
				if (template === "nextjs" || template === "nextjs-auth") {
					pkg.scripts = {
						dev: "next dev",
						build: "next build",
						start: "next start",
					};
				} else if (template === "worker") {
					pkg.scripts = {
						build: "tsc --noEmit",
						types: "ploy types",
					};
				}
				return { ...file, content: JSON.stringify(pkg, null, "\t") + "\n" };
			} catch (error: unknown) {
				logger.warn("Failed to parse template package.json", {
					template,
					path: file.path,
					error: error instanceof Error ? error : new Error(String(error)),
				});
				return file;
			}
		}
		return file;
	});
}

export function isValidTemplate(template: string): template is TemplateType {
	return (TEMPLATE_TYPES as readonly string[]).includes(template);
}
