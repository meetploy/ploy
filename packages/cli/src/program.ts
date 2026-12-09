import { Command } from "commander";

import { createApiCommand } from "./commands/api/index.js";
import { createAuthCommand } from "./commands/auth/index.js";
import { createBuildCommand } from "./commands/build.js";
import { createDevCommand } from "./commands/dev.js";
import { createGitCommand } from "./commands/git.js";
import { createInitCommand } from "./commands/init.js";
import { createPushCommand } from "./commands/push.js";
import { createTypesCommand } from "./commands/types.js";
import { createViteCommand } from "./commands/vite.js";

/**
 * pnpm/npm run scripts forward extra args as e.g. `ploy dev -- --port 3000`.
 * Commander would treat everything after the bare `--` as positional
 * operands, but the legacy parser ignored the separator — keep accepting it
 * by dropping the first one before parsing.
 */
export function stripArgsSeparator(argv: string[]): string[] {
	const index = argv.indexOf("--");
	if (index === -1) {
		return argv;
	}
	return [...argv.slice(0, index), ...argv.slice(index + 1)];
}

export function createProgram(): Command {
	return (
		new Command("ploy")
			.description("Build, run, and deploy Ploy projects")
			// Required so the vite command can pass options through to vite
			.enablePositionalOptions()
			.addCommand(createApiCommand())
			.addCommand(createAuthCommand())
			.addCommand(createBuildCommand())
			.addCommand(createDevCommand())
			.addCommand(createGitCommand())
			.addCommand(createInitCommand())
			.addCommand(createPushCommand())
			.addCommand(createViteCommand())
			.addCommand(createTypesCommand())
	);
}
