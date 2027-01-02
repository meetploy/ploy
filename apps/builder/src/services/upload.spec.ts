import { mkdir, rm, symlink, writeFile } from "fs/promises";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "os";
import { join } from "path";

import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";

import { addLogEntry } from "@/utils/add-log-entry.js";

import {
	ASSET_INDEX_OBJECT_NAME,
	decodeModulePack,
	DYNAMIC_WORKER_RUNTIME_RESERVED_BYTES,
	MAX_ASSET_INDEX_PATHS,
	MAX_DYNAMIC_WORKER_CODE_BYTES,
	MODULE_PACK_OBJECT_NAME,
	serializeAssetIndex,
} from "@meetploy/shared";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

import { buildAssetIndex, uploadToS3 } from "./upload.js";

import type * as shared from "@meetploy/shared";

const s3Mocks = vi.hoisted(() => ({
	send: vi.fn(),
}));

vi.mock("@aws-sdk/client-s3", () => ({
	S3Client: class {
		public send = s3Mocks.send;
	},
	PutObjectCommand: class {
		public constructor(public readonly input: Record<string, unknown>) {}
	},
}));

vi.mock("@meetploy/shared", async (importOriginal) => {
	const actual = await importOriginal<typeof shared>();
	return {
		...actual,
		serializeAssetIndex: vi.fn(actual.serializeAssetIndex),
	};
});

// Mock addLogEntry to prevent publishing to Redis during unit tests
vi.mock("@/utils/add-log-entry.js", () => ({
	addLogEntry: vi.fn(),
}));

describe("upload service", () => {
	let testDir: string;
	let testRepositoryId: string;
	let testDeploymentId: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		s3Mocks.send.mockResolvedValue({});
		// Create a temporary directory for test files
		testDir = join(tmpdir(), `upload-test-${String(Date.now())}`);
		testRepositoryId = `test-repo-${String(Date.now())}`;
		testDeploymentId = `test-deployment-${String(Date.now())}`;
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		// Clean up test directory
		await rm(testDir, { recursive: true, force: true });
	});

	describe("buildAssetIndex", () => {
		test("skips the index above the path limit", () => {
			const files = Array.from(
				{ length: MAX_ASSET_INDEX_PATHS + 1 },
				(_, index) => ({
					s3Key: `sites/p/d/assets/${String(index)}.html`,
					fullPath: "",
					contentType: "text/html",
				}),
			);

			expect(buildAssetIndex("sites/p/d/assets", files)).toBeNull();
			const index = buildAssetIndex("sites/p/d/assets", files.slice(0, 2));
			expect(index?.pathCount).toBe(2);
			expect(JSON.parse(index!.content)).toEqual({
				version: 1,
				paths: ["/0.html", "/1.html"],
			});
		});
	});

	describe("uploadToS3", () => {
		describe("with S3 configured", () => {
			beforeEach(() => {
				vi.stubEnv("S3_BUCKET", "ploy");
				vi.stubEnv("S3_ACCESS_KEY_ID", "access-key");
				vi.stubEnv("S3_SECRET_ACCESS_KEY", "test-credential");
			});

			afterEach(() => {
				vi.unstubAllEnvs();
			});

			interface SentCommand {
				input: { Key: string; Body: Uint8Array; ContentEncoding?: string };
			}

			function sentCommands(): SentCommand[] {
				return s3Mocks.send.mock.calls.map(
					([command]) => command as SentCommand,
				);
			}

			function sentJson(key: string): unknown {
				const command = sentCommands().find((sent) => sent.input.Key === key);
				return JSON.parse(gunzipSync(command!.input.Body).toString("utf-8"));
			}

			async function writeAssetBuild(manifestAssets: Record<string, unknown>) {
				const outputDir = join(testDir, "dist");
				const assetsDir = join(testDir, "public");
				await mkdir(join(outputDir, "assets"), { recursive: true });
				await mkdir(join(assetsDir, "docs"), { recursive: true });
				await writeFile(join(outputDir, "index.js"), "export default {};");
				await writeFile(
					join(outputDir, "ploy-manifest.json"),
					JSON.stringify({
						version: 1,
						mainModule: "index.js",
						assets: manifestAssets,
					}),
				);
				await writeFile(join(assetsDir, "index.html"), "<p>home</p>");
				await writeFile(join(assetsDir, "docs", "index.html"), "<p>docs</p>");
				return { outputDir, assetsDir };
			}

			test("uploads an opaque module pack for dynamic builds", async () => {
				await writeFile(join(testDir, "worker.js"), "export default {};");
				await writeFile(join(testDir, "chunk.js"), "export const chunk = 1;");
				await writeFile(
					join(testDir, "module.wasm"),
					new Uint8Array([0, 97, 115, 109]),
				);
				await mkdir(join(testDir, "assets"));
				await writeFile(
					join(testDir, "assets", "client.js"),
					"export const client = true;",
				);

				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
				);

				expect(result.success).toBe(true);
				expect(result.uploadedFiles).toBe(6);

				const commands = s3Mocks.send.mock.calls.map(
					([command]) =>
						command as {
							input: {
								Key: string;
								Body: Uint8Array;
								ContentEncoding?: string;
							};
						},
				);
				const modulePackCommand = commands.find((command) =>
					command.input.Key.endsWith(`/${MODULE_PACK_OBJECT_NAME}`),
				);
				expect(modulePackCommand).toBeDefined();
				expect(modulePackCommand?.input.ContentEncoding).toBeUndefined();

				const modulePack = decodeModulePack(
					new Uint8Array(gunzipSync(modulePackCommand!.input.Body)),
				);
				expect(modulePack.entrypoint).toBe("worker.js");
				expect(modulePack.modules.map((module) => module.path)).toEqual([
					"chunk.js",
					"module.wasm",
					"worker.js",
				]);

				const manifestCommand = commands.find((command) =>
					command.input.Key.endsWith("/ploy-manifest.json"),
				);
				expect(manifestCommand?.input.ContentEncoding).toBe("gzip");
				expect(
					JSON.parse(gunzipSync(manifestCommand!.input.Body).toString("utf-8")),
				).toEqual({
					version: 1,
					modulePack: MODULE_PACK_OBJECT_NAME,
				});
			});

			test("uploads an asset index for dynamic builds that serve assets", async () => {
				const { outputDir, assetsDir } = await writeAssetBuild({
					binding: "ASSETS",
				});
				await writeFile(
					join(outputDir, ASSET_INDEX_OBJECT_NAME),
					JSON.stringify({ version: 1, paths: ["/forged.html"] }),
				);
				await writeFile(join(outputDir, "assets", "chunk.css"), "a{}");
				await writeFile(join(outputDir, "assets", "index.html"), "<p>dist</p>");

				const result = await uploadToS3(
					outputDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
					{ assetsDir },
				);

				expect(result.success).toBe(true);
				// index.js, chunk.css, dist index.html, manifest, module pack,
				// asset index, and the two files of the assets directory
				expect(result.uploadedFiles).toBe(8);

				const prefix = `sites/${testRepositoryId}/${testDeploymentId}`;
				expect(
					sentCommands().filter(
						(command) =>
							command.input.Key === `${prefix}/${ASSET_INDEX_OBJECT_NAME}`,
					),
				).toHaveLength(1);
				expect(sentJson(`${prefix}/${ASSET_INDEX_OBJECT_NAME}`)).toEqual({
					version: 1,
					paths: ["/chunk.css", "/docs/index.html", "/index.html"],
				});
				expect(sentJson(`${prefix}/ploy-manifest.json`)).toMatchObject({
					assets: { binding: "ASSETS", index: ASSET_INDEX_OBJECT_NAME },
				});

				const homeUploads = sentCommands().filter(
					(command) => command.input.Key === `${prefix}/assets/index.html`,
				);
				expect(
					gunzipSync(homeUploads[homeUploads.length - 1].input.Body).toString(
						"utf-8",
					),
				).toBe("<p>home</p>");
			});

			test("drops a manifest index when no platform index is written", async () => {
				const { outputDir, assetsDir } = await writeAssetBuild({
					binding: "ASSETS",
					index: ASSET_INDEX_OBJECT_NAME,
				});
				vi.mocked(serializeAssetIndex).mockReturnValueOnce(null);

				const result = await uploadToS3(
					outputDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
					{ assetsDir },
				);

				expect(result.success).toBe(true);
				const prefix = `sites/${testRepositoryId}/${testDeploymentId}`;
				expect(
					sentCommands().some(
						(command) =>
							command.input.Key === `${prefix}/${ASSET_INDEX_OBJECT_NAME}`,
					),
				).toBe(false);
				expect(sentJson(`${prefix}/ploy-manifest.json`)).toEqual({
					version: 1,
					mainModule: "index.js",
					assets: { binding: "ASSETS" },
					modulePack: MODULE_PACK_OBJECT_NAME,
				});
			});

			test.each(["..\\..\\index.js", "docs\\.\\index.html", "..?module"])(
				"uploads no file named %s",
				async (name) => {
					const { outputDir, assetsDir } = await writeAssetBuild({
						binding: "ASSETS",
					});
					await writeFile(join(assetsDir, name), "content");

					const result = await uploadToS3(
						outputDir,
						testRepositoryId,
						testDeploymentId,
						"dynamic",
						{ assetsDir },
					);

					expect(result.success).toBe(false);
					expect(result.error).toContain(name);
					expect(sentCommands()).toEqual([]);
				},
			);

			test("names only an entrypoint within the build in the manifest", async () => {
				await writeFile(join(testDir, "index.js"), "export default {};");
				await writeFile(
					join(testDir, "ploy-manifest.json"),
					JSON.stringify({ version: 1, mainModule: "../server/index.js" }),
				);

				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
				);

				expect(result.success).toBe(true);
				expect(
					sentJson(
						`sites/${testRepositoryId}/${testDeploymentId}/ploy-manifest.json`,
					),
				).toEqual({ version: 1, modulePack: MODULE_PACK_OBJECT_NAME });
			});

			test("fails the upload when an asset cannot be stored", async () => {
				const { outputDir, assetsDir } = await writeAssetBuild({
					binding: "ASSETS",
				});
				s3Mocks.send.mockImplementation((command: SentCommand) =>
					command.input.Key.endsWith("/assets/docs/index.html")
						? Promise.reject(new Error("PutObject failed"))
						: Promise.resolve({}),
				);

				const result = await uploadToS3(
					outputDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
					{ assetsDir },
				);

				expect(result.success).toBe(false);
				expect(result.error).toContain("PutObject failed");
			});

			test("skips dangling symlinks in the assets directory", async () => {
				const { outputDir, assetsDir } = await writeAssetBuild({
					binding: "ASSETS",
				});
				await symlink(join(testDir, "missing"), join(assetsDir, "dangling"));

				const result = await uploadToS3(
					outputDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
					{ assetsDir },
				);

				expect(result.success).toBe(true);
				const prefix = `sites/${testRepositoryId}/${testDeploymentId}`;
				expect(sentJson(`${prefix}/${ASSET_INDEX_OBJECT_NAME}`)).toEqual({
					version: 1,
					paths: ["/docs/index.html", "/index.html"],
				});
			});

			test("fails a dynamic build whose worker code exceeds the runtime limit", async () => {
				await writeFile(join(testDir, "worker.js"), "export default {};");
				await writeFile(
					join(testDir, "chunk.js"),
					new Uint8Array(MAX_DYNAMIC_WORKER_CODE_BYTES),
				);

				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
				);

				expect(result.success).toBe(false);
				expect(result.error).toContain("Worker bundle is too large");
				expect(result.error).toContain("chunk.js (64.0 MiB)");
				expect(s3Mocks.send).not.toHaveBeenCalled();
			});

			test("counts wasm twice, as the runtime loads it under two keys", async () => {
				const limit =
					MAX_DYNAMIC_WORKER_CODE_BYTES - DYNAMIC_WORKER_RUNTIME_RESERVED_BYTES;
				await writeFile(join(testDir, "worker.js"), "export default {};");
				await writeFile(
					join(testDir, "resvg.wasm"),
					new Uint8Array(Math.ceil(limit / 2) + 1),
				);

				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
				);

				expect(result.success).toBe(false);
				expect(result.error).toContain("Worker bundle is too large");
				expect(result.error).toContain(`${String(limit)} bytes`);
				expect(result.error).toContain("WebAssembly modules count twice");
				expect(s3Mocks.send).not.toHaveBeenCalled();
			});

			test("logs the worker code size and its ten largest modules", async () => {
				await writeFile(join(testDir, "worker.js"), "export default {};");
				for (let index = 1; index <= 11; index++) {
					await writeFile(
						join(testDir, `chunk-${String(index)}.js`),
						"x".repeat(index * 1024),
					);
				}

				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
				);

				expect(result.success).toBe(true);
				const sizeLog = vi
					.mocked(addLogEntry)
					.mock.calls.find(([, , message]) =>
						message.startsWith("Worker code size:"),
					);
				expect(sizeLog?.[0]).toBe(testDeploymentId);
				expect(sizeLog?.[1]).toBe(BuildLogLevel.INFO);
				expect(sizeLog?.[2]).toContain("across 12 modules");
				expect(sizeLog?.[2]).toContain(
					"Largest modules: chunk-11.js (11.0 KiB), chunk-10.js (10.0 KiB)",
				);
				expect(sizeLog?.[2]).toContain("chunk-2.js (2.0 KiB)");
				expect(sizeLog?.[2]).not.toContain("chunk-1.js");
				expect(sizeLog?.[2]).not.toContain("worker.js");
				expect(
					vi
						.mocked(addLogEntry)
						.mock.calls.some(([, level]) => level === BuildLogLevel.WARNING),
				).toBe(false);
			});

			test("warns when worker code passes half of the limit", async () => {
				await writeFile(join(testDir, "worker.js"), "export default {};");
				await writeFile(
					join(testDir, "chunk.js"),
					new Uint8Array(Math.ceil(MAX_DYNAMIC_WORKER_CODE_BYTES * 0.55)),
				);

				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
				);

				expect(result.success).toBe(true);
				expect(addLogEntry).toHaveBeenCalledWith(
					testDeploymentId,
					BuildLogLevel.WARNING,
					expect.stringMatching(/^Worker code uses 5\d% of the /),
				);
			});

			test("rejects empty static output before uploading", async () => {
				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"static",
				);
				expect(result.error).toContain("no publishable HTML");
				expect(s3Mocks.send).not.toHaveBeenCalled();
			});

			test("indexes, counts and uploads only public static files", async () => {
				const output = join(testDir, "dist");
				await mkdir(join(output, ".well-known"), { recursive: true });
				await mkdir(join(output, "node_modules"));
				await mkdir(join(output, "assets", "node_modules"), {
					recursive: true,
				});
				await mkdir(join(output, "docs"));
				await mkdir(join(output, ".git"));
				await writeFile(join(output, "docs", "guide.html"), "guide");
				await writeFile(join(output, ".well-known", "token"), "ok");
				await writeFile(join(output, "node_modules", "app.js"), "private");
				// Expo's web export puts its icon fonts here.
				await writeFile(
					join(output, "assets", "node_modules", "icons.ttf"),
					"font",
				);
				await writeFile(join(output, ".git", "config"), "private");
				await writeFile(join(output, "docs", ".env.production"), "private");
				await writeFile(join(output, ".env"), "private");
				await symlink(".env", join(output, "alias"));
				await symlink(testDir, join(output, "loop"));
				await symlink("missing", join(output, "dangling"));

				const result = await uploadToS3(
					output,
					testRepositoryId,
					testDeploymentId,
					"static",
				);
				expect(result.success).toBe(true);
				expect(result.uploadDirSize).toBe(11);
				expect(result.uploadedFiles).toBe(5);
				const prefix = `sites/${testRepositoryId}/${testDeploymentId}`;
				expect(sentJson(`${prefix}/${ASSET_INDEX_OBJECT_NAME}`)).toEqual({
					version: 1,
					paths: [
						"/.well-known/token",
						"/assets/node_modules/icons.ttf",
						"/docs/guide.html",
					],
				});
				expect(addLogEntry).toHaveBeenCalledWith(
					testDeploymentId,
					BuildLogLevel.WARNING,
					expect.stringMatching(
						/^Skipped 7 files or folders in the static output: .+ and 2 more\./,
					),
				);
			});

			test("rejects linked static output and publishes nothing", async () => {
				await writeFile(join(testDir, "index.html"), "home");
				const output = join(testDir, "dist");
				await symlink(testDir, output);
				const result = await uploadToS3(
					output,
					testRepositoryId,
					testDeploymentId,
					"static",
				);
				expect(result.error).toContain("symbolic links");
				expect(s3Mocks.send).not.toHaveBeenCalled();
			});

			test("uploads an asset index and manifest for static builds", async () => {
				await mkdir(join(testDir, "docs"));
				await writeFile(join(testDir, "index.html"), "<p>home</p>");
				await writeFile(join(testDir, "docs", "index.html"), "<p>docs</p>");

				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"static",
				);

				expect(result.success).toBe(true);
				// two assets, the asset index and the manifest
				expect(result.uploadedFiles).toBe(4);
				const prefix = `sites/${testRepositoryId}/${testDeploymentId}`;
				expect(sentJson(`${prefix}/${ASSET_INDEX_OBJECT_NAME}`)).toEqual({
					version: 1,
					paths: ["/docs/index.html", "/index.html"],
				});
				expect(sentJson(`${prefix}/ploy-manifest.json`)).toEqual({
					version: 1,
					assets: { encoding: "raw-media-v1", index: ASSET_INDEX_OBJECT_NAME },
				});
				expect(sentCommands().at(-1)?.input.Key).toBe(
					`${prefix}/ploy-manifest.json`,
				);
			});

			test.each([true, false])(
				"persists routing alongside media metadata with index=%s",
				async (withIndex) => {
					await writeFile(join(testDir, "index.html"), "café");
					await writeFile(join(testDir, "photo.AVIF"), "image");
					await writeFile(join(testDir, "file.unknown"), "data");
					if (!withIndex) {
						vi.mocked(serializeAssetIndex).mockReturnValueOnce(null);
					}
					const staticAssets = {
						notFoundHandling: "none" as const,
						headers: { "/*": { "X-Site": "hello" } },
						redirects: [{ from: "/old", to: "/" }],
					};
					const result = await uploadToS3(
						testDir,
						testRepositoryId,
						testDeploymentId,
						"static",
						{ staticAssets },
					);
					expect(result.success).toBe(true);
					expect(result.uploadedFiles).toBe(withIndex ? 5 : 4);
					const prefix = `sites/${testRepositoryId}/${testDeploymentId}`;
					expect(sentJson(`${prefix}/ploy-manifest.json`)).toEqual({
						version: 1,
						assets: {
							...staticAssets,
							encoding: "raw-media-v1",
							...(withIndex ? { index: ASSET_INDEX_OBJECT_NAME } : {}),
						},
					});
					for (const [file, type] of [
						["index.html", "text/html; charset=utf-8"],
						["photo.AVIF", "image/avif"],
						["file.unknown", "application/octet-stream"],
					]) {
						expect(
							sentCommands().find(
								({ input }) => input.Key === `${prefix}/assets/${file}`,
							)?.input,
						).toMatchObject({ ContentType: type });
					}
				},
			);

			test("publishes raw media last in the manifest even without an asset index", async () => {
				const media = [
					"clip.MP4",
					"movie.webm",
					"audio.mp3",
					"guide.pdf",
					"hero.avif",
					"file.zip",
				];
				const bytes = Buffer.from([0, 255, 13, 10]);
				for (const path of media) {
					await writeFile(join(testDir, path), bytes);
				}
				await writeFile(join(testDir, "index.html"), "<p>home</p>");
				vi.mocked(serializeAssetIndex).mockReturnValueOnce(null);

				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"static",
				);
				expect(result.success).toBe(true);
				expect(result.uploadedFiles).toBe(media.length + 2);
				const prefix = `sites/${testRepositoryId}/${testDeploymentId}`;
				const commands = sentCommands();
				for (const path of media) {
					const object = commands.find(
						({ input }) => input.Key === `${prefix}/assets/${path}`,
					)?.input;
					expect(object?.ContentEncoding).toBeUndefined();
					expect(object?.Body).toEqual(bytes);
				}
				const html = commands.find(
					({ input }) => input.Key === `${prefix}/assets/index.html`,
				)?.input;
				expect(html?.ContentEncoding).toBe("gzip");
				expect(gunzipSync(html!.Body).toString()).toBe("<p>home</p>");
				expect(commands.at(-1)?.input.Key).toBe(`${prefix}/ploy-manifest.json`);
				expect(sentJson(`${prefix}/ploy-manifest.json`)).toEqual({
					version: 1,
					assets: { encoding: "raw-media-v1" },
				});
			});

			test("keeps dynamic assets gzipped and does not opt workers into ranges", async () => {
				const { outputDir, assetsDir } = await writeAssetBuild({
					binding: "ASSETS",
				});
				await writeFile(join(assetsDir, "clip.mp4"), "video");
				const result = await uploadToS3(
					outputDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
					{ assetsDir },
				);
				expect(result.success).toBe(true);
				const prefix = `sites/${testRepositoryId}/${testDeploymentId}`;
				const clip = sentCommands().find(
					({ input }) => input.Key === `${prefix}/assets/clip.mp4`,
				)?.input;
				expect(clip?.ContentEncoding).toBe("gzip");
				expect(gunzipSync(clip!.Body).toString()).toBe("video");
				expect(sentJson(`${prefix}/ploy-manifest.json`)).not.toHaveProperty(
					"assets.encoding",
				);
			});
		});

		test("should successfully upload test file to S3/R2", async () => {
			// Skip test if S3 credentials are not configured
			if (
				!process.env.S3_ACCESS_KEY_ID ||
				!process.env.S3_SECRET_ACCESS_KEY ||
				!process.env.S3_BUCKET
			) {
				console.log("Skipping S3 upload test - credentials not configured");
				return;
			}

			// Create test files
			const indexHtml = `<!DOCTYPE html>
<html>
<head><title>Test Page</title></head>
<body><h1>Test Upload</h1></body>
</html>`;

			const stylesCss = `body { margin: 0; padding: 20px; }`;

			await writeFile(join(testDir, "index.html"), indexHtml);
			await writeFile(join(testDir, "styles.css"), stylesCss);

			// Create a subdirectory with a file
			const assetsDir = join(testDir, "assets");
			await mkdir(assetsDir);
			await writeFile(join(assetsDir, "test.txt"), "Test content");

			// Upload to S3 as static build
			const result = await uploadToS3(
				testDir,
				testRepositoryId,
				testDeploymentId,
				"static",
			);

			// Verify upload result
			expect(result.success).toBe(true);
			// three assets, the asset index and the manifest
			expect(result.uploadedFiles).toBe(5);
			expect(result.baseUrl).toBeTruthy();
			expect(result.baseUrl).toContain(testRepositoryId);
			expect(result.baseUrl).toContain(testDeploymentId);
			expect(result.error).toBeUndefined();
		});

		test("should handle missing S3 bucket configuration", async () => {
			// Temporarily unset S3_BUCKET and set NODE_ENV to production to force S3 upload
			const originalBucket = process.env.S3_BUCKET;
			const originalNodeEnv = process.env.NODE_ENV;
			delete process.env.S3_BUCKET;
			process.env.NODE_ENV = "production";

			const result = await uploadToS3(
				testDir,
				testRepositoryId,
				testDeploymentId,
			);

			// Restore original values
			if (originalBucket) {
				process.env.S3_BUCKET = originalBucket;
			}
			if (originalNodeEnv) {
				process.env.NODE_ENV = originalNodeEnv;
			} else {
				delete process.env.NODE_ENV;
			}

			expect(result.success).toBe(false);
			expect(result.uploadedFiles).toBe(0);
			expect(result.error).toContain("S3_BUCKET");
		});

		test("should handle non-existent directory", async () => {
			const nonExistentDir = join(tmpdir(), "non-existent-dir");

			const result = await uploadToS3(
				nonExistentDir,
				testRepositoryId,
				testDeploymentId,
			);

			expect(result.success).toBe(false);
			expect(result.uploadedFiles).toBe(0);
			expect(result.error).toBeTruthy();
		});
	});
});
