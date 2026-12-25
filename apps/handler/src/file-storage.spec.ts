import { describe, expect, it, vi } from "vitest";
import { beforeEach } from "vitest";

import {
	clearFsStorageCache,
	fsRuntimePath,
	handleAppSignedFileRequest,
	handleFilesOriginRequest,
	handleFsScopedRequest,
	isFilesOriginHost,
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
	const lookups: string[] = [];
	const storages: Record<
		string,
		{
			organizationId: string;
			name: string;
			signingVersion: number;
			requestLogs?: "off";
		}
	> = {
		fs_1: { organizationId: "org_1", name: "uploads", signingVersion: 2 },
	};
	const env: FileStorageEnv = {
		internal: {
			fetch: async (input) => {
				lookups.push(input);
				const fsId = decodeURIComponent(input.split("/").pop() ?? "");
				const storage = storages[fsId];
				return storage
					? Response.json(storage)
					: new Response(null, { status: 404 });
			},
		},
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
	return { env, requests, lookups, storages };
}

const call = (path: string, init?: RequestInit) =>
	new Request(`http://fs${fsRuntimePath("fs_1")}${path}`, init);

beforeEach(() => {
	clearFsStorageCache();
});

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

	const sign = async (env: FileStorageEnv, body: Record<string, unknown>) => {
		const response = await handleFsScopedRequest(
			call("sign", {
				method: "POST",
				headers: { "X-Ploy-Origin": "https://app.example" },
				body: JSON.stringify(body),
			}),
			env,
			scope,
		);
		return ((await response.json()) as { url: string }).url;
	};

	it("serves URLs on the files origin, checked against the storage's version", async () => {
		const { env, storages, lookups } = s3Env({
			PLOY_FILES_ORIGIN: "https://files.example",
		});
		const url = await sign(env, { key: "a.txt" });
		expect(url).toMatch(/^https:\/\/files\.example\/fs_1\/a\.txt\?/);
		expect(new URL(url).searchParams.get("v")).toBe("2");
		expect(isFilesOriginHost(env, "files.example")).toBe(true);

		const download = await handleFilesOriginRequest(new Request(url), env);
		expect(download.status).toBe(200);
		expect(await download.text()).toBe("hello");
		expect(lookups).toEqual(["http://internal/deployment-resolver/fs/fs_1"]);

		storages.fs_1.signingVersion = 3;
		clearFsStorageCache();
		expect((await handleFilesOriginRequest(new Request(url), env)).status).toBe(
			410,
		);

		const fresh = await sign(env, { key: "a.txt" });
		expect(new URL(fresh).searchParams.get("v")).toBe("3");
		expect(
			(await handleFilesOriginRequest(new Request(fresh), env)).status,
		).toBe(200);

		delete storages.fs_1;
		clearFsStorageCache();
		expect((await handleFilesOriginRequest(new Request(url), env)).status).toBe(
			404,
		);
	});

	it("keeps a file out of the edge's records if a project that uses it is off", async () => {
		const { env, storages } = s3Env({
			PLOY_FILES_ORIGIN: "https://files.example",
		});
		const url = await sign(env, { key: "a.txt" });
		const header = async () =>
			(await handleFilesOriginRequest(new Request(url), env)).headers.get(
				"X-Ploy-Request-Logs",
			);
		expect(await header()).toBeNull();

		storages.fs_1.requestLogs = "off";
		clearFsStorageCache();
		expect(await header()).toBe("off");

		clearFsStorageCache();
		vi.spyOn(env.internal, "fetch").mockRejectedValue(new Error("down"));
		vi.spyOn(console, "error").mockImplementation(() => {});
		const failed = await handleFilesOriginRequest(new Request(url), env);
		expect(failed.status).toBeGreaterThanOrEqual(500);
		expect(failed.headers.get("X-Ploy-Request-Logs")).toBe("off");
	});

	it("signs from a cold cache and serves the URL", async () => {
		const { env, lookups } = s3Env({
			PLOY_FILES_ORIGIN: "https://files.example",
		});
		const url = await sign(env, { key: "a.txt" });
		expect(new URL(url).searchParams.get("v")).toBe("2");
		expect(lookups).toHaveLength(1);
		expect((await handleFilesOriginRequest(new Request(url), env)).status).toBe(
			200,
		);
		expect(lookups).toHaveLength(1);
	});

	it("shares one lookup between concurrent signs", async () => {
		const { env, lookups } = s3Env({
			PLOY_FILES_ORIGIN: "https://files.example",
		});
		const urls = await Promise.all(
			Array.from({ length: 50 }, (_, index) => sign(env, { key: `f${index}` })),
		);
		expect(
			urls.every((url) => new URL(url).searchParams.get("v") === "2"),
		).toBe(true);
		expect(lookups).toHaveLength(1);
		await sign(env, { key: "again" });
		expect(lookups).toHaveLength(1);
	});

	it("asks again when a joined lookup returns a version older than the URL", async () => {
		const { env, storages, lookups } = s3Env({
			PLOY_FILES_ORIGIN: "https://files.example",
		});
		storages.fs_1.signingVersion = 3;
		const url = await sign(env, { key: "a.txt" });
		clearFsStorageCache();

		// A lookup in flight that still sees version 2.
		storages.fs_1.signingVersion = 2;
		const stale = handleFilesOriginRequest(
			new Request(url.replace("v=3", "v=2")),
			env,
		);
		const served = handleFilesOriginRequest(new Request(url), env);
		storages.fs_1.signingVersion = 3;
		await stale;
		expect((await served).status).toBe(200);
		expect(lookups.length).toBeGreaterThanOrEqual(2);
	});

	it("re-reads the version for signing once the lookup is older than a second", async () => {
		vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
		try {
			const { env, storages, lookups } = s3Env({
				PLOY_FILES_ORIGIN: "https://files.example",
			});
			await sign(env, { key: "a" });
			storages.fs_1.signingVersion = 3;
			vi.advanceTimersByTime(1500);
			const url = await sign(env, { key: "a" });
			expect(new URL(url).searchParams.get("v")).toBe("3");
			expect(lookups).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refreshes a cache older than the URL, e.g. one revoked on another instance", async () => {
		const { env, storages, lookups } = s3Env({
			PLOY_FILES_ORIGIN: "https://files.example",
		});
		const old = await sign(env, { key: "a.txt" });
		storages.fs_1.signingVersion = 3;
		// Signed on another instance, which read the new version.
		clearFsStorageCache();
		const fresh = await sign(env, { key: "a.txt" });
		expect(new URL(fresh).searchParams.get("v")).toBe("3");

		// This instance caches version 2, as if it served before the revoke.
		storages.fs_1.signingVersion = 2;
		clearFsStorageCache();
		expect((await handleFilesOriginRequest(new Request(old), env)).status).toBe(
			200,
		);
		storages.fs_1.signingVersion = 3;

		const before = lookups.length;
		expect(
			(await handleFilesOriginRequest(new Request(fresh), env)).status,
		).toBe(200);
		expect(lookups.length).toBe(before + 1);
		expect((await handleFilesOriginRequest(new Request(old), env)).status).toBe(
			410,
		);
	});

	it("keeps serving old URLs from a stale cache until it expires", async () => {
		const { env, storages } = s3Env({
			PLOY_FILES_ORIGIN: "https://files.example",
		});
		const url = await sign(env, { key: "a.txt" });
		expect((await handleFilesOriginRequest(new Request(url), env)).status).toBe(
			200,
		);
		storages.fs_1.signingVersion = 3;
		// Another instance revoked; this one has not refreshed yet.
		expect((await handleFilesOriginRequest(new Request(url), env)).status).toBe(
			200,
		);
		clearFsStorageCache();
		expect((await handleFilesOriginRequest(new Request(url), env)).status).toBe(
			410,
		);
	});

	it("falls back to the app's own /_ploy/fs path, for its own organization only", async () => {
		const { env } = s3Env();
		const url = await sign(env, { key: "a.txt" });
		expect(url).toMatch(/^https:\/\/app\.example\/_ploy\/fs\/fs_1\/a\.txt\?/);

		const download = await handleAppSignedFileRequest(
			new Request(url),
			env,
			"app.example",
			"org_1",
		);
		expect(download?.status).toBe(200);
		expect(await download?.text()).toBe("hello");
		expect(download?.headers.get("x-content-type-options")).toBe("nosniff");

		const otherTenant = await handleAppSignedFileRequest(
			new Request(url),
			env,
			"app.example",
			"org_2",
		);
		expect(otherTenant?.status).toBe(404);

		const otherHost = await handleAppSignedFileRequest(
			new Request(url.replace("app.example", "victim.example")),
			env,
			"victim.example",
			"org_1",
		);
		expect(otherHost?.status).toBe(403);
	});

	it("leaves other requests to the deployment", async () => {
		const { env } = s3Env({ PLOY_FILES_ORIGIN: "https://files.example" });
		expect(
			await handleAppSignedFileRequest(
				new Request("https://app.example/files/a.txt"),
				env,
				"app.example",
				"org_1",
			),
		).toBeNull();
		expect(isFilesOriginHost(env, "app.example")).toBe(false);
	});
});
