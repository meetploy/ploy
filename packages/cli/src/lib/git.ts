import { spawn } from "node:child_process";

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * Runs git. Output is captured (not streamed) unless `inherit` is set, so a
 * credentialed URL in an error message never reaches the terminal unredacted.
 */
export function runGit(
	args: string[],
	options: { cwd?: string; inherit?: boolean } = {},
): Promise<GitResult> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {
			cwd: options.cwd,
			stdio: options.inherit
				? ["inherit", "inherit", "pipe"]
				: ["ignore", "pipe", "pipe"],
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("error", (error) => {
			reject(new Error(`Failed to run git: ${error.message}`));
		});
		child.on("close", (code) => {
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
}

export async function getCurrentBranch(cwd?: string): Promise<string | null> {
	const result = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
	const branch = result.stdout.trim();
	return result.code === 0 && branch && branch !== "HEAD" ? branch : null;
}

export async function hasRemote(name: string, cwd?: string): Promise<boolean> {
	const result = await runGit(["remote"], { cwd });
	return result.stdout.split("\n").some((remote) => remote.trim() === name);
}
