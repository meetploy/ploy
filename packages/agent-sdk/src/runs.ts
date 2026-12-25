import { createId } from "@/id.js";
import { tryRepeatedly } from "@/run-failure.js";
import {
	clearActiveRunLock,
	createActiveRunLock,
	hasValidActiveRunLock,
} from "@/run-lock.js";
import { createStateManager } from "@/state-manager.js";
import {
	ensureWorkspace,
	loadWorkspace,
	updateWorkspace,
} from "@/workspace.js";

import type {
	AgentRunInput,
	PloyEnv,
	QueuedMessage,
	RunClaim,
	StateManager,
	Workspace,
} from "@/types.js";

/**
 * One run at a time per user, on a state binding without a conditional write.
 *
 * Whoever wants to start a run adds a claim to `workspace.runs` and reads the
 * workspace back. The update is atomic and appends the claim, so everybody sees
 * the same order: the oldest claim with a valid lease is the active run, all
 * others withdraw. Claims are removed by run id, never by position, so a
 * repeated release or a late one cannot free somebody else's run.
 *
 * Whoever leaves reads the queue once more afterwards, and every message is
 * queued before its sender looks for the active run. One of the two therefore
 * always sees the message.
 *
 * `activeRunId` and its two timestamps mirror the active claim for readers and
 * for earlier versions, which know no claims and take these fields as the lock.
 */

const TAG = "[@meetploy/agent-sdk]";
const MAX_MESSAGES = 50;
const UNIDENTIFIED_MESSAGE = "unidentified";
/** First in a claim's executions: its trigger failed and no execution came. */
const WITHDRAWN = "withdrawn";

export type StartResult =
	| { status: "started" | "busy" | "idle" | "missing" }
	| { status: "failed"; error: Error };

export interface StartedRun {
	runId: string;
	workspace: Workspace;
}

function createRunId(): string {
	return `run_${createId()}`;
}

/** Earlier versions named runs `run_<timestamp>` and kept no claims. */
function isEarlierRun(runId: string): boolean {
	return !/^run_[\da-f]{8}-/.test(runId);
}

/** A late update of a removed claim leaves an entry without a start. */
function isHeld(claim: RunClaim): boolean {
	return (
		typeof claim.startedAt === "number" && claim.executions?.[0] !== WITHDRAWN
	);
}

function isLive(claim: RunClaim, now: number): boolean {
	return isHeld(claim) && claim.leaseExpiresAt > now;
}

function findActiveClaim(
	workspace: Workspace,
	now = Date.now(),
): { runId: string; claim: RunClaim } | null {
	for (const [runId, claim] of Object.entries(workspace.runs ?? {})) {
		if (isLive(claim, now)) {
			return { runId, claim };
		}
	}
	return null;
}

function hasActiveEarlierRun(workspace: Workspace): boolean {
	return (
		workspace.activeRunId !== null &&
		isEarlierRun(workspace.activeRunId) &&
		hasValidActiveRunLock(workspace)
	);
}

/** Whether `runId` still is the active run, even if its lease just ran out. */
function isActiveRun(workspace: Workspace, runId: string): boolean {
	const now = Date.now();
	if (isEarlierRun(runId)) {
		return findActiveClaim(workspace, now) === null;
	}
	for (const [id, claim] of Object.entries(workspace.runs ?? {})) {
		if (id === runId) {
			return isHeld(claim);
		}
		if (isLive(claim, now)) {
			return false;
		}
	}
	return false;
}

/**
 * Try to become the active run. Returns the workspace as the active run found
 * it, or null after withdrawing.
 */
async function claimRun(
	state: StateManager,
	userId: string,
	workspace: Workspace,
	runId: string,
	startedBy?: string,
): Promise<Workspace | null> {
	const now = Date.now();
	const lock = createActiveRunLock(runId, now);
	const expired = Object.entries(workspace.runs ?? {}).filter(
		([id, claim]) => id !== runId && !isLive(claim, now),
	);
	await updateWorkspace(state, userId, {
		$set: {
			[`runs.${runId}`]: {
				startedAt: now,
				leaseExpiresAt: lock.activeRunLeaseExpiresAt,
				startedBy,
				executions: [],
			},
		},
		$unset: Object.fromEntries(expired.map(([id]) => [`runs.${id}`, ""])),
	});

	const claimed = await loadWorkspace(state, userId);
	if (!claimed || !isActiveRun(claimed, runId)) {
		// A claim left behind would block the queue once it is the oldest one.
		await tryRepeatedly("withdraw a claim", () =>
			updateWorkspace(state, userId, {
				$unset: { [`runs.${runId}`]: "" },
			}),
		);
		return null;
	}
	await updateWorkspace(state, userId, { $set: lock });
	return claimed;
}

/**
 * Write fields the active run owns and renew its lease. Returns false without
 * writing when the run is no longer active: its lease ran out and another run
 * took over, or the user deleted the chat.
 */
export async function updateActiveRun(
	state: StateManager,
	userId: string,
	runId: string,
	fields: Partial<Pick<Workspace, "messages" | "conversationSummary">> = {},
): Promise<boolean> {
	const workspace = await loadWorkspace(state, userId);
	if (!workspace || !isActiveRun(workspace, runId)) {
		// eslint-disable-next-line no-console
		console.warn(TAG, "run is no longer active, stopping", { userId, runId });
		return false;
	}
	const now = Date.now();
	const lock = createActiveRunLock(
		runId,
		now,
		workspace.runs?.[runId]?.startedAt ?? workspace.activeRunStartedAt ?? now,
	);
	await updateWorkspace(state, userId, {
		$set: {
			...fields,
			...lock,
			...(isEarlierRun(runId)
				? {}
				: { [`runs.${runId}.leaseExpiresAt`]: lock.activeRunLeaseExpiresAt }),
		},
	});
	return true;
}

/** Give up a run. Repeating it, or doing it late, changes nothing else. */
export async function releaseRun(
	state: StateManager,
	userId: string,
	runId: string,
): Promise<void> {
	const workspace = await loadWorkspace(state, userId);
	if (!workspace) {
		return;
	}
	const isShown = isEarlierRun(runId)
		? workspace.activeRunId === null || isEarlierRun(workspace.activeRunId)
		: workspace.activeRunId === runId;
	await updateWorkspace(state, userId, {
		...(isShown ? { $set: clearActiveRunLock() } : {}),
		$unset: isEarlierRun(runId) ? {} : { [`runs.${runId}`]: "" },
	});
}

/**
 * Give up a claim whose trigger failed. The workflow may have started all the
 * same, for example when only the reply got lost. Both sides add themselves to
 * the claim's executions, and the first one decides. Returns whether the
 * workflow has the run.
 */
async function withdrawRun(
	state: StateManager,
	userId: string,
	runId: string,
): Promise<boolean> {
	await updateWorkspace(state, userId, {
		$push: { [`runs.${runId}.executions`]: WITHDRAWN },
	});
	const workspace = await loadWorkspace(state, userId);
	const claim = workspace?.runs?.[runId];
	if (claim && isHeld(claim)) {
		return true;
	}
	await releaseRun(state, userId, runId);
	// Without a start, the claim was gone already: the run is over.
	return claim !== undefined && claim.startedAt === undefined;
}

/** Queue a message, unless one with the same id waits or is being answered. */
export async function enqueueMessage(
	env: PloyEnv,
	userId: string,
	message: Required<QueuedMessage>,
): Promise<void> {
	const state = createStateManager(env.PLOY_AGENT_STATE);
	const workspace = await ensureWorkspace(
		env,
		userId,
		message.chatId,
		message.platform,
	);
	if (
		workspace.queue.some((queued) => queued.id === message.id) ||
		Object.values(workspace.runs ?? {}).some(
			(claim) => claim.messageId === message.id,
		)
	) {
		return;
	}
	await updateWorkspace(state, userId, { $push: { queue: message } });
}

/**
 * Start a run for the first queued message if no run is active. The message
 * stays queued until that run takes it, so it is not lost when the workflow
 * cannot be triggered or never runs.
 *
 * `startedBy` names the run this is called from. When that call is repeated, it
 * finds the run it claimed before and triggers it again; only the first
 * workflow execution of a run does anything.
 */
export async function startNextRun(
	env: PloyEnv,
	userId: string,
	startedBy?: string,
): Promise<StartResult> {
	const state = createStateManager(env.PLOY_AGENT_STATE);

	for (;;) {
		let workspace = await loadWorkspace(state, userId);
		if (!workspace) {
			return { status: "missing" };
		}
		if (workspace.queue.length === 0) {
			return { status: "idle" };
		}

		const active = findActiveClaim(workspace);
		let runId: string;
		if (active) {
			const isOwn =
				startedBy !== undefined &&
				active.claim.startedBy === startedBy &&
				!active.claim.executions?.length;
			if (!isOwn) {
				return { status: "busy" };
			}
			runId = active.runId;
		} else if (hasActiveEarlierRun(workspace)) {
			return { status: "busy" };
		} else {
			runId = createRunId();
			workspace = await claimRun(state, userId, workspace, runId, startedBy);
			if (!workspace) {
				continue;
			}
		}

		const [message] = workspace.queue;
		if (!message) {
			await releaseRun(state, userId, runId);
			continue;
		}

		// eslint-disable-next-line no-console
		console.debug(TAG, "triggering agent workflow", { userId, runId });
		try {
			await env.PLOY_AGENT_WORKFLOW.trigger({
				userId,
				chatId: message.chatId ?? workspace.chatId,
				platform: message.platform ?? workspace.platform,
				text: message.text,
				runId,
			} satisfies AgentRunInput);
			return { status: "started" };
		} catch (err) {
			if (await withdrawRun(state, userId, runId)) {
				return { status: "started" };
			}
			const error = err instanceof Error ? err : new Error(String(err));
			// eslint-disable-next-line no-console
			console.error(
				TAG,
				"agent workflow trigger failed, the message stays queued",
				{ userId, runId, error: error.message },
			);
			return { status: "failed", error };
		}
	}
}

/** Queue a message and start a run for it, unless one is active already. */
export async function submitMessage(
	env: PloyEnv,
	userId: string,
	message: Required<QueuedMessage>,
): Promise<StartResult> {
	for (;;) {
		await enqueueMessage(env, userId, message);
		const result = await startNextRun(env, userId);
		// The user deleted the chat between the two calls.
		if (result.status !== "missing") {
			return result;
		}
	}
}

function takeMessage(
	workspace: Workspace,
	runId: string,
	message: { id?: string; text: string; chatId: string; platform: string },
) {
	return {
		messages: [
			...workspace.messages,
			{ role: "user", content: message.text },
		].slice(-MAX_MESSAGES),
		chatId: message.chatId,
		platform: message.platform,
		[`runs.${runId}.messageId`]: message.id ?? UNIDENTIFIED_MESSAGE,
	};
}

/**
 * Move the run's message from the queue into the history. Both happen in one
 * update together with a note in the claim, so a repeated call finds the note
 * and takes nothing.
 *
 * Returns null when there is nothing to do: another execution does this run,
 * it was replaced after its lease ran out, or the user deleted the chat.
 */
async function beginClaimedRun(
	state: StateManager,
	userId: string,
	chatId: string,
	platform: string,
	runId: string,
	execution: string,
): Promise<StartedRun | null> {
	await updateWorkspace(state, userId, {
		$push: { [`runs.${runId}.executions`]: execution },
	});
	let workspace = await loadWorkspace(state, userId);
	if (!workspace) {
		return null;
	}
	const claim = workspace.runs?.[runId];
	if (!isActiveRun(workspace, runId)) {
		await updateWorkspace(state, userId, {
			$unset: { [`runs.${runId}`]: "" },
		});
		return null;
	}
	if (claim?.executions?.[0] !== execution) {
		return null;
	}
	if (claim.messageId === undefined) {
		const [message] = workspace.queue;
		if (!message) {
			await releaseRun(state, userId, runId);
			return null;
		}
		await updateWorkspace(state, userId, {
			$pop: { queue: -1 },
			$set: takeMessage(workspace, runId, { chatId, platform, ...message }),
		});
		workspace = await loadWorkspace(state, userId);
	}
	return workspace && { runId, workspace };
}

/**
 * Begin a run that was triggered without a claim: by an earlier version, or by
 * calling the workflow directly. It takes over an earlier version's lock, which
 * was set for it. If another run is active, its message is queued instead.
 */
async function beginUnclaimedRun(
	env: PloyEnv,
	input: AgentRunInput,
	execution: string,
): Promise<StartedRun | null> {
	const { userId, chatId, platform, text } = input;
	const state = createStateManager(env.PLOY_AGENT_STATE);
	const runId = `run_${execution}`;

	let workspace: Workspace | null = await ensureWorkspace(
		env,
		userId,
		chatId,
		platform,
	);
	if (workspace.queue.some((queued) => queued.id === execution)) {
		return null;
	}
	if (workspace.runs?.[runId]?.messageId === undefined) {
		workspace = await claimRun(state, userId, workspace, runId);
		if (!workspace) {
			await enqueueMessage(env, userId, {
				id: execution,
				text,
				timestamp: Date.now(),
				chatId,
				platform,
			});
			return null;
		}
		await updateWorkspace(state, userId, {
			$set: takeMessage(workspace, runId, input),
		});
		workspace = await loadWorkspace(state, userId);
	}
	return workspace && { runId, workspace };
}

export async function beginRun(
	env: PloyEnv,
	input: AgentRunInput,
	execution: string,
): Promise<StartedRun | null> {
	return input.runId === undefined
		? await beginUnclaimedRun(env, input, execution)
		: await beginClaimedRun(
				createStateManager(env.PLOY_AGENT_STATE),
				input.userId,
				input.chatId,
				input.platform,
				input.runId,
				execution,
			);
}

/**
 * Clean up after a failed run. The next message is started only if this run
 * took its own from the queue; otherwise the same message would fail forever.
 *
 * `mayBeReleased` is for a repeated call: the first one may have released the
 * run without starting the next message. Only set it if the run took its own.
 */
export async function abandonRun(
	env: PloyEnv,
	input: AgentRunInput,
	execution: string | undefined,
	mayBeReleased = false,
): Promise<void> {
	const { userId } = input;
	const state = createStateManager(env.PLOY_AGENT_STATE);
	const workspace = await loadWorkspace(state, userId);
	const claimedId =
		input.runId ?? (execution === undefined ? undefined : `run_${execution}`);
	const claim = claimedId && workspace?.runs?.[claimedId];
	if (!claimedId || !claim) {
		// A run of an earlier version, or one that is already cleaned up.
		if (input.runId === undefined) {
			await releaseRun(state, userId, "run_");
			await startNextRun(env, userId);
		} else if (mayBeReleased) {
			await startNextRun(env, userId, claimedId);
		}
		return;
	}
	const [owner] = claim.executions ?? [];
	if (owner !== undefined && owner !== execution) {
		return;
	}
	await releaseRun(state, userId, claimedId);
	if (claim.messageId !== undefined) {
		await startNextRun(env, userId, claimedId);
	}
}
