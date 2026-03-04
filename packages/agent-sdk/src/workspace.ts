import type { StateManager, Workspace } from "@/types.js";
import type { StateUpdateDoc } from "@meetploy/types";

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

/**
 * Apply a MongoDB-style update to a workspace in state without a full read-modify-write cycle.
 * Uses SQLite JSON functions under the hood for atomic updates.
 */
export async function updateWorkspace(
	state: StateManager,
	userId: string,
	update: StateUpdateDoc,
): Promise<void> {
	await state.update(workspaceKey(userId), update);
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
