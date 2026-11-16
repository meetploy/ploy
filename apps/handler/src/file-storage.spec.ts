import { describe, expect, it } from "vitest";

import {
	fsRuntimePath,
	handleFsScopedRequest,
	handleSignedFileRequest,
	type FileStorageEnv,
	type FsScope,
} from "./file-storage.js";
import { runtimeServiceScopes } from "./scoped-service.js";

const scope: FsScope = {
	organizationId: "org_1",
	storages: [{ fsId: "fs_1", fsName: "uploads", maxObjectSize: 1024 }],
};

function s3Env(overrides: Partial<FileStorageEnv> = {}) {
	const requests: Request[] = [];
	const env: FileStorageEnv = {
		S3_BUCKET: "bucket",
		S3_ENDPOINT: "https://storage.example",
		S3_REGION: "auto",
		S3_ACCESS_KEY_ID: "key",
		S3_SECRET_ACCESS_KEY: "secret",
		s3: {
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request);
				if (request.method === "PUT") {
					return new Response(null, { headers: { ETag: '"e1"' } });
				}
				return new Response("hello", {
					headers: {
						"Content-Type": "text/plain",
						"Content-Length": "5",
						ETag: '"e1"',
						"Last-Modified": "Wed, 01 Jan 2025 00:00:00 GMT",
					},
				});
			},
		},
		...overrides,
	};
	return { env, requests };
}

const call = (path: string, init?: RequestInit) =>
	new Request(`http://fs${fsRuntimePath("fs_1")}${path}`, init);

describe("file storage scope", () => {
	it("pins each deployment to its own storages", () => {
		const scopes = runtimeServiceScopes({
			organizationId: "org_1",
			projectId: "p",
			deploymentId: "d",
			databaseIds: [],
			brokerResources: [],
			hasAuthBinding: false,
			hasEmailBinding: false,
			hasAssetsBinding: false,
			fileStorages: scope.storages,
		});
		expect(scopes.fs).toEqual({
			service: "fs",
			prefixes: ["/runtime/fs/fs_1/"],
			fs: scope,
		});
		expect(scopes.broker).toBeUndefined();
	});

	it("refuses storages outside the scope", async () => {
		const { env, requests } = s3Env();
		const response = await handleFsScopedRequest(
			new Request(`http://fs${fsRuntimePath("fs_other")}objects/x`),
			env,
			scope,
		);
		expect(response.status).toBe(403);
		expect(requests).toHaveLength(0);
	});

	it("streams objects to the storage's prefix in the bucket", async () => {
		const { env, requests } = s3Env();
		const put = await handleFsScopedRequest(
			call("objects/a%2Fb.txt", {
				method: "PUT",
				headers: { "Content-Type": "text/plain", "X-Ploy-Content-Length": "5" },
				body: "hello",
			}),
			env,
			scope,
		);
		expect(put.status).toBe(200);
		expect(new URL(requests[0].url).pathname).toBe(
			"/bucket/fs/org_1/uploads/a/b.txt",
		);
		expect(requests[0].headers.get("x-amz-content-sha256")).toBe(
			"UNSIGNED-PAYLOAD",
		);

		const get = await handleFsScopedRequest(
			call("objects/a%2Fb.txt"),
			env,
			scope,
		);
		expect(await get.text()).toBe("hello");
	});

	it("rejects objects over the binding's limit before storing them", async () => {
		const { env, requests } = s3Env();
		const response = await handleFsScopedRequest(
			call("objects/big", {
				method: "PUT",
				headers: { "X-Ploy-Content-Length": "2048" },
				body: "x",
			}),
			env,
			scope,
		);
		expect(response.status).toBe(413);
		expect(requests).toHaveLength(0);
	});

	it("signs URLs for the files origin when one is set", async () => {
		const { env } = s3Env({ PLOY_FILES_ORIGIN: "https://files.example" });
		const response = await handleFsScopedRequest(
			call("sign", {
				method: "POST",
				headers: { "X-Ploy-Origin": "https://app.example" },
				body: JSON.stringify({ key: "a.txt" }),
			}),
			env,
			scope,
		);
		const { url } = (await response.json()) as { url: string };
		expect(url).toMatch(/^https:\/\/files\.example\/org_1\/uploads\/a\.txt\?/);
	});

	it("falls back to the app's own /_ploy/fs path", async () => {
		const { env } = s3Env();
		const response = await handleFsScopedRequest(
			call("sign", {
				method: "POST",
				headers: { "X-Ploy-Origin": "https://app.example" },
				body: JSON.stringify({ key: "a.txt" }),
			}),
			env,
			scope,
		);
		const { url } = (await response.json()) as { url: string };
		expect(url).toMatch(
			/^https:\/\/app\.example\/_ploy\/fs\/org_1\/uploads\/a\.txt\?/,
		);

		const download = await handleSignedFileRequest(
			new Request(url),
			env,
			"app.example",
		);
		expect(download?.status).toBe(200);
		expect(await download?.text()).toBe("hello");
		expect(download?.headers.get("x-content-type-options")).toBe("nosniff");
	});

	it("leaves other requests to the deployment", async () => {
		const { env } = s3Env({ PLOY_FILES_ORIGIN: "https://files.example" });
		expect(
			await handleSignedFileRequest(
				new Request("https://app.example/files/a.txt"),
				env,
				"app.example",
			),
		).toBeNull();
		const onFilesOrigin = await handleSignedFileRequest(
			new Request("https://files.example/org_1/uploads/a.txt"),
			env,
			"files.example",
		);
		expect(onFilesOrigin?.status).toBe(403);
	});
});
