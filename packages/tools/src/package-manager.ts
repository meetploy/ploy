import { access, readFile } from "fs/promises";
import { join } from "path";

export type PackageManagerName = "npm" | "yarn" | "pnpm";

/**
 * Information about a detected monorepo
 */
export interface MonorepoInfo {
	/** Whether the project is a monorepo */
	isMonorepo: boolean;
	/** The type of monorepo detected */
	type?:
		| "pnpm-workspace"
		| "yarn-workspace"
		| "npm-workspace"
		| "lerna"
		| "nx"
		| "turbo"
		| "rush";
	/** Indicator files that were found */
	indicators: string[];
}

/**
 * Detects if a project is a monorepo by checking for common monorepo indicators.
 * This checks for:
 * - pnpm-workspace.yaml (pnpm workspaces)
 * - workspaces field in package.json (yarn/npm workspaces)
 * - lerna.json (Lerna monorepo)
 * - nx.json (Nx monorepo)
 * - turbo.json (Turborepo)
 * - rush.json (Rush monorepo)
 */
export async function detectMonorepo(
	projectDir: string,
): Promise<MonorepoInfo> {
	const indicators: string[] = [];
	let type: MonorepoInfo["type"] | undefined;

	// Check for pnpm-workspace.yaml
	const hasPnpmWorkspace = await fileExists(
		join(projectDir, "pnpm-workspace.yaml"),
	);
	if (hasPnpmWorkspace) {
		indicators.push("pnpm-workspace.yaml");
		type = "pnpm-workspace";
	}

	// Check for workspaces in package.json (yarn/npm workspaces)
	const packageJsonPath = join(projectDir, "package.json");
	const hasPackageJson = await fileExists(packageJsonPath);
	if (hasPackageJson) {
		try {
			const packageJson = JSON.parse(await readFile(packageJsonPath, "utf-8"));
			if (
				packageJson.workspaces &&
				(Array.isArray(packageJson.workspaces) ||
					packageJson.workspaces.packages)
			) {
				indicators.push("package.json workspaces");
				// Only set type if not already set by pnpm-workspace
				if (!type) {
					// Check for yarn.lock to differentiate yarn vs npm workspaces
					const hasYarnLock = await fileExists(join(projectDir, "yarn.lock"));
					type = hasYarnLock ? "yarn-workspace" : "npm-workspace";
				}
			}
		} catch {
			// Ignore JSON parse errors
		}
	}

	// Check for lerna.json
	const hasLerna = await fileExists(join(projectDir, "lerna.json"));
	if (hasLerna) {
		indicators.push("lerna.json");
		if (!type) {
			type = "lerna";
		}
	}

	// Check for nx.json
	const hasNx = await fileExists(join(projectDir, "nx.json"));
	if (hasNx) {
		indicators.push("nx.json");
		if (!type) {
			type = "nx";
		}
	}

	// Check for turbo.json
	const hasTurbo = await fileExists(join(projectDir, "turbo.json"));
	if (hasTurbo) {
		indicators.push("turbo.json");
		if (!type) {
			type = "turbo";
		}
	}

	// Check for rush.json
	const hasRush = await fileExists(join(projectDir, "rush.json"));
	if (hasRush) {
		indicators.push("rush.json");
		if (!type) {
			type = "rush";
		}
	}

	return {
		isMonorepo: indicators.length > 0,
		type,
		indicators,
	};
}

/**
 * Helper function to check if a file exists
 */
async function fileExists(filePath: string): Promise<boolean> {
	try {
		await access(filePath);
		return true;
	} catch {
		return false;
	}
}

/**
 * Detects if a pnpm workspace exists in the project directory
 */
export async function isPnpmWorkspace(projectDir: string): Promise<boolean> {
	try {
		await access(join(projectDir, "pnpm-workspace.yaml"));
		return true;
	} catch {
		return false;
	}
}

/**
 * Generates the command to add dev dependencies based on package manager
 */
export function getAddDevDependencyCommand(
	packageManager: PackageManagerName,
	packages: string[],
	isPnpmWorkspace = false,
): string {
	const packageList = packages.join(" ");

	switch (packageManager) {
		case "npm":
			return `npm install --save-dev ${packageList}`;
		case "yarn":
			return `yarn add -D ${packageList}`;
		case "pnpm":
			return isPnpmWorkspace
				? `pnpm add -w -D ${packageList}`
				: `pnpm add -D ${packageList}`;
	}
}

/**
 * Generates the command to add dependencies based on package manager
 */
export function getAddDependencyCommand(
	packageManager: PackageManagerName,
	packages: string[],
	isPnpmWorkspace = false,
): string {
	const packageList = packages.join(" ");

	switch (packageManager) {
		case "npm":
			return `npm install ${packageList}`;
		case "yarn":
			return `yarn add ${packageList}`;
		case "pnpm":
			return isPnpmWorkspace
				? `pnpm add -w ${packageList}`
				: `pnpm add ${packageList}`;
	}
}

/**
 * Generates the command to run an executable (npx/yarn/pnpm)
 */
export function getRunCommand(
	packageManager: PackageManagerName,
	command: string,
): string {
	switch (packageManager) {
		case "npm":
			return `npx ${command}`;
		case "yarn":
			return `yarn ${command}`;
		case "pnpm":
			return `pnpm ${command}`;
	}
}
