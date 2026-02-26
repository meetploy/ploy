import { listAllToolNames } from "@/tools.js";
import { deleteWorkspace, loadWorkspace, saveWorkspace } from "@/workspace.js";

import type {
	AgentCommands,
	AgentConfig,
	McpServerTool,
	StateManager,
} from "@/types.js";

export function createCommands(
	config: AgentConfig,
	state: StateManager,
): AgentCommands {
	return {
		async reset(userId: string, _chatId: string): Promise<string> {
			await deleteWorkspace(state, userId);
			return "Context cleared. Starting fresh.";
		},

		async debug(userId: string, _chatId: string): Promise<string> {
			const workspace = await loadWorkspace(state, userId);
			if (!workspace) {
				return "No workspace found. Send a message first.";
			}

			workspace.debugMode = !workspace.debugMode;
			await saveWorkspace(state, workspace);

			return workspace.debugMode
				? "Debug mode enabled. You'll see internal processing details."
				: "Debug mode disabled.";
		},

		async installMcp(
			userId: string,
			chatId: string,
			url: string,
		): Promise<string> {
			if (!url) {
				return "Usage: /install <mcp-server-url>";
			}

			const workspace = await loadWorkspace(state, userId);
			if (!workspace) {
				return "No workspace found. Send a message first.";
			}

			// Fetch the MCP server manifest
			let manifest: { name: string; tools: McpServerTool[] };
			try {
				const response = await fetch(`${url}/manifest`);
				if (!response.ok) {
					return `Failed to fetch MCP manifest: ${String(response.status)}`;
				}
				manifest = (await response.json()) as {
					name: string;
					tools: McpServerTool[];
				};
			} catch (err) {
				return `Failed to connect to MCP server: ${err instanceof Error ? err.message : String(err)}`;
			}

			// Check if already installed
			const existing = workspace.mcpServers.find(
				(s) => s.name === manifest.name,
			);
			if (existing) {
				existing.url = url;
				existing.tools = manifest.tools;
			} else {
				workspace.mcpServers.push({
					name: manifest.name,
					url,
					tools: manifest.tools,
				});
			}

			await saveWorkspace(state, workspace);

			const toolNames = manifest.tools.map((t) => t.name).join(", ");
			return `Installed MCP server "${manifest.name}" with tools: ${toolNames}`;
		},

		async uninstallMcp(userId: string, name: string): Promise<string> {
			if (!name) {
				return "Usage: /uninstall <server-name>";
			}

			const workspace = await loadWorkspace(state, userId);
			if (!workspace) {
				return "No workspace found. Send a message first.";
			}

			const idx = workspace.mcpServers.findIndex((s) => s.name === name);
			if (idx === -1) {
				return `MCP server "${name}" not found.`;
			}

			workspace.mcpServers.splice(idx, 1);
			await saveWorkspace(state, workspace);

			return `Uninstalled MCP server "${name}".`;
		},

		async listTools(userId: string): Promise<string> {
			const workspace = await loadWorkspace(state, userId);
			const mcpServers = workspace?.mcpServers ?? [];
			const features = config.features ?? {};
			const names = listAllToolNames(config, features, mcpServers);

			if (names.length === 0) {
				return "No tools available.";
			}

			return `Available tools:\n${names.map((n) => `- ${n}`).join("\n")}`;
		},
	};
}
