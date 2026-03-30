import { stringify } from "yaml";

import { buildReplicaUrl } from "./env.js";

import type { LitestreamConfig } from "./types.js";

export function generateLitestreamConfig(
	organizationId: string,
	databaseViewDir: string,
): string {
	const config: LitestreamConfig = {
		dbs: [
			{
				dir: databaseViewDir,
				pattern: "default.db",
				recursive: true,
				watch: true,
				replica: {
					url: buildReplicaUrl(`backups/${organizationId}`),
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

export function getBackupPath(
	organizationId: string,
	databaseId: string,
): string {
	return buildReplicaUrl(`backups/${organizationId}/${databaseId}/default.db`);
}
