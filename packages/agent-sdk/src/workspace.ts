import { createStateManager } from "@/state-manager.js";

import type { PloyEnv, StateManager, Workspace } from "@/types.js";
import type { StateUpdateDoc } from "@meetploy/types";

const TAG = "[@meetploy/agent-sdk]";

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
		conversationSummary: null,
		memory: {},
		mcpServers: [],
		debugMode: false,
		activeRunId: null,
		activeRunStartedAt: null,
		activeRunLeaseExpiresAt: null,
		queue: [],
		scheduledTasks: {},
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

/**
 * Delete all agent-SDK data for a user: workspace state, response cache,
 * and any files/artifacts stored under `{userId}/`.
 */
export async function deleteWorkspace(
	userId: string,
	env: PloyEnv,
): Promise<void> {
	const state = createStateManager(env.PLOY_AGENT_STATE);

	// Load workspace first so we know the chatId for response cleanup
	const workspace = await loadWorkspace(state, userId);

	// 1. Delete workspace state
	await state.delete(workspaceKey(userId));
	// eslint-disable-next-line no-console
	console.debug(TAG, "deleteWorkspace: workspace deleted", { userId });

	// 2. Delete cached response (keyed by userId + chatId)
	if (workspace?.chatId) {
		await state.delete(`agent:response:${userId}:${workspace.chatId}`);
		// eslint-disable-next-line no-console
		console.debug(TAG, "deleteWorkspace: response cache deleted", {
			userId,
			chatId: workspace.chatId,
		});
	}

	// 3. Delete all user files/artifacts from FILES binding
	const listed = await env.PLOY_AGENT_FILES.list({ prefix: `${userId}/` });
	for (const file of listed.keys) {
		await env.PLOY_AGENT_FILES.delete(file.key);
	}
	// eslint-disable-next-line no-console
	console.debug(TAG, "deleteWorkspace: files deleted", {
		userId,
		fileCount: listed.keys.length,
	});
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

/**
 * Build the running conversation summary block that gets injected into the system prompt.
 */
export function buildConversationSummaryBlock(workspace: Workspace): string {
	if (!workspace.conversationSummary) {
		return "";
	}

	return `\n\nConversation summary:\n${workspace.conversationSummary}`;
}
