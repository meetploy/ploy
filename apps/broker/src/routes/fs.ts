import {
	S3Client,
	PutObjectCommand,
	GetObjectCommand,
	DeleteObjectCommand,
	ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { Hono } from "hono";

import { logger } from "@meetploy/logger";
import { getS3Config } from "@meetploy/shared";

interface FsPutRequest {
	fsId: string;
	fsName: string;
	organizationId: string;
	key: string;
	value: string;
	contentType: string;
}

interface FsGetRequest {
	fsId: string;
	fsName: string;
	organizationId: string;
	key: string;
}

interface FsDeleteRequest {
	fsId: string;
	fsName: string;
	organizationId: string;
	key: string;
}

interface FsListRequest {
	fsId: string;
	fsName: string;
	organizationId: string;
	prefix?: string;
	limit?: number;
}

function makeS3Key(
	organizationId: string,
	fsName: string,
	key: string,
): string {
	return `fs/${organizationId}/${fsName}/${key}`;
}

const s3Config = getS3Config();
const S3_BUCKET = s3Config.bucket || "";

const s3 = new S3Client({
	endpoint: s3Config.endpoint,
	region: s3Config.region || "auto",
	credentials: {
		accessKeyId: s3Config.accessKeyId || "",
		secretAccessKey: s3Config.secretAccessKey || "",
	},
	forcePathStyle: true,
});

export const fsRoutes = new Hono();

fsRoutes.post("/put", async (c) => {
	try {
		const req: FsPutRequest = await c.req.json();
		const s3Key = makeS3Key(req.organizationId, req.fsName, req.key);

		await s3.send(
			new PutObjectCommand({
				Bucket: S3_BUCKET,
				Key: s3Key,
				Body: req.value,
				ContentType: req.contentType,
			}),
		);

		return c.json({ success: true });
	} catch (error) {
		logger.error("FS put failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

fsRoutes.post("/get", async (c) => {
	try {
		const req: FsGetRequest = await c.req.json();
		const s3Key = makeS3Key(req.organizationId, req.fsName, req.key);

		try {
			const result = await s3.send(
				new GetObjectCommand({
					Bucket: S3_BUCKET,
					Key: s3Key,
				}),
			);

			const body = await result.Body?.transformToString();

			return c.json({
				success: true,
				found: true,
				body: body ?? null,
				metadata: {
					contentType: result.ContentType ?? null,
					size: result.ContentLength ?? null,
				},
			});
		} catch (error) {
			if (error instanceof Error && error.name === "NoSuchKey") {
				return c.json({ success: true, found: false });
			}
			throw error;
		}
	} catch (error) {
		logger.error("FS get failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

fsRoutes.post("/delete", async (c) => {
	try {
		const req: FsDeleteRequest = await c.req.json();
		const s3Key = makeS3Key(req.organizationId, req.fsName, req.key);

		await s3.send(
			new DeleteObjectCommand({
				Bucket: S3_BUCKET,
				Key: s3Key,
			}),
		);

		return c.json({ success: true });
	} catch (error) {
		logger.error("FS delete failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

fsRoutes.post("/list", async (c) => {
	try {
		const req: FsListRequest = await c.req.json();
		const s3Prefix = `fs/${req.organizationId}/${req.fsName}/`;
		const fullPrefix = req.prefix ? `${s3Prefix}${req.prefix}` : s3Prefix;

		const result = await s3.send(
			new ListObjectsV2Command({
				Bucket: S3_BUCKET,
				Prefix: fullPrefix,
				MaxKeys: req.limit,
			}),
		);

		const keys = (result.Contents ?? []).map((obj) => ({
			key: obj.Key?.replace(s3Prefix, "") ?? "",
			size: obj.Size ?? 0,
		}));

		return c.json({ success: true, keys });
	} catch (error) {
		logger.error("FS list failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});
