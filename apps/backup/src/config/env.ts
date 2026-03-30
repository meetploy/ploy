const DEFAULT_BACKUP_BUCKET = "ploy-backups";
const DEFAULT_REGION = "us-east-1";

export const BACKUP_BUCKET =
	process.env.S3_BACKUP_BUCKET ??
	process.env.S3_BUCKET ??
	DEFAULT_BACKUP_BUCKET;

export const S3_ENDPOINT =
	process.env.S3_ENDPOINT ?? process.env.AWS_ENDPOINT_URL_S3;

export const S3_REGION =
	process.env.S3_REGION ?? process.env.AWS_REGION ?? DEFAULT_REGION;

export function getLitestreamEnvironment(): NodeJS.ProcessEnv {
	const accessKeyId =
		process.env.LITESTREAM_ACCESS_KEY_ID ??
		process.env.AWS_ACCESS_KEY_ID ??
		process.env.S3_ACCESS_KEY_ID;
	const secretAccessKey =
		process.env.LITESTREAM_SECRET_ACCESS_KEY ??
		process.env.AWS_SECRET_ACCESS_KEY ??
		process.env.S3_SECRET_ACCESS_KEY;

	return {
		...process.env,
		...(accessKeyId
			? {
					AWS_ACCESS_KEY_ID: accessKeyId,
					LITESTREAM_ACCESS_KEY_ID: accessKeyId,
				}
			: {}),
		...(secretAccessKey
			? {
					AWS_SECRET_ACCESS_KEY: secretAccessKey,
					LITESTREAM_SECRET_ACCESS_KEY: secretAccessKey,
				}
			: {}),
		...(S3_ENDPOINT ? { AWS_ENDPOINT_URL_S3: S3_ENDPOINT } : {}),
		...(S3_REGION ? { AWS_REGION: S3_REGION } : {}),
	};
}

export function buildReplicaUrl(path: string): string {
	const params = new URLSearchParams();

	if (S3_ENDPOINT) {
		params.set("endpoint", S3_ENDPOINT);
	}

	if (S3_REGION) {
		params.set("region", S3_REGION);
	}

	const query = params.toString();
	const baseUrl = `s3://${BACKUP_BUCKET}/${path}`;

	return query ? `${baseUrl}?${query}` : baseUrl;
}
