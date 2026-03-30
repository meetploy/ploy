import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";

const DB_STORAGE_DIR = process.env.DB_STORAGE_DIR;
if (!DB_STORAGE_DIR) {
	throw new Error("DB_STORAGE_DIR environment variable is required");
}
const DATABASE_STORAGE_ROOT = DB_STORAGE_DIR;

const DATABASE_VIEW_DIR =
	process.env.LITESTREAM_VIEW_DIR ?? "/tmp/litestream-databases";

function getDatabaseStoragePath(databaseId: string): string {
	return join(DATABASE_STORAGE_ROOT, "databases", databaseId);
}

export function getOrganizationDatabaseViewPath(
	organizationId: string,
): string {
	return join(DATABASE_VIEW_DIR, organizationId);
}

export function syncOrganizationDatabaseView(
	organizationId: string,
	databaseIds: string[],
): string {
	const viewPath = getOrganizationDatabaseViewPath(organizationId);

	mkdirSync(viewPath, { recursive: true });

	const expectedDatabaseIds = new Set(databaseIds);

	for (const entry of readdirSync(viewPath, { withFileTypes: true })) {
		if (!expectedDatabaseIds.has(entry.name)) {
			rmSync(join(viewPath, entry.name), { recursive: true, force: true });
		}
	}

	for (const databaseId of databaseIds) {
		const sourcePath = getDatabaseStoragePath(databaseId);
		const targetPath = join(viewPath, databaseId);

		mkdirSync(sourcePath, { recursive: true });

		if (existsSync(targetPath)) {
			const stats = lstatSync(targetPath);

			if (stats.isSymbolicLink()) {
				continue;
			}

			rmSync(targetPath, { recursive: true, force: true });
		}

		if (!existsSync(targetPath)) {
			symlinkSync(sourcePath, targetPath, "dir");
		}
	}

	return viewPath;
}

export function cleanupOrganizationDatabaseView(organizationId: string): void {
	rmSync(getOrganizationDatabaseViewPath(organizationId), {
		recursive: true,
		force: true,
	});
}
