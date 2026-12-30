import { describe, expect, it } from "vitest";

import {
	filterCustomDomains,
	findMigrationBlocker,
	mapBuildSettings,
	mapVercelFramework,
	planEnvironmentVariables,
	resolveEnvValues,
} from "./vercel-migration.js";

import type { VercelEnv, VercelProject } from "@/lib/vercel.js";

function env(overrides: Partial<VercelEnv> & { key: string }): VercelEnv {
	return {
		id: overrides.key,
		value: "value",
		type: "encrypted",
		target: ["production"],
		gitBranch: null,
		...overrides,
	};
}

function project(overrides: Partial<VercelProject> = {}): VercelProject {
	return {
		id: "prj_1",
		name: "portfolio",
		framework: "nextjs",
		buildCommand: null,
		installCommand: null,
		devCommand: null,
		outputDirectory: null,
		rootDirectory: null,
		nodeVersion: null,
		link: null,
		updatedAt: null,
		...overrides,
	};
}

describe("mapVercelFramework", () => {
	it("maps Next.js to a dynamic Ploy project", () => {
		const mapping = mapVercelFramework("nextjs");

		expect(mapping.kind).toBe("dynamic");
		expect(mapping.support).toBe("dynamic");
		expect(mapping.note).toBeNull();
	});

	it("maps static site generators to static projects", () => {
		const mapping = mapVercelFramework("astro");

		expect(mapping.kind).toBe("static");
		expect(mapping.support).toBe("static");
		expect(mapping.label).toBe("Astro");
	});

	it("flags frameworks Ploy cannot server-render yet", () => {
		const mapping = mapVercelFramework("sveltekit");

		expect(mapping.support).toBe("unsupported");
		expect(mapping.note).toContain("SvelteKit");
	});

	it("falls back to static for unknown frameworks", () => {
		const mapping = mapVercelFramework("some-new-framework");

		expect(mapping.kind).toBe("static");
		expect(mapping.support).toBe("static");
		expect(mapping.note).toContain("some-new-framework");
	});

	it("handles projects with no framework set", () => {
		expect(mapVercelFramework(null).kind).toBe("static");
	});
});

describe("findMigrationBlocker", () => {
	it("allows GitHub-linked projects", () => {
		expect(
			findMigrationBlocker({
				type: "github",
				org: "smakosh",
				repo: "next-portfolio-dev",
				repoId: 1,
				productionBranch: "main",
			}),
		).toBeNull();
	});

	it("blocks projects with no git link", () => {
		expect(findMigrationBlocker(null)?.code).toBe("no-git-link");
	});

	it("blocks non-GitHub providers", () => {
		const blocker = findMigrationBlocker({
			type: "gitlab",
			org: "acme",
			repo: "site",
			repoId: null,
			productionBranch: null,
		});

		expect(blocker?.code).toBe("not-github");
		expect(blocker?.message).toContain("gitlab");
	});
});

describe("planEnvironmentVariables", () => {
	it("marks production variables as eligible", () => {
		const plan = planEnvironmentVariables([env({ key: "API_URL" })], "main");

		expect(plan.eligible.map((entry) => entry.key)).toEqual(["API_URL"]);
		expect(plan.skipped).toEqual([]);
	});

	it("skips names that Ploy sets itself", () => {
		const plan = planEnvironmentVariables(
			[env({ key: "PLOY_CONFIG_VERSIONS" })],
			"main",
		);

		expect(plan.eligible).toEqual([]);
		expect(plan.skipped[0].reason).toBe("Set by Ploy");
	});

	it("skips preview-only and development-only variables", () => {
		const plan = planEnvironmentVariables(
			[env({ key: "DEBUG", target: ["preview", "development"] })],
			"main",
		);

		expect(plan.eligible).toEqual([]);
		expect(plan.skipped[0].reason).toContain("Not a production variable");
	});

	it("skips Vercel system and Vercel-prefixed variables", () => {
		const plan = planEnvironmentVariables(
			[
				env({ key: "VERCEL_URL", type: "system" }),
				env({ key: "NEXT_PUBLIC_VERCEL_ENV" }),
			],
			"main",
		);

		expect(plan.eligible).toEqual([]);
		expect(plan.skipped).toHaveLength(2);
	});

	it("reports sensitive variables, whose values Vercel never returns", () => {
		const plan = planEnvironmentVariables(
			[env({ key: "STRIPE_SECRET_KEY", type: "sensitive", value: null })],
			"main",
		);

		expect(plan.eligible).toEqual([]);
		expect(plan.skipped[0].reason).toContain("Sensitive");
	});

	it("keeps variables scoped to the production branch", () => {
		const plan = planEnvironmentVariables(
			[
				env({ key: "ON_MAIN", gitBranch: "main" }),
				env({ key: "ON_STAGING", gitBranch: "staging" }),
			],
			"main",
		);

		expect(plan.eligible.map((entry) => entry.key)).toEqual(["ON_MAIN"]);
		expect(plan.skipped[0].reason).toContain("staging");
	});

	it("keeps the first entry when a key appears twice", () => {
		const plan = planEnvironmentVariables(
			[env({ key: "TOKEN", id: "first" }), env({ key: "TOKEN", id: "second" })],
			"main",
		);

		expect(plan.eligible.map((entry) => entry.id)).toEqual(["first"]);
		expect(plan.skipped[0].reason).toContain("Duplicate");
	});

	it("skips keys that are not valid shell variable names", () => {
		const plan = planEnvironmentVariables([env({ key: "my-key" })], "main");

		expect(plan.eligible).toEqual([]);
		expect(plan.skipped[0].reason).toBe("Unsupported variable name");
	});
});

describe("resolveEnvValues", () => {
	it("imports the decrypted value read for each variable", async () => {
		const resolved = await resolveEnvValues(
			[env({ key: "API_URL" }), env({ key: "TOKEN" })],
			(entry) => Promise.resolve(`decrypted-${entry.key}`),
		);

		expect(resolved.importable).toEqual([
			{ key: "API_URL", value: "decrypted-API_URL" },
			{ key: "TOKEN", value: "decrypted-TOKEN" },
		]);
		expect(resolved.skipped).toEqual([]);
	});

	it("never imports a value Vercel refused to decrypt", async () => {
		const resolved = await resolveEnvValues([env({ key: "SECRET" })], () =>
			Promise.resolve(null),
		);

		expect(resolved.importable).toEqual([]);
		expect(resolved.skipped[0]).toEqual({
			key: "SECRET",
			reason: expect.stringContaining("Sensitive") as string,
		});
	});

	it("reports a failed read instead of failing the whole migration", async () => {
		const resolved = await resolveEnvValues(
			[env({ key: "OK" }), env({ key: "BROKEN" })],
			(entry) =>
				entry.key === "BROKEN"
					? Promise.reject(new Error("429"))
					: Promise.resolve("fine"),
		);

		expect(resolved.importable).toEqual([{ key: "OK", value: "fine" }]);
		expect(resolved.skipped.map((entry) => entry.key)).toEqual(["BROKEN"]);
	});

	it("preserves order when more variables than the concurrency limit", async () => {
		const keys = Array.from(
			{ length: 12 },
			(_, index) => `KEY_${String(index)}`,
		);
		const resolved = await resolveEnvValues(
			keys.map((key) => env({ key })),
			(entry) => Promise.resolve(entry.key.toLowerCase()),
		);

		expect(resolved.importable.map((entry) => entry.key)).toEqual(keys);
	});
});

describe("mapBuildSettings", () => {
	it("normalizes Vercel directories to repo-relative paths", () => {
		const settings = mapBuildSettings(
			project({
				rootDirectory: "./apps/web/",
				outputDirectory: "dist/",
				buildCommand: "  pnpm build  ",
			}),
		);

		expect(settings).toEqual({
			baseDirectory: "apps/web",
			buildCommand: "pnpm build",
			outputDirectory: "dist",
		});
	});

	it("treats the repository root as no base directory", () => {
		const settings = mapBuildSettings(project({ rootDirectory: "." }));

		expect(settings.baseDirectory).toBeNull();
	});

	it("leaves unset settings null so Ploy's defaults apply", () => {
		expect(mapBuildSettings(project())).toEqual({
			baseDirectory: null,
			buildCommand: null,
			outputDirectory: null,
		});
	});
});

describe("filterCustomDomains", () => {
	it("drops Vercel preview hostnames", () => {
		expect(
			filterCustomDomains([
				{ name: "portfolio.vercel.app" },
				{ name: "smakosh.com" },
			]),
		).toEqual(["smakosh.com"]);
	});
});
