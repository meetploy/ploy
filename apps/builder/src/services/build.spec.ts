import { mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { modifyNextConfigForStandalone } from "./build.js";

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
