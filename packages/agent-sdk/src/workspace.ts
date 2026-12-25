import { createId } from "@/id.js";
import { createStateManager } from "@/state-manager.js";

import type { PloyEnv, StateManager, Workspace } from "@/types.js";
import type { StateUpdateDoc } from "@meetploy/types";

const TAG = "[@meetploy/agent-sdk]";

const WORKSPACE_PREFIX = "agent:workspace:";
const CREATING_PREFIX = "agent:creating:";
const CREATING_POLL_MS = 25;
/** Longer than a state call can take, so its caller must have stopped. */
const CREATING_TIMEOUT_MS = 15_000;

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
		runs: {},
	};
}

export async function loadWorkspace(
	state: StateManager,
	userId: string,
): Promise<Workspace | null> {
	return await state.getJSON<Workspace>(workspaceKey(userId));
}

/**
 * Replace a whole workspace. Everything written since it was loaded is lost,
 * including queued messages; change single fields with `updateWorkspace`.
 */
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
 * The update path of one entry of a map, or null if the entry has no path of
 * its own. The state binding splits paths at every dot and reads a segment of
 * digits as an array index; quotes keep other names together.
 */
function entryPath(field: string, key: string): string | null {
	if (/^[A-Za-z_][\w-]*$/.test(key)) {
		return `${field}.${key}`;
	}
	// eslint-disable-next-line no-control-regex
	if (/["\\\u0000-\u001f]/.test(key) || /\.\d+\./.test(key)) {
		return null;
	}
	return `${field}."${key}"`;
}

/**
 * Set one entry of a workspace map, or remove it when `value` is undefined.
 * Everything else in the workspace keeps its current value.
 */
export async function updateWorkspaceEntry<
	Field extends "memory" | "scheduledTasks",
>(
	state: StateManager,
	userId: string,
	field: Field,
	key: string,
	value: Workspace[Field][string] | undefined,
): Promise<void> {
	const path = entryPath(field, key);
	if (path !== null) {
		await updateWorkspace(
			state,
			userId,
			value === undefined
				? { $unset: { [path]: "" } }
				: { $set: { [path]: value } },
		);
		return;
	}
	const workspace = await loadWorkspace(state, userId);
	const entries = Object.entries(workspace?.[field] ?? {}).filter(
		([name]) => name !== key,
	);
	await updateWorkspace(state, userId, {
		$set: {
			[field]: Object.fromEntries(
				value === undefined ? entries : [...entries, [key, value]],
			),
		},
	});
}

/**
 * Load a user's workspace, or create it. The state binding can only overwrite,
 * so two callers that both find no workspace could erase each other's first
 * message. Each one announces itself under a key of its own first and creates
 * the workspace only while it is the only one announced: of two, the later one
 * always sees the earlier.
 */
export async function ensureWorkspace(
	env: PloyEnv,
	userId: string,
	chatId: string,
	platform: string,
): Promise<Workspace> {
	const state = createStateManager(env.PLOY_AGENT_STATE);
	const prefix = `${CREATING_PREFIX}${encodeURIComponent(userId)}:`;
	const own = `${prefix}${createId()}`;
	const firstSeen = new Map<string, number>();
	let isAnnounced = false;
	let others: string[] = [];

	for (;;) {
		const existing = await loadWorkspace(state, userId);
		if (existing) {
			if (isAnnounced) {
				await state.delete(own);
			}
			return existing;
		}

		if (!isAnnounced && others.length === 0) {
			await state.set(own, "1");
			isAnnounced = true;
		}
		const { keys } = await env.PLOY_AGENT_STATE.list({ prefix });
		others = keys
			.map((key) => key.name)
			.filter((name) => name.startsWith(prefix) && name !== own);

		if (isAnnounced && others.length === 0) {
			let workspace = await loadWorkspace(state, userId);
			if (!workspace) {
				workspace = createDefaultWorkspace(userId, chatId, platform);
				await saveWorkspace(state, workspace);
			}
			await state.delete(own);
			return workspace;
		}

		// The lowest key stays and the others wait, so one caller gets through.
		if (isAnnounced && others.some((name) => name < own)) {
			await state.delete(own);
			isAnnounced = false;
		}
		for (const name of others) {
			const seen = firstSeen.get(name) ?? Date.now();
			firstSeen.set(name, seen);
			if (Date.now() - seen > CREATING_TIMEOUT_MS) {
				await state.delete(name);
			}
		}
		await new Promise<void>((resolve) => {
			setTimeout(resolve, CREATING_POLL_MS);
		});
	}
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
