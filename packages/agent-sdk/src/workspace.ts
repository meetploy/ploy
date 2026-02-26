import type { StateManager, Workspace } from "@/types.js";

const WORKSPACE_PREFIX = "agent:workspace:";

function workspaceKey(userId: string): string {
	return `${WORKSPACE_PREFIX}${userId}`;
}

export function createDefaultWorkspace(
	userId: string,
	chatId: string,
	platform: string,
): Workspace {
	return {
		userId,
		chatId,
		platform,
		messages: [],
		memory: {},
		mcpServers: [],
		debugMode: false,
		activeRunId: null,
		queue: [],
	};
}

export async function loadWorkspace(
	state: StateManager,
	userId: string,
): Promise<Workspace | null> {
	return await state.getJSON<Workspace>(workspaceKey(userId));
}

export async function saveWorkspace(
	state: StateManager,
	workspace: Workspace,
): Promise<void> {
	await state.setJSON(workspaceKey(workspace.userId), workspace);
}

export async function deleteWorkspace(
	state: StateManager,
	userId: string,
): Promise<void> {
	await state.delete(workspaceKey(userId));
}

/**
 * Build the memory block that gets injected into the system prompt.
 */
export function buildMemoryBlock(workspace: Workspace): string {
	const entries = Object.entries(workspace.memory);
	if (entries.length === 0) {
		return "";
	}

	const lines = entries.map(([key, entry]) => {
		if (entry.secret) {
			return `- ${key}: [SECRET]`;
		}
		return `- ${key}: ${entry.value}`;
	});

	return `\n\nUser memories:\n${lines.join("\n")}`;
}
