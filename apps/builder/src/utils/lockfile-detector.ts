import { access } from "fs/promises";
import { join } from "path";

import { logger } from "@meetploy/logger";

export interface PackageManagerConfig {
	name: string;
	installCommand: string;
	lockfile: string;
}

const PACKAGE_MANAGERS: PackageManagerConfig[] = [
	{
		name: "pnpm",
		installCommand: "pnpm install --frozen-lockfile",
		lockfile: "pnpm-lock.yaml",
	},
	{
		name: "yarn",
		installCommand: "yarn install --frozen-lockfile",
		lockfile: "yarn.lock",
	},
	{
		name: "npm",
		installCommand: "npm ci",
		lockfile: "package-lock.json",
	},
];

const UNSUPPORTED_LOCKFILES = ["bun.lock", "bun.lockb"];

async function fileExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Returns the package manager whose lockfile is in `dir`, or null when the
 * directory has no supported lockfile.
 */
export async function findPackageManager(
	dir: string,
): Promise<PackageManagerConfig | null> {
	for (const pm of PACKAGE_MANAGERS) {
		if (await fileExists(join(dir, pm.lockfile))) {
			return pm;
		}
	}
	return null;
}

async function findUnsupportedLockfile(dir: string): Promise<string | null> {
	for (const lockfile of UNSUPPORTED_LOCKFILES) {
		if (await fileExists(join(dir, lockfile))) {
			return lockfile;
		}
	}
	return null;
}

/**
 * Detects the package manager being used in the project directory
 * by checking for the presence of lockfiles.
 *
 * @param projectDir - The directory to check for lockfiles
 * @returns The package manager configuration
 * @throws Error if package.json is not found or no lockfile is detected
 */
export async function detectPackageManager(
	projectDir: string,
): Promise<PackageManagerConfig> {
	// First, verify package.json exists
	const packageJsonPath = join(projectDir, "package.json");
	try {
		await access(packageJsonPath);
		logger.debug("Found package.json", { path: packageJsonPath });
	} catch {
		throw new Error(
			"No package.json found in project root. This project cannot be built.",
		);
	}

	const pm = await findPackageManager(projectDir);
	if (pm) {
		logger.info("Detected package manager", {
			name: pm.name,
			lockfile: pm.lockfile,
		});
		return pm;
	}

	// In test mode, default to pnpm since dependencies are already installed
	if (process.env.TEST === "true") {
		logger.info("Test mode: defaulting to pnpm");
		return PACKAGE_MANAGERS[0];
	}

	const unsupported = await findUnsupportedLockfile(projectDir);
	if (unsupported) {
		throw new Error(
			`Found ${unsupported}, but Bun is not supported for installing dependencies. Commit a pnpm-lock.yaml, yarn.lock, or package-lock.json instead.`,
		);
	}

	throw new Error(
		"No lockfile found (package-lock.json, yarn.lock, or pnpm-lock.yaml). Cannot determine package manager.",
	);
}
