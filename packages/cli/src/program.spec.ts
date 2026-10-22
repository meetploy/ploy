import { describe, expect, it, vi } from "vitest";

import { createDevCommand, type DevCommandOptions } from "./commands/dev.js";
import { createViteCommand } from "./commands/vite.js";
import { createProgram, stripArgsSeparator } from "./program.js";

describe("program", () => {
	it("lists all top-level commands in help", () => {
		const program = createProgram();
		const help = program.helpInformation();

		for (const command of ["api", "auth", "build", "dev", "vite", "types"]) {
			expect(help).toContain(command);
		}
	});

	it("errors on unknown commands with exit code 1", async () => {
		const program = createProgram()
			.exitOverride()
			.configureOutput({ writeErr: () => undefined });

		await expect(
			program.parseAsync(["bogus"], { from: "user" }),
		).rejects.toMatchObject({
			code: "commander.unknownCommand",
			exitCode: 1,
		});
	});

	it("drops the args separator forwarded by pnpm/npm run scripts", () => {
		expect(
			stripArgsSeparator(["node", "ploy", "dev", "--", "--port", "3000"]),
		).toEqual(["node", "ploy", "dev", "--port", "3000"]);
		expect(stripArgsSeparator(["node", "ploy", "dev"])).toEqual([
			"node",
			"ploy",
			"dev",
		]);
	});

	it("registers api subcommand aliases", () => {
		const program = createProgram();
		const api = program.commands.find((c) => c.name() === "api");

		expect(api).toBeDefined();
		const aliases = Object.fromEntries(
			(api?.commands ?? []).map((c) => [c.name(), c.aliases()]),
		);
		expect(aliases.org).toEqual(["orgs", "organization", "organizations"]);
		expect(aliases.project).toEqual(["projects"]);
		expect(aliases.deployment).toEqual(["deploy"]);
		expect(aliases.logs).toEqual(["log"]);
		expect(aliases.db).toEqual(["database"]);
	});
});

describe("dev command parsing", () => {
	async function parseDev(args: string[]): Promise<DevCommandOptions> {
		let captured: DevCommandOptions | undefined;
		const dev = createDevCommand();
		dev.action((options: DevCommandOptions) => {
			captured = options;
		});
		await dev.parseAsync(args, { from: "user" });
		if (!captured) {
			throw new Error("dev action was not invoked");
		}
		return captured;
	}

	it("treats -h as --host, not help", async () => {
		const options = await parseDev(["-h", "0.0.0.0"]);
		expect(options.host).toBe("0.0.0.0");
	});

	it("parses port, config, verbose and dashboard port", async () => {
		const options = await parseDev([
			"-p",
			"4000",
			"-c",
			"custom.yaml",
			"-v",
			"--dashboard-port",
			"5000",
		]);
		expect(options.port).toBe(4000);
		expect(options.config).toBe("custom.yaml");
		expect(options.verbose).toBe(true);
		expect(options.dashboardPort).toBe(5000);
	});

	it("defaults watch to true and supports --no-watch", async () => {
		expect((await parseDev([])).watch).toBe(true);
		expect((await parseDev(["--no-watch"])).watch).toBe(false);
	});

	it("splits --project on commas, supporting the equals form", async () => {
		const options = await parseDev(["--project=web, api ,"]);
		expect(options.project).toEqual(["web", "api"]);
	});
});

describe("vite command parsing", () => {
	async function parseVite(
		args: string[],
	): Promise<{ mode: string; viteArgs: string[]; ployConfig?: string }> {
		let captured:
			| { mode: string; viteArgs: string[]; ployConfig?: string }
			| undefined;
		const vite = createViteCommand();
		vite.action(
			(mode: string, viteArgs: string[], options: { ployConfig?: string }) => {
				captured = { mode, viteArgs, ployConfig: options.ployConfig };
			},
		);
		await vite.parseAsync(args, { from: "user" });
		if (!captured) {
			throw new Error("vite action was not invoked");
		}
		return captured;
	}

	it("passes unknown options through to vite", async () => {
		const result = await parseVite(["dev", "--port", "3000", "--force"]);
		expect(result.mode).toBe("dev");
		expect(result.viteArgs).toEqual(["--port", "3000", "--force"]);
	});

	it("extracts --ploy-config before the mode", async () => {
		const result = await parseVite(["--ploy-config", "custom.yaml", "build"]);
		expect(result.mode).toBe("build");
		expect(result.ployConfig).toBe("custom.yaml");
		expect(result.viteArgs).toEqual([]);
	});

	it("rejects unknown modes", async () => {
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const exit = vi.spyOn(process, "exit").mockImplementation(((
			code?: number,
		) => {
			throw new Error(`process.exit(${String(code)})`);
		}) as never);

		const vite = createViteCommand();
		await expect(vite.parseAsync(["serve"], { from: "user" })).rejects.toThrow(
			"process.exit(1)",
		);
		expect(consoleError).toHaveBeenCalledWith(
			"Usage: ploy vite <build|dev> [options]",
		);

		consoleError.mockRestore();
		exit.mockRestore();
	});
});
