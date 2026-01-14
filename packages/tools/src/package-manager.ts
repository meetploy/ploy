import { access } from "fs/promises";
import { join } from "path";

export type PackageManagerName = "npm" | "yarn" | "pnpm";

export interface PackageManagerInfo {
	name: PackageManagerName;
	isPnpmWorkspace: boolean;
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
