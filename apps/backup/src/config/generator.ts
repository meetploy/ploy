import { stringify } from "yaml";

import type { DatabaseInfo, LitestreamConfig } from "./types.js";

const BACKUP_BUCKET = process.env.S3_BACKUP_BUCKET ?? "ploy-backups";
const S3_ENDPOINT = process.env.S3_ENDPOINT;
const S3_REGION = process.env.S3_REGION ?? "us-east-1";

function getStorageDir(): string {
	const storageDir = process.env.DB_STORAGE_DIR;
	if (!storageDir) {
		throw new Error("DB_STORAGE_DIR environment variable is required");
	}

	return storageDir;
}

export function generateLitestreamConfig(
	organizationId: string,
	databases: DatabaseInfo[],
): string {
	const storageDir = getStorageDir();
	const config: LitestreamConfig = {
		dbs: databases.map((database) => ({
			path: `${storageDir}/databases/${database.id}/default.db`,
			replicas: [
				{
					type: "s3",
					bucket: BACKUP_BUCKET,
					path: `backups/${organizationId}/${database.id}`,
					...(S3_ENDPOINT && { endpoint: S3_ENDPOINT }),
					region: S3_REGION,
					"access-key-id": "$LITESTREAM_ACCESS_KEY_ID",
					"secret-access-key": "$LITESTREAM_SECRET_ACCESS_KEY",
					"sync-interval": "10s",
					"snapshot-interval": "1h",
					retention: "168h",
					"retention-check-interval": "1h",
				},
			],
		})),
	};

	return stringify(config);
}

export function getBackupPath(
	organizationId: string,
	databaseId: string,
): string {
	return `s3://${BACKUP_BUCKET}/backups/${organizationId}/${databaseId}`;
}
