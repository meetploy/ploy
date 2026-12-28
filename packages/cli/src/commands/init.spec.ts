import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createProgram } from "@/program.js";

import {
	listTemplates,
	nextSteps,
	resolveTemplatesDir,
	scaffoldProject,
	toPackageName,
	createInitCommand,
} from "./init.js";

describe("ploy init", () => {
	let workDir: string;
	const templatesDir = resolveTemplatesDir();

	beforeEach(() => {
		workDir = mkdtempSync(join(tmpdir(), "ploy-init-"));
	});

	afterEach(() => {
		rmSync(workDir, { recursive: true, force: true });
	});

	it("is registered on the program", () => {
		const program = createProgram();
		expect(program.commands.map((c) => c.name())).toContain("init");
	});

	it("lists every bundled template with its README title", () => {
		expect(listTemplates(templatesDir)).toEqual([
			{ name: "nextjs", title: "Next.js App" },
			{ name: "nextjs-auth", title: "Next.js App with Ploy Auth" },
			{ name: "worker", title: "Ploy Worker" },
		]);
	});

	it("scaffolds the worker template and names the package after the directory", () => {
		const targetDir = join(workDir, "My Worker");
		const result = scaffoldProject({
			templatesDir,
			template: "worker",
			targetDir,
		});

		expect(result.projectName).toBe("my-worker");
		expect(result.files).toEqual(
			expect.arrayContaining([
				".gitignore",
				"README.md",
				"package.json",
				"ploy.yaml",
				"src/index.ts",
				"tsconfig.json",
			]),
		);
		expect(result.files).not.toContain("pnpm-lock.yaml");
		expect(existsSync(join(targetDir, "pnpm-lock.yaml"))).toBe(false);

		const pkg = JSON.parse(
			readFileSync(join(targetDir, "package.json"), "utf-8"),
		) as { name: string; scripts: Record<string, string> };
		expect(pkg.name).toBe("my-worker");
		expect(pkg.scripts).toMatchObject({
			dev: "ploy dev",
			build: "ploy build",
			types: "ploy types",
		});
		expect(readFileSync(join(targetDir, "ploy.yaml"), "utf-8")).toContain(
			"kind: dynamic",
		);
		expect(readFileSync(join(targetDir, ".gitignore"), "utf-8")).toContain(
			".ploy",
		);
		expect(nextSteps(result, workDir)).toEqual([
			'cd "My Worker"',
			"pnpm install",
			"pnpm types",
			"pnpm dev",
		]);
	});

	it("gives Next.js templates a Next.js build script", () => {
		for (const template of ["nextjs", "nextjs-auth"]) {
			const targetDir = join(workDir, template);
			const result = scaffoldProject({ templatesDir, template, targetDir });
			const pkg = JSON.parse(
				readFileSync(join(targetDir, "package.json"), "utf-8"),
			) as { scripts: Record<string, string> };

			expect(pkg.scripts).toEqual({
				build: "next build",
				dev: "ploy dev",
				start: "next start",
			});
			expect(result.files).toContain("app/page.tsx");
			expect(nextSteps(result, targetDir)).toEqual([
				"pnpm install",
				"pnpm dev",
			]);
		}
	});

	it("only references published dependency versions", () => {
		for (const { name } of listTemplates(templatesDir)) {
			const pkg = JSON.parse(
				readFileSync(join(templatesDir, name, "package.json"), "utf-8"),
			) as {
				dependencies?: Record<string, string>;
				devDependencies?: Record<string, string>;
			};
			const versions = Object.values({
				...pkg.dependencies,
				...pkg.devDependencies,
			});

			expect(versions.length).toBeGreaterThan(0);
			for (const version of versions) {
				expect(version).not.toMatch(/^(workspace|link|file|catalog):/);
			}
		}
	});

	it("restores .gitignore files stored as gitignore in the published package", () => {
		const packed = join(workDir, "templates");
		mkdirSync(join(packed, "worker"), { recursive: true });
		writeFileSync(join(packed, "worker", "ploy.yaml"), "kind: dynamic\n");
		writeFileSync(join(packed, "worker", "gitignore"), "node_modules\n");

		const targetDir = join(workDir, "app");
		const result = scaffoldProject({
			templatesDir: packed,
			template: "worker",
			targetDir,
		});

		expect(result.files).toEqual([".gitignore", "ploy.yaml"]);
		expect(readFileSync(join(targetDir, ".gitignore"), "utf-8")).toBe(
			"node_modules\n",
		);
	});

	it("refuses a non-empty directory unless forced", () => {
		const targetDir = join(workDir, "existing");
		mkdirSync(targetDir);
		writeFileSync(join(targetDir, "notes.txt"), "keep me");

		expect(() =>
			scaffoldProject({ templatesDir, template: "worker", targetDir }),
		).toThrow(/is not empty/);
		expect(existsSync(join(targetDir, "ploy.yaml"))).toBe(false);

		scaffoldProject({
			templatesDir,
			template: "worker",
			targetDir,
			force: true,
		});
		expect(existsSync(join(targetDir, "ploy.yaml"))).toBe(true);
		expect(readFileSync(join(targetDir, "notes.txt"), "utf-8")).toBe("keep me");
	});

	it("allows a directory that only holds a git repository", () => {
		const targetDir = join(workDir, "repo");
		mkdirSync(join(targetDir, ".git"), { recursive: true });

		const result = scaffoldProject({
			templatesDir,
			template: "worker",
			targetDir,
		});
		expect(result.files).toContain("ploy.yaml");
	});

	it("rejects unknown templates with the available names", () => {
		expect(() =>
			scaffoldProject({
				templatesDir,
				template: "rails",
				targetDir: join(workDir, "app"),
			}),
		).toThrow(
			'Unknown template "rails". Available templates: nextjs, nextjs-auth, worker',
		);
	});

	it("rejects template names that could escape the templates directory", async () => {
		const init = createInitCommand()
			.exitOverride()
			.configureOutput({ writeErr: () => undefined });

		await expect(
			init.parseAsync([join(workDir, "app"), "-t", "../worker"], {
				from: "user",
			}),
		).rejects.toMatchObject({ code: "commander.invalidArgument" });
		expect(existsSync(join(workDir, "app"))).toBe(false);
	});

	it("reports a non-empty target as a command error, not a crash", async () => {
		const targetDir = join(workDir, "existing");
		mkdirSync(targetDir);
		writeFileSync(join(targetDir, "notes.txt"), "keep me");
		let message = "";
		const init = createInitCommand()
			.exitOverride()
			.configureOutput({
				writeErr: (text) => {
					message += text;
				},
			});

		await expect(
			init.parseAsync([targetDir], { from: "user" }),
		).rejects.toMatchObject({ code: "commander.error", exitCode: 1 });
		expect(message).toContain("is not empty");
	});

	it("derives valid npm package names", () => {
		expect(toPackageName("My App")).toBe("my-app");
		expect(toPackageName("_private")).toBe("private");
		expect(toPackageName("..")).toBe("ploy-app");
		expect(toPackageName("hello@world!!")).toBe("hello-world");
	});
});
