import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
	describeAiSdkProviderResult,
	ensureAiSdkProvider,
} from "./ai-sdk-provider.js";

describe("ensureAiSdkProvider", () => {
	const temporaryDirs: string[] = [];

	async function makeTempDir(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "ploy-ai-sdk-"));
		temporaryDirs.push(dir);
		return dir;
	}

	async function writeAiPackage(
		dir: string,
		pkg: Record<string, unknown>,
	): Promise<void> {
		const packageDir = join(dir, "node_modules", "ai");
		await mkdir(packageDir, { recursive: true });
		await writeFile(
			join(packageDir, "package.json"),
			JSON.stringify(pkg),
			"utf-8",
		);
	}

	/** An `ai` install that supports the default-provider hook. */
	async function writeSupportedAiPackage(dir: string): Promise<void> {
		await writeAiPackage(dir, {
			name: "ai",
			version: "6.0.49",
			dependencies: { "@ai-sdk/gateway": "3.0.22" },
		});
	}

	afterEach(async () => {
		await Promise.all(
			temporaryDirs.splice(0).map(async (dir) => {
				await rm(dir, { force: true, recursive: true });
			}),
		);
	});

	test("skips projects that do not depend on ai", async () => {
		const dir = await makeTempDir();

		const result = await ensureAiSdkProvider({ workingDir: dir });

		expect(result.outcome).toBe("no-ai-package");
		expect(describeAiSdkProviderResult(result)).toContain("does not depend on");
	});

	test("skips ai versions without the default-provider hook", async () => {
		const dir = await makeTempDir();
		await writeAiPackage(dir, { name: "ai", version: "4.3.16" });

		const result = await ensureAiSdkProvider({ workingDir: dir });

		expect(result.outcome).toBe("unsupported-ai-version");
		expect(result.aiVersion).toBe("4.3.16");
	});

	test("skips ai versions that no longer bundle the gateway provider", async () => {
		const dir = await makeTempDir();
		await writeAiPackage(dir, { name: "ai", version: "6.0.49" });

		const result = await ensureAiSdkProvider({ workingDir: dir });

		expect(result.outcome).toBe("unsupported-ai-version");
	});

	test("creates the provider module and an instrumentation entry", async () => {
		const dir = await makeTempDir();
		await writeSupportedAiPackage(dir);

		const result = await ensureAiSdkProvider({ workingDir: dir });

		expect(result.outcome).toBe("created");
		expect(result.directory).toBe(".");

		const provider = await readFile(join(dir, "ploy-ai-provider.js"), "utf-8");
		expect(provider).toContain('import { createGateway } from "ai"');
		expect(provider).toContain("globalThis.AI_SDK_DEFAULT_PROVIDER");

		const instrumentation = await readFile(
			join(dir, "instrumentation.js"),
			"utf-8",
		);
		expect(instrumentation).toContain('import "./ploy-ai-provider.js";');
		expect(instrumentation).toContain("export function register()");
	});

	test("writes into src when the app lives there", async () => {
		const dir = await makeTempDir();
		await writeSupportedAiPackage(dir);
		await mkdir(join(dir, "src", "app"), { recursive: true });

		const result = await ensureAiSdkProvider({ workingDir: dir });

		expect(result.outcome).toBe("created");
		expect(result.directory).toBe("src");
		await expect(
			readFile(join(dir, "src", "instrumentation.js"), "utf-8"),
		).resolves.toContain('import "./ploy-ai-provider.js";');
	});

	test("prefixes an existing instrumentation file instead of replacing it", async () => {
		const dir = await makeTempDir();
		await writeSupportedAiPackage(dir);
		await writeFile(
			join(dir, "instrumentation.ts"),
			'export function register() {\n\tconsole.log("mine");\n}\n',
			"utf-8",
		);

		const result = await ensureAiSdkProvider({ workingDir: dir });

		expect(result.outcome).toBe("merged");

		const instrumentation = await readFile(
			join(dir, "instrumentation.ts"),
			"utf-8",
		);
		expect(instrumentation).toContain('import "./ploy-ai-provider.js";');
		expect(instrumentation).toContain('console.log("mine")');
		expect(
			instrumentation.indexOf('import "./ploy-ai-provider.js";'),
		).toBeLessThan(instrumentation.indexOf("export function register"));
	});

	test("is idempotent across repeated builds", async () => {
		const dir = await makeTempDir();
		await writeSupportedAiPackage(dir);
		await writeFile(
			join(dir, "instrumentation.ts"),
			"export function register() {}\n",
			"utf-8",
		);

		await ensureAiSdkProvider({ workingDir: dir });
		const second = await ensureAiSdkProvider({ workingDir: dir });

		expect(second.outcome).toBe("unchanged");

		const instrumentation = await readFile(
			join(dir, "instrumentation.ts"),
			"utf-8",
		);
		expect(
			instrumentation.split('import "./ploy-ai-provider.js";'),
		).toHaveLength(2);
	});

	test("falls back to the install root in a monorepo", async () => {
		const root = await makeTempDir();
		const app = join(root, "apps", "web");
		await mkdir(app, { recursive: true });
		await writeSupportedAiPackage(root);

		const result = await ensureAiSdkProvider({
			workingDir: app,
			projectDir: root,
		});

		expect(result.outcome).toBe("created");
		await expect(
			readFile(join(app, "ploy-ai-provider.js"), "utf-8"),
		).resolves.toContain("createGateway");
	});
});
