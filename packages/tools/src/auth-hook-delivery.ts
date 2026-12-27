import { randomUUID } from "node:crypto";

import {
	and,
	db,
	eq,
	inArray,
	isNull,
	lt,
	lte,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	AUTH_AFTER_HOOKS,
	AUTH_HOOK_HEADER,
	AUTH_HOOK_PATH,
	type AuthAfterHookName,
} from "@meetploy/shared";

import { callAuthAfterHook, type AuthHookCall } from "./auth/hooks.js";
import {
	canonicalHandlerHost,
	handlerInternalFetch,
} from "./handler-affinity.js";
import { recordProjectFailure } from "./project-failure-log.js";

type DeliveryRow = typeof tables.authHookDelivery.$inferSelect;

/** The deployment that served the auth request and receives its hooks. */
export interface AuthHookTarget {
	projectId: string;
	deploymentId: string;
	host: string;
}

/**
 * Waits before the 2nd to 10th attempt of an after hook whose delivery
 * failed, about two days in all; then the event has failed.
 */
export const AUTH_HOOK_DELIVERY_RETRY_DELAYS_MS = [
	10_000,
	60_000,
	5 * 60_000,
	15 * 60_000,
	60 * 60_000,
	3 * 60 * 60_000,
	6 * 60 * 60_000,
	12 * 60 * 60_000,
	24 * 60 * 60_000,
];
/** How long a claimed event is hidden from other runs while it is delivered. */
const LEASE_MS = 60_000;
/** Events claimed per run. */
const BATCH_SIZE = 50;
/** Failed events are kept this long, then deleted. */
const FAILED_RETENTION_MS = 7 * 24 * 60 * 60_000;

/**
 * Calls a hook in the deployment's worker on the handler's trusted internal
 * path, pinned to the deployment that served the auth request.
 */
export function deploymentAuthHookCall(target: AuthHookTarget): AuthHookCall {
	const host = canonicalHandlerHost(target.host);
	return (name, event, signal) =>
		handlerInternalFetch(host, AUTH_HOOK_PATH, {
			method: "POST",
			headers: {
				[AUTH_HOOK_HEADER]: name,
				"X-Ploy-Host": host,
				"X-Ploy-Project-Id": target.projectId,
				"X-Ploy-Deployment-Id": target.deploymentId,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ event }),
			signal,
		});
}

/**
 * Logs a failed hook call on the deployment that served the auth request, so
 * the project's issues and error alerts see it. A before hook that fails
 * blocks the sign-up or sign-in; an after hook is retried.
 */
export async function recordAuthHookFailure(
	target: Pick<AuthHookTarget, "projectId" | "deploymentId">,
	hook: string,
	error: string,
	details: { attempt: number; eventId?: string },
): Promise<void> {
	await recordProjectFailure({
		projectId: target.projectId,
		deploymentId: target.deploymentId,
		source: "auth",
		type: "AuthHookError",
		subject: hook,
		summary: `Auth hook ${hook} failed`,
		error,
		requestUrl: `${AUTH_HOOK_PATH}/${encodeURIComponent(hook)}`,
		traceId: details.eventId ?? null,
		metadata: { hook, attempt: details.attempt },
	});
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isAfterHook(name: string): name is AuthAfterHookName {
	return (AUTH_AFTER_HOOKS as readonly string[]).includes(name);
}

/** Deletes a delivered event, or schedules the next attempt of a failed one. */
async function settle(row: DeliveryRow, failure: unknown): Promise<void> {
	if (failure === null) {
		await db
			.delete(tables.authHookDelivery)
			.where(eq(tables.authHookDelivery.id, row.id));
		return;
	}
	const error = errorMessage(failure).slice(0, 1000);
	const delay = AUTH_HOOK_DELIVERY_RETRY_DELAYS_MS[row.attempts - 1];
	logger.warn("Auth hook failed", {
		projectId: row.projectId,
		deploymentId: row.deploymentId,
		hook: row.hook,
		eventId: row.id,
		attempt: row.attempts,
		final: delay === undefined,
		error,
	});
	await recordAuthHookFailure(row, row.hook, error, {
		attempt: row.attempts,
		eventId: row.id,
	});
	await db
		.update(tables.authHookDelivery)
		.set(
			delay === undefined
				? { nextAttemptAt: null, failedAt: new Date(), error }
				: { nextAttemptAt: new Date(Date.now() + delay), error },
		)
		.where(eq(tables.authHookDelivery.id, row.id));
}

async function deliver(row: DeliveryRow): Promise<void> {
	let failure: unknown = null;
	try {
		if (!isAfterHook(row.hook)) {
			throw new Error(`unknown hook ${row.hook}`);
		}
		await callAuthAfterHook(deploymentAuthHookCall(row), row.hook, row.event);
	} catch (error) {
		failure = error;
	}
	await settle(row, failure);
}

/**
 * Sends an after hook durably: the event is stored before the first attempt,
 * and one that fails is retried by `processAuthHookDeliveries` for about two
 * days, under the same event id. Never rejects.
 */
export async function sendAuthAfterHook(
	target: AuthHookTarget,
	name: AuthAfterHookName,
	event: object,
): Promise<void> {
	const id =
		"id" in event && typeof event.id === "string" ? event.id : randomUUID();
	let row: DeliveryRow | undefined;
	try {
		[row] = await db
			.insert(tables.authHookDelivery)
			.values({
				id,
				projectId: target.projectId,
				deploymentId: target.deploymentId,
				host: target.host,
				hook: name,
				event,
				attempts: 1,
				nextAttemptAt: new Date(Date.now() + LEASE_MS),
			})
			.returning();
	} catch (error) {
		logger.error("Could not store an auth hook event; sending it once", {
			projectId: target.projectId,
			hook: name,
			err: error instanceof Error ? error : new Error(String(error)),
		});
	}
	if (!row) {
		try {
			await callAuthAfterHook(deploymentAuthHookCall(target), name, event);
		} catch (error) {
			logger.warn("Auth hook failed", {
				projectId: target.projectId,
				deploymentId: target.deploymentId,
				hook: name,
				eventId: id,
				attempt: 1,
				final: true,
				error: errorMessage(error),
			});
			await recordAuthHookFailure(target, name, errorMessage(error), {
				attempt: 1,
				eventId: id,
			});
		}
		return;
	}
	try {
		await deliver(row);
	} catch (error) {
		// The lease runs out and the job retries it.
		logger.error("Could not record an auth hook delivery", {
			eventId: id,
			err: error instanceof Error ? error : new Error(String(error)),
		});
	}
}

async function claimDueDeliveries(): Promise<DeliveryRow[]> {
	const due = db
		.select({ id: tables.authHookDelivery.id })
		.from(tables.authHookDelivery)
		.where(
			and(
				isNull(tables.authHookDelivery.failedAt),
				lte(tables.authHookDelivery.nextAttemptAt, new Date()),
			),
		)
		.orderBy(tables.authHookDelivery.nextAttemptAt)
		.limit(BATCH_SIZE)
		.for("update", { skipLocked: true });

	return await db
		.update(tables.authHookDelivery)
		.set({
			attempts: sql`${tables.authHookDelivery.attempts} + 1`,
			nextAttemptAt: new Date(Date.now() + LEASE_MS),
		})
		.where(inArray(tables.authHookDelivery.id, due))
		.returning();
}

/**
 * Retries after hooks that are due, dropping those of projects that have
 * turned hooks off, and deletes failed events after a week.
 */
export async function processAuthHookDeliveries(): Promise<void> {
	const rows = await claimDueDeliveries();
	const projectIds = [...new Set(rows.map((row) => row.projectId))];
	const enabled = new Set(
		projectIds.length === 0
			? []
			: (
					await db.query.projectAuthBinding.findMany({
						where: { projectId: { in: projectIds }, hooksEnabled: true },
						columns: { projectId: true },
					})
				).map((binding) => binding.projectId),
	);
	await Promise.all(
		rows.map(async (row) => {
			try {
				if (!enabled.has(row.projectId)) {
					await db
						.delete(tables.authHookDelivery)
						.where(eq(tables.authHookDelivery.id, row.id));
					return;
				}
				await deliver(row);
			} catch (error) {
				logger.error("Auth hook delivery failed", {
					eventId: row.id,
					err: error instanceof Error ? error : new Error(String(error)),
				});
			}
		}),
	);
	await db
		.delete(tables.authHookDelivery)
		.where(
			lt(
				tables.authHookDelivery.failedAt,
				new Date(Date.now() - FAILED_RETENTION_MS),
			),
		);
}
