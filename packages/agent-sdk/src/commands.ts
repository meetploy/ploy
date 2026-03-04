import { listAllToolNames } from "@/tools.js";
import { deleteWorkspace, loadWorkspace, saveWorkspace } from "@/workspace.js";

import type { Logger } from "@/logger.js";
import type {
	AgentCommands,
	AgentConfig,
	McpServerTool,
	StateManager,
} from "@/types.js";

export function createCommands(
	config: AgentConfig,
	state: StateManager,
	log: Logger,
): AgentCommands {
	return {
		async reset(userId: string, _chatId: string): Promise<string> {
			log.debug("command: reset", { userId });
			await deleteWorkspace(state, userId);
			return "Context cleared. Starting fresh.";
		},

		async debug(userId: string, _chatId: string): Promise<string> {
			log.debug("command: debug toggle", { userId });
			const workspace = await loadWorkspace(state, userId);
			if (!workspace) {
				log.debug("debug toggle: no workspace found", { userId });
				return "No workspace found. Send a message first.";
			}

			workspace.debugMode = !workspace.debugMode;
			await saveWorkspace(state, workspace);
			log.debug("debug mode toggled", {
				userId,
				debugMode: workspace.debugMode,
			});

			return workspace.debugMode
				? "Debug mode enabled. You'll see internal processing details."
				: "Debug mode disabled.";
		},

		async installMcp(
			userId: string,
			chatId: string,
			url: string,
		): Promise<string> {
			log.debug("command: installMcp", { userId, url });
			if (!url) {
				return "Usage: /install <mcp-server-url>";
			}

			const workspace = await loadWorkspace(state, userId);
			if (!workspace) {
				log.debug("installMcp: no workspace found", { userId });
				return "No workspace found. Send a message first.";
			}

			// Fetch the MCP server manifest
			let manifest: { name: string; tools: McpServerTool[] };
			try {
				log.debug("fetching MCP manifest", { url });
				const response = await fetch(`${url}/manifest`);
				if (!response.ok) {
					log.warn("MCP manifest fetch failed", {
						url,
						status: response.status,
					});
					return `Failed to fetch MCP manifest: ${String(response.status)}`;
				}
				manifest = (await response.json()) as {
					name: string;
					tools: McpServerTool[];
				};
				log.debug("MCP manifest fetched", {
					name: manifest.name,
					toolCount: manifest.tools.length,
				});
			} catch (err) {
				log.warn("failed to connect to MCP server", {
					url,
					error: err instanceof Error ? err.message : String(err),
				});
				return `Failed to connect to MCP server: ${err instanceof Error ? err.message : String(err)}`;
			}

			// Check if already installed
			const existing = workspace.mcpServers.find(
				(s) => s.name === manifest.name,
			);
			if (existing) {
				log.debug("updating existing MCP server", { name: manifest.name });
				existing.url = url;
				existing.tools = manifest.tools;
			} else {
				log.debug("installing new MCP server", { name: manifest.name });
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
			log.debug("command: uninstallMcp", { userId, name });
			if (!name) {
				return "Usage: /uninstall <server-name>";
			}

			const workspace = await loadWorkspace(state, userId);
			if (!workspace) {
				log.debug("uninstallMcp: no workspace found", { userId });
				return "No workspace found. Send a message first.";
			}

			const idx = workspace.mcpServers.findIndex((s) => s.name === name);
			if (idx === -1) {
				log.debug("MCP server not found for uninstall", { name });
				return `MCP server "${name}" not found.`;
			}

			workspace.mcpServers.splice(idx, 1);
			await saveWorkspace(state, workspace);
			log.debug("MCP server uninstalled", { name });

			return `Uninstalled MCP server "${name}".`;
		},

		async listTools(userId: string): Promise<string> {
			log.debug("command: listTools", { userId });
			const workspace = await loadWorkspace(state, userId);
			const mcpServers = workspace?.mcpServers ?? [];
			const features = config.features ?? {};
			const names = listAllToolNames(config, features, mcpServers);

			log.debug("listed tools", { count: names.length });

			if (names.length === 0) {
				return "No tools available.";
			}

			return `Available tools:\n${names.map((n) => `- ${n}`).join("\n")}`;
		},
	};
}
