import { describe, expect, it } from "vitest";

import { getS3Config } from "./s3-config.js";

describe("getS3Config", () => {
	it("falls back to local MinIO when NODE_ENV is unset", () => {
		expect(getS3Config({})).toEqual({
			bucket: "ploy",
			endpoint: "http://localhost:9000",
			region: "us-east-1",
			accessKeyId: "minioadmin",
			secretAccessKey: "minioadmin",
		});
	});

	it("prefers configured values in development", () => {
		expect(
			getS3Config({ NODE_ENV: "development", S3_BUCKET: "custom" }).bucket,
		).toBe("custom");
	});

	it("has no defaults outside local development", () => {
		expect(getS3Config({ NODE_ENV: "production" })).toEqual({});
		expect(getS3Config({ NODE_ENV: "test" }).bucket).toBeUndefined();
	});
});
