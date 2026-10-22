import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function getProjectHash(projectDir: string): string {
	return createHash("sha256").update(projectDir).digest("hex").slice(0, 12);
}

export function getTempDir(projectDir: string): string {
	const hash = getProjectHash(projectDir);
	return join(tmpdir(), `ploy-emulator-${hash}`);
}

/**
 * Returns the path to the `.ploy/` data directory.
 *
 * In workspace mode, pass `workspaceRoot` so all projects share one
 * `.ploy/` at the workspace root and resource files (DBs, fs, emulator
 * state) are colocated. Without `workspaceRoot`, the per-project layout
 * (`<projectDir>/.ploy`) is used.
 */
export function getDataDir(projectDir: string, workspaceRoot?: string): string {
	return join(workspaceRoot ?? projectDir, ".ploy");
}

export function ensureDir(dir: string): void {
	mkdirSync(dir, { recursive: true });
}

export function ensureTempDir(projectDir: string): string {
	const tempDir = getTempDir(projectDir);
	ensureDir(tempDir);
	return tempDir;
}

export function ensureDataDir(
	projectDir: string,
	workspaceRoot?: string,
): string {
	const dataDir = getDataDir(projectDir, workspaceRoot);
	ensureDir(dataDir);
	ensureDir(join(dataDir, "db"));
	return dataDir;
}
