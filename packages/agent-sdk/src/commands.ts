import { listAllToolNames } from "@/tools.js";
import { deleteWorkspace, loadWorkspace, saveWorkspace } from "@/workspace.js";

import type {
	AgentCommands,
	AgentConfig,
	McpServerTool,
	PloyEnv,
	StateManager,
} from "@/types.js";

const TAG = "[@meetploy/agent-sdk]";

export function createCommands(
	config: AgentConfig,
	state: StateManager,
	env: PloyEnv,
): AgentCommands {
	return {
		async reset(userId: string, _chatId: string): Promise<string> {
			// eslint-disable-next-line no-console
			console.debug(TAG, "command: reset", { userId });
			await deleteWorkspace(state, userId, env);
			return "Context cleared. Starting fresh.";
		},

		async debug(userId: string, _chatId: string): Promise<string> {
			// eslint-disable-next-line no-console
			console.debug(TAG, "command: debug toggle", { userId });
			const workspace = await loadWorkspace(state, userId);
			if (!workspace) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "debug toggle: no workspace found", { userId });
				return "No workspace found. Send a message first.";
			}

			workspace.debugMode = !workspace.debugMode;
			await saveWorkspace(state, workspace);
			// eslint-disable-next-line no-console
			console.debug(TAG, "debug mode toggled", {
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
			// eslint-disable-next-line no-console
			console.debug(TAG, "command: installMcp", { userId, url });
			if (!url) {
				return "Usage: /install <mcp-server-url>";
			}

			const workspace = await loadWorkspace(state, userId);
			if (!workspace) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "installMcp: no workspace found", { userId });
				return "No workspace found. Send a message first.";
			}

			// Fetch the MCP server manifest
			let manifest: { name: string; tools: McpServerTool[] };
			try {
				// eslint-disable-next-line no-console
				console.debug(TAG, "fetching MCP manifest", { url });
				const response = await fetch(`${url}/manifest`);
				if (!response.ok) {
					// eslint-disable-next-line no-console
					console.warn(TAG, "MCP manifest fetch failed", {
						url,
						status: response.status,
					});
					return `Failed to fetch MCP manifest: ${String(response.status)}`;
				}
				manifest = (await response.json()) as {
					name: string;
					tools: McpServerTool[];
				};
				// eslint-disable-next-line no-console
				console.debug(TAG, "MCP manifest fetched", {
					name: manifest.name,
					toolCount: manifest.tools.length,
				});
			} catch (err) {
				// eslint-disable-next-line no-console
				console.warn(TAG, "failed to connect to MCP server", {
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
				// eslint-disable-next-line no-console
				console.debug(TAG, "updating existing MCP server", {
					name: manifest.name,
				});
				existing.url = url;
				existing.tools = manifest.tools;
			} else {
				// eslint-disable-next-line no-console
				console.debug(TAG, "installing new MCP server", {
					name: manifest.name,
				});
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
			// eslint-disable-next-line no-console
			console.debug(TAG, "command: uninstallMcp", { userId, name });
			if (!name) {
				return "Usage: /uninstall <server-name>";
			}

			const workspace = await loadWorkspace(state, userId);
			if (!workspace) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "uninstallMcp: no workspace found", { userId });
				return "No workspace found. Send a message first.";
			}

			const idx = workspace.mcpServers.findIndex((s) => s.name === name);
			if (idx === -1) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "MCP server not found for uninstall", { name });
				return `MCP server "${name}" not found.`;
			}

			workspace.mcpServers.splice(idx, 1);
			await saveWorkspace(state, workspace);
			// eslint-disable-next-line no-console
			console.debug(TAG, "MCP server uninstalled", { name });

			return `Uninstalled MCP server "${name}".`;
		},

		async listTools(userId: string): Promise<string> {
			// eslint-disable-next-line no-console
			console.debug(TAG, "command: listTools", { userId });
			const workspace = await loadWorkspace(state, userId);
			const mcpServers = workspace?.mcpServers ?? [];
			const features = config.features ?? {};
			const names = listAllToolNames(config, features, mcpServers);

			// eslint-disable-next-line no-console
			console.debug(TAG, "listed tools", { count: names.length });

			if (names.length === 0) {
				return "No tools available.";
			}

			return `Available tools:\n${names.map((n) => `- ${n}`).join("\n")}`;
		},
	};
}
