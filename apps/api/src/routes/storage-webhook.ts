import { OpenAPIHono } from "@hono/zod-openapi";

import { completeGitHubSyncMigration } from "@/services/source-migration.js";
import {
	findPloyRepositoryByStorageId,
	handlePloyPush,
} from "@/services/storage-push.js";

import { db, eq, StorageSyncStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	normalizeStorageRepoId,
	parseStoragePushEvent,
	storageWebhookDedupeKey,
	validateStorageWebhook,
} from "@meetploy/source";

import type { ServerTypes } from "@/vars.js";

export const storageWebhook = new OpenAPIHono<ServerTypes>();

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: {};
}

function syncRepoCandidates(payload: Record<string, unknown>): string[] {
	const repository = asRecord(payload.repository);
	return [repository.repo_name, repository.id, repository.url, payload.repo_id]
		.filter((value): value is string => typeof value === "string" && !!value)
		.map(normalizeStorageRepoId);
}

function syncStatusFor(eventType: string): StorageSyncStatus | null {
	if (/(succeeded|success|completed)$/.test(eventType)) {
		return StorageSyncStatus.SYNCED;
	}
	if (/(failed|failure|error)$/.test(eventType)) {
		return StorageSyncStatus.FAILED;
	}
	if (/(started|queued|running|progress)$/.test(eventType)) {
		return StorageSyncStatus.SYNCING;
	}
	return null;
}

async function recordDelivery(
	eventType: string,
	dedupeKey: string,
	repositoryId: string | null,
	payload: unknown,
): Promise<string | null> {
	const [row] = await db
		.insert(tables.storageWebhook)
		.values({ eventType, dedupeKey, repositoryId, payload })
		.onConflictDoNothing({ target: tables.storageWebhook.dedupeKey })
		.returning({ id: tables.storageWebhook.id });
	return row?.id ?? null;
}

async function markProcessed(id: string, errorMessage?: string) {
	await db
		.update(tables.storageWebhook)
		.set({
			processed: true,
			processedAt: new Date(),
			errorMessage: errorMessage ?? null,
		})
		.where(eq(tables.storageWebhook.id, id));
}

storageWebhook.post("/webhook", async (c) => {
	const secret = process.env.PIERRE_WEBHOOK_SECRET;
	if (!secret) {
		return c.json({ error: "Webhooks are not configured" }, 503);
	}

	const rawBody = await c.req.text();
	const validation = await validateStorageWebhook(
		rawBody,
		{
			"x-pierre-signature": c.req.header("x-pierre-signature"),
			"x-pierre-event": c.req.header("x-pierre-event"),
		},
		secret,
	);
	if (!validation.valid) {
		logger.warn("Rejected storage webhook", { error: validation.error });
		return c.json({ error: "Invalid signature" }, 400);
	}

	let payload: unknown;
	try {
		payload = JSON.parse(rawBody);
	} catch {
		return c.json({ error: "Invalid JSON payload" }, 400);
	}
	const body = asRecord(payload);
	const eventType =
		validation.eventType ??
		(typeof body.type === "string" ? body.type : "unknown");

	if (eventType === "push") {
		const push = parseStoragePushEvent(payload);
		if (!push) {
			return c.json({ error: "Malformed push event" }, 400);
		}
		const repository = await findPloyRepositoryByStorageId(push.repoCandidates);
		const deliveryId = await recordDelivery(
			eventType,
			storageWebhookDedupeKey(
				eventType,
				push.repoCandidates[0],
				push.ref,
				push.after,
			),
			repository?.id ?? null,
			payload,
		);
		if (!deliveryId) {
			return c.json({ status: "duplicate" }, 200);
		}
		if (!repository) {
			await markProcessed(deliveryId, "Unknown repository");
			return c.json({ status: "ignored" }, 200);
		}
		const outcome = await handlePloyPush(repository, push);
		await markProcessed(
			deliveryId,
			outcome.handled ? undefined : `Ignored: ${outcome.reason}`,
		);
		return c.json(
			{
				status: outcome.handled ? "processed" : "ignored",
				deployments: outcome.handled ? outcome.deploymentIds.length : 0,
			},
			200,
		);
	}

	if (eventType.startsWith("repo.sync")) {
		const candidates = syncRepoCandidates(body);
		const repository = await findPloyRepositoryByStorageId(candidates);
		const deliveryId = await recordDelivery(
			eventType,
			storageWebhookDedupeKey(
				eventType,
				candidates[0] ?? "unknown",
				String(body.sync_id ?? body.id ?? ""),
				String(body.timestamp ?? body.created_at ?? Date.now()),
			),
			repository?.id ?? null,
			payload,
		);
		const status = syncStatusFor(eventType);
		if (!deliveryId || !repository || !status) {
			return c.json({ status: "ignored" }, 200);
		}
		const errorMessage =
			typeof body.error === "string"
				? body.error
				: typeof body.message === "string"
					? body.message
					: null;
		const [updated] = await db
			.update(tables.repository)
			.set({
				storageSyncStatus: status,
				storageSyncError:
					status === StorageSyncStatus.FAILED ? errorMessage : null,
				...(status === StorageSyncStatus.SYNCED
					? { storageSyncedAt: new Date() }
					: {}),
			})
			.where(eq(tables.repository.id, repository.id))
			.returning();
		await completeGitHubSyncMigration(updated, status, errorMessage);
		await markProcessed(deliveryId);
		return c.json({ status: "processed" }, 200);
	}

	await recordDelivery(
		eventType,
		storageWebhookDedupeKey(eventType, "unknown", "", String(Date.now())),
		null,
		payload,
	);
	return c.json({ status: "ignored" }, 200);
});
