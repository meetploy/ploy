import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { determineAgent } from "@vercel/detect-agent";

export const AGENT_RULES_START_MARKER = "<!-- BEGIN:ploy-agent-rules -->";
export const AGENT_RULES_END_MARKER = "<!-- END:ploy-agent-rules -->";

const CLAUDE_MD_CONTENT = "@AGENTS.md\n";

export type AgentFileStatus = "created" | "updated" | "unchanged" | "skipped";

export interface AgentFilesResult {
	agentsMd: AgentFileStatus;
	claudeMd: AgentFileStatus;
}

export interface EnsureAgentRulesOptions {
	enabled?: boolean;
	agentDetected?: boolean;
}

export interface AgentRulesProject {
	projectDir: string;
	enabled?: boolean;
}

function buildAgentRulesBlock(): string {
	return `${AGENT_RULES_START_MARKER}

# This is NOT the Ploy you know

This version may contain APIs, conventions, and project structure that differ from your training data. Read the relevant guide bundled with this CLI at \`node_modules/@meetploy/cli/dist/docs/\` before writing Ploy code. In workspaces, locate it by searching this project and its ancestor directories for that path because the CLI may be installed only at the workspace root. Heed deprecation notices.

This block is written and re-added by \`ploy dev\` — verify at \`node_modules/@meetploy/cli/dist/generate-agent-files.js\`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

${AGENT_RULES_END_MARKER}`;
}

function extractAgentRulesBlock(content: string): string | null {
	const start = content.indexOf(AGENT_RULES_START_MARKER);
	if (start === -1) {
		return null;
	}

	const end = content.indexOf(AGENT_RULES_END_MARKER, start);
	if (end === -1) {
		return null;
	}

	return content.slice(start, end + AGENT_RULES_END_MARKER.length);
}

function tryReadFile(filePath: string): string | null {
	try {
		return readFileSync(filePath, "utf-8");
	} catch {
		return null;
	}
}

function detectEol(content: string): "\n" | "\r\n" {
	return /\r\n/.test(content) ? "\r\n" : "\n";
}

function normalizeEol(content: string, eol: "\n" | "\r\n"): string {
	return content.replace(/\r?\n/g, eol);
}

function upsertAgentRulesBlock(existing: string, block: string): string {
	const eol = detectEol(existing);
	const normalizedBlock = normalizeEol(block, eol);
	const start = existing.indexOf(AGENT_RULES_START_MARKER);
	const end = existing.indexOf(AGENT_RULES_END_MARKER, start);

	if (start !== -1 && end !== -1) {
		return (
			existing.slice(0, start) +
			normalizedBlock +
			existing.slice(end + AGENT_RULES_END_MARKER.length)
		);
	}

	const separator =
		existing.length === 0 || /\r?\n$/.test(existing) ? eol : eol + eol;
	return existing + separator + normalizedBlock + eol;
}

function upsertFile(filePath: string, block: string): AgentFileStatus {
	const existing = readFileSync(filePath, "utf-8");
	const updated = upsertAgentRulesBlock(existing, block);
	if (updated === existing) {
		return "unchanged";
	}

	writeFileSync(filePath, updated, "utf-8");
	return "updated";
}

export function hasCurrentAgentRules(projectDir: string): boolean {
	const block = buildAgentRulesBlock();
	for (const file of ["AGENTS.md", "CLAUDE.md"]) {
		const content = tryReadFile(join(projectDir, file));
		if (!content) {
			continue;
		}

		const installed = extractAgentRulesBlock(content);
		if (installed !== null && normalizeEol(installed, "\n") === block) {
			return true;
		}
	}

	return false;
}

export function writeAgentFiles(projectDir: string): AgentFilesResult {
	const agentsMdPath = join(projectDir, "AGENTS.md");
	const claudeMdPath = join(projectDir, "CLAUDE.md");
	const block = buildAgentRulesBlock();
	const agentsMdExists = existsSync(agentsMdPath);
	const claudeMdExists = existsSync(claudeMdPath);
	const agentsMdHostsBlock =
		agentsMdExists &&
		(tryReadFile(agentsMdPath)?.includes(AGENT_RULES_START_MARKER) ?? false);
	const claudeMdHostsBlock =
		claudeMdExists &&
		(tryReadFile(claudeMdPath)?.includes(AGENT_RULES_START_MARKER) ?? false);

	if (agentsMdExists && (agentsMdHostsBlock || !claudeMdHostsBlock)) {
		return {
			agentsMd: upsertFile(agentsMdPath, block),
			claudeMd: "skipped",
		};
	}

	if (claudeMdExists) {
		return {
			agentsMd: "skipped",
			claudeMd: upsertFile(claudeMdPath, block),
		};
	}

	writeFileSync(agentsMdPath, block + "\n", "utf-8");
	writeFileSync(claudeMdPath, CLAUDE_MD_CONTENT, "utf-8");
	return { agentsMd: "created", claudeMd: "created" };
}

export async function isAiAgent(): Promise<boolean> {
	try {
		return (await determineAgent()).isAgent;
	} catch {
		return false;
	}
}

export async function ensureAgentRulesForDev(
	projectDir: string,
	options: EnsureAgentRulesOptions = {},
): Promise<AgentFilesResult | null> {
	if (options.enabled === false) {
		return null;
	}

	const agentDetected = options.agentDetected ?? (await isAiAgent());
	if (!agentDetected || hasCurrentAgentRules(projectDir)) {
		return null;
	}

	return writeAgentFiles(projectDir);
}

export async function ensureAgentRulesForProjects(
	projects: AgentRulesProject[],
): Promise<Array<AgentFilesResult | null>> {
	if (!projects.some((project) => project.enabled !== false)) {
		return projects.map(() => null);
	}

	const agentDetected = await isAiAgent();
	return await Promise.all(
		projects.map((project) =>
			ensureAgentRulesForDev(project.projectDir, {
				enabled: project.enabled,
				agentDetected,
			}),
		),
	);
}

export function getChangedAgentFiles(result: AgentFilesResult): string[] {
	const generated: string[] = [];
	if (result.agentsMd === "created" || result.agentsMd === "updated") {
		generated.push("AGENTS.md");
	}
	if (result.claudeMd === "created" || result.claudeMd === "updated") {
		generated.push("CLAUDE.md");
	}
	return generated;
}
