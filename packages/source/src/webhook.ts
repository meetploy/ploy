import { validateWebhookSignature } from "@pierre/storage";

export const ZERO_SHA = "0000000000000000000000000000000000000000";

export interface StoragePushEvent {
	/** Candidate repository identifiers, most specific first. */
	repoCandidates: string[];
	ref: string;
	before: string;
	after: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: null;
}

function asString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/** Normalizes a storage repository reference to its `<org>/<slug>` id. */
export function normalizeStorageRepoId(value: string): string {
	let id = value.trim();
	if (/^https?:\/\//i.test(id)) {
		id = new URL(id).pathname;
	}
	return id
		.replace(/^\/+/, "")
		.replace(/\/+$/, "")
		.replace(/\.git$/, "")
		.replace(/\+(import|ephemeral)$/, "");
}

/**
 * Parses a push webhook payload. Repository identity is read from
 * `repository.repo_name`, `repository.id` and `repository.url` because
 * deliveries have not been consistent about which one is set.
 */
export function parseStoragePushEvent(
	payload: unknown,
): StoragePushEvent | null {
	const body = asRecord(payload);
	if (!body) {
		return null;
	}
	const repository = asRecord(body.repository) ?? {};
	const candidates = [
		asString(repository.repo_name),
		asString(repository.repoName),
		asString(repository.id),
		asString(repository.url),
		asString(body.repo_id),
	]
		.filter((value): value is string => value !== null)
		.map(normalizeStorageRepoId)
		.filter(Boolean);

	const ref = asString(body.ref);
	const after = asString(body.after);
	if (!ref || !after || candidates.length === 0) {
		return null;
	}
	return {
		repoCandidates: [...new Set(candidates)],
		ref,
		before: asString(body.before) ?? ZERO_SHA,
		after,
	};
}

export function storageWebhookDedupeKey(
	eventType: string,
	repoId: string,
	ref: string,
	after: string,
): string {
	return [eventType, repoId, ref, after].join(":");
}

/** Branch name of a pushed `refs/heads/*` ref, or null for anything else. */
export function branchFromRef(ref: string): string | null {
	return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

export interface StorageWebhookValidation {
	valid: boolean;
	error?: string;
	eventType: string | null;
}

/** Verifies the `X-Pierre-Signature` HMAC and timestamp of a delivery. */
export async function validateStorageWebhook(
	rawBody: string,
	headers: Record<string, string | undefined>,
	secret: string,
	maxAgeSeconds = 300,
): Promise<StorageWebhookValidation> {
	const signature = headers["x-pierre-signature"];
	if (!signature) {
		return { valid: false, error: "Missing signature", eventType: null };
	}
	const result = await validateWebhookSignature(rawBody, signature, secret, {
		maxAgeSeconds,
	});
	return {
		valid: result.valid,
		error: result.error,
		eventType: headers["x-pierre-event"] ?? null,
	};
}
