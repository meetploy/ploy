import { mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { modifyNextConfigForStandalone, resolveInstallDir } from "./build.js";

describe("resolveInstallDir", () => {
	let repoDir: string;
	let workingDir: string;

	beforeEach(async () => {
		repoDir = join(tmpdir(), `build-install-dir-${String(Date.now())}`);
		workingDir = join(repoDir, "apps", "web");
		await mkdir(workingDir, { recursive: true });
		await writeFile(join(repoDir, "pnpm-lock.yaml"), "");
	});

	afterEach(async () => {
		await rm(repoDir, { recursive: true, force: true });
	});

	test("installs from the repo root for a detected workspace app without a lockfile", async () => {
		await expect(
			resolveInstallDir({
				repoDir,
				workingDir,
				isMonorepo: false,
				detectedMonorepo: true,
			}),
		).resolves.toBe(repoDir);
	});

	test("installs in place when the app directory has its own lockfile", async () => {
		await writeFile(join(workingDir, "package-lock.json"), "");
		await expect(
			resolveInstallDir({
				repoDir,
				workingDir,
				isMonorepo: false,
				detectedMonorepo: true,
			}),
		).resolves.toBe(workingDir);
	});

	test("installs in place when no workspace is detected", async () => {
		await expect(
			resolveInstallDir({
				repoDir,
				workingDir,
				isMonorepo: false,
				detectedMonorepo: false,
			}),
		).resolves.toBe(workingDir);
	});

	test("installs in place when the repo root has no lockfile either", async () => {
		await rm(join(repoDir, "pnpm-lock.yaml"));
		await expect(
			resolveInstallDir({
				repoDir,
				workingDir,
				isMonorepo: false,
				detectedMonorepo: true,
			}),
		).resolves.toBe(workingDir);
	});

	test("prefers the configured install base and monorepo setting", async () => {
		await writeFile(join(workingDir, "package-lock.json"), "");
		await expect(
			resolveInstallDir({
				repoDir,
				workingDir,
				installBase: "apps",
				isMonorepo: true,
				detectedMonorepo: true,
			}),
		).resolves.toBe(join(repoDir, "apps"));
		await expect(
			resolveInstallDir({
				repoDir,
				workingDir,
				isMonorepo: true,
				detectedMonorepo: false,
			}),
		).resolves.toBe(repoDir);
	});
});

describe("modifyNextConfigForStandalone", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `build-dynamic-test-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	test("should add output: 'standalone' to basic next.config.ts", async () => {
		const configContent = `import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
};

export default nextConfig;
`;

		const configPath = join(testDir, "next.config.ts");
		await writeFile(configPath, configContent, "utf-8");

		await modifyNextConfigForStandalone(testDir, "next.config.ts");

		const modifiedContent = await readFile(configPath, "utf-8");
		expect(modifiedContent).toMatchInlineSnapshot(`
			"import type { NextConfig } from "next";

			const nextConfig: NextConfig = {
			  output: 'standalone',
			  /* config options here */
			};

			export default nextConfig;
			"
		`);
	});

	test("should add output: 'standalone' to config with export default syntax", async () => {
		const configContent = `/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
};

export default nextConfig;
`;

		const configPath = join(testDir, "next.config.js");
		await writeFile(configPath, configContent, "utf-8");

		await modifyNextConfigForStandalone(testDir, "next.config.js");

		const modifiedContent = await readFile(configPath, "utf-8");
		expect(modifiedContent).toMatchInlineSnapshot(`
			"/** @type {import('next').NextConfig} */
			const nextConfig = {
			  output: 'standalone',
			  reactStrictMode: true,
			};

			export default nextConfig;
			"
		`);
	});

	test("should add output: 'standalone' to inline export default", async () => {
		const configContent = `/** @type {import('next').NextConfig} */
export default {
  reactStrictMode: true,
  images: {
    domains: ['example.com'],
  },
};
`;

		const configPath = join(testDir, "next.config.mjs");
		await writeFile(configPath, configContent, "utf-8");

		await modifyNextConfigForStandalone(testDir, "next.config.mjs");

		const modifiedContent = await readFile(configPath, "utf-8");
		expect(modifiedContent).toMatchInlineSnapshot(`
			"/** @type {import('next').NextConfig} */
			export default {
			  output: 'standalone',
			  reactStrictMode: true,
			  images: {
			    domains: ['example.com'],
			  },
			};
			"
		`);
	});

	test("should replace existing output setting with 'standalone'", async () => {
		const configContent = `import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "export",
  reactStrictMode: true,
};

export default nextConfig;
`;

		const configPath = join(testDir, "next.config.ts");
		await writeFile(configPath, configContent, "utf-8");

		await modifyNextConfigForStandalone(testDir, "next.config.ts");

		const modifiedContent = await readFile(configPath, "utf-8");
		expect(modifiedContent).toMatchInlineSnapshot(`
			"import type { NextConfig } from "next";

			const nextConfig: NextConfig = {
			  output: 'standalone',
			  reactStrictMode: true,
			};

			export default nextConfig;
			"
		`);
	});

	test("should replace output: 'export' with output: 'standalone'", async () => {
		const configContent = `const nextConfig = {
  output: 'export',
  distDir: 'build',
};

export default nextConfig;
`;

		const configPath = join(testDir, "next.config.js");
		await writeFile(configPath, configContent, "utf-8");

		await modifyNextConfigForStandalone(testDir, "next.config.js");

		const modifiedContent = await readFile(configPath, "utf-8");
		expect(modifiedContent).toMatchInlineSnapshot(`
			"const nextConfig = {
			  output: 'standalone',
			  distDir: 'build',
			};

			export default nextConfig;
			"
		`);
	});

	test("should handle config with defineNextConfig", async () => {
		const configContent = `import { defineNextConfig } from "next";

export default defineNextConfig({
  reactStrictMode: true,
  swcMinify: true,
});
`;

		const configPath = join(testDir, "next.config.ts");
		await writeFile(configPath, configContent, "utf-8");

		await modifyNextConfigForStandalone(testDir, "next.config.ts");

		const modifiedContent = await readFile(configPath, "utf-8");
		expect(modifiedContent).toMatchInlineSnapshot(`
			"import { defineNextConfig } from "next";

			export default defineNextConfig({
			  output: 'standalone',
			  reactStrictMode: true,
			  swcMinify: true,
			});
			"
		`);
	});

	test("should handle config with multiple existing options", async () => {
		const configContent = `import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  swcMinify: true,
  images: {
    domains: ['example.com'],
  },
  experimental: {
    serverActions: true,
  },
};

export default nextConfig;
`;

		const configPath = join(testDir, "next.config.ts");
		await writeFile(configPath, configContent, "utf-8");

		await modifyNextConfigForStandalone(testDir, "next.config.ts");

		const modifiedContent = await readFile(configPath, "utf-8");
		expect(modifiedContent).toMatchInlineSnapshot(`
			"import type { NextConfig } from "next";

			const nextConfig: NextConfig = {
			  output: 'standalone',
			  reactStrictMode: true,
			  swcMinify: true,
			  images: {
			    domains: ['example.com'],
			  },
			  experimental: {
			    serverActions: true,
			  },
			};

			export default nextConfig;
			"
		`);
	});

	test("should replace double-quoted output with single-quoted standalone", async () => {
		const configContent = `const nextConfig = {
  output: "export",
  reactStrictMode: true,
};

export default nextConfig;
`;

		const configPath = join(testDir, "next.config.js");
		await writeFile(configPath, configContent, "utf-8");

		await modifyNextConfigForStandalone(testDir, "next.config.js");

		const modifiedContent = await readFile(configPath, "utf-8");
		expect(modifiedContent).toMatchInlineSnapshot(`
			"const nextConfig = {
			  output: 'standalone',
			  reactStrictMode: true,
			};

			export default nextConfig;
			"
		`);
	});

	test("should handle empty config object", async () => {
		const configContent = `const nextConfig = {};

export default nextConfig;
`;

		const configPath = join(testDir, "next.config.js");
		await writeFile(configPath, configContent, "utf-8");

		await modifyNextConfigForStandalone(testDir, "next.config.js");

		const modifiedContent = await readFile(configPath, "utf-8");
		expect(modifiedContent).toMatchInlineSnapshot(`
			"const nextConfig = {
			  output: 'standalone',
			};

			export default nextConfig;
			"
		`);
	});

	test("should throw error for non-existent config file", async () => {
		await expect(
			modifyNextConfigForStandalone(testDir, "non-existent.config.ts"),
		).rejects.toThrow();
	});
});
