import { stringify } from "yaml";

import { buildReplicaUrl } from "./env.js";

import type { LitestreamConfig } from "./types.js";

const DB_STORAGE_DIR = process.env.DB_STORAGE_DIR;
if (!DB_STORAGE_DIR) {
	throw new Error("DB_STORAGE_DIR environment variable is required");
}

export function generateLitestreamConfig(): string {
	const config: LitestreamConfig = {
		dbs: [
			{
				dir: `${DB_STORAGE_DIR}/databases`,
				pattern: "default.db",
				recursive: true,
				watch: true,
				replica: {
					url: buildReplicaUrl("backups"),
					"sync-interval": "10s",
					"snapshot-interval": "1h",
					retention: "168h",
					"retention-check-interval": "1h",
				},
			},
		],
	};

	return stringify(config);
}

export function getBackupPath(databaseId: string): string {
	return buildReplicaUrl(`backups/${databaseId}/default.db`);
}
