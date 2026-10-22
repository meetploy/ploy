export interface S3Config {
	bucket?: string;
	endpoint?: string;
	region?: string;
	accessKeyId?: string;
	secretAccessKey?: string;
}

const LOCAL_MINIO: Required<S3Config> = {
	bucket: "ploy",
	endpoint: "http://localhost:9000",
	region: "us-east-1",
	accessKeyId: "minioadmin",
	secretAccessKey: "minioadmin",
};

export function isLocalDevelopment(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return env.NODE_ENV === undefined || env.NODE_ENV === "development";
}

/**
 * S3 settings from the environment. In local development unset values fall
 * back to the MinIO container from docker-compose.yml, so `pnpm dev` works
 * without a .env file.
 */
export function getS3Config(
	env: Record<string, string | undefined> = process.env,
): S3Config {
	const defaults: S3Config = isLocalDevelopment(env) ? LOCAL_MINIO : {};
	return {
		bucket: env.S3_BUCKET || defaults.bucket,
		endpoint: env.S3_ENDPOINT || defaults.endpoint,
		region: env.S3_REGION || defaults.region,
		accessKeyId: env.S3_ACCESS_KEY_ID || defaults.accessKeyId,
		secretAccessKey: env.S3_SECRET_ACCESS_KEY || defaults.secretAccessKey,
	};
}
