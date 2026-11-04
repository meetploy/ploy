import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";

import { sesCredentials } from "@/aws-credentials.js";
import { sesRegion } from "@/config.js";

/** Largest received message Ploy delivers to a worker. */
export const MAX_INBOUND_EMAIL_BYTES = 25 * 1024 * 1024;

export class InboundEmailTooLargeError extends Error {
	public constructor(size: number) {
		super(
			`The message is ${Math.ceil(size / 1024 / 1024)} MB; at most 25 MB are delivered.`,
		);
		this.name = "InboundEmailTooLargeError";
	}
}

let client: S3Client | null = null;

function s3(): S3Client {
	client ??= new S3Client({
		region: sesRegion(),
		credentials: sesCredentials(),
	});
	return client;
}

/** Reads a received message that SES stored in the inbound bucket. */
export async function getInboundEmail(
	bucket: string,
	key: string,
): Promise<Uint8Array> {
	const result = await s3().send(
		new GetObjectCommand({ Bucket: bucket, Key: key }),
	);
	if ((result.ContentLength ?? 0) > MAX_INBOUND_EMAIL_BYTES) {
		result.Body?.transformToWebStream()
			.cancel()
			.catch(() => {});
		throw new InboundEmailTooLargeError(result.ContentLength ?? 0);
	}
	if (!result.Body) {
		throw new Error(`Inbound email ${key} has no body`);
	}
	const raw = await result.Body.transformToByteArray();
	if (raw.byteLength > MAX_INBOUND_EMAIL_BYTES) {
		throw new InboundEmailTooLargeError(raw.byteLength);
	}
	return raw;
}
