import { and, eq } from "drizzle-orm";
import { Hono } from "hono";

import { db, TimerEntryStatus, tables } from "@meetploy/db";
import { logger, requestLogMode } from "@meetploy/logger";
import { fullHour } from "@meetploy/shared";

interface SetTimerRequest {
	timerId: string;
	timerName: string;
	organizationId: string;
	sourceProjectId?: string;
	sourceDeploymentId?: string;
	deploymentHost?: string;
	id: string;
	scheduledTime: number;
	payload?: unknown;
	intervalMs?: number;
}

interface GetTimerRequest {
	timerId: string;
	id: string;
}

interface DeleteTimerRequest {
	timerId: string;
	id: string;
}

export const timerRoutes = new Hono();

timerRoutes.post("/set", async (c) => {
	try {
		const req: SetTimerRequest = await c.req.json();

		const scheduledTime = new Date(req.scheduledTime);

		// Upsert: delete existing then insert
		await db
			.delete(tables.timerEntry)
			.where(
				and(
					eq(tables.timerEntry.id, req.id),
					eq(tables.timerEntry.timerId, req.timerId),
				),
			);

		await db.insert(tables.timerEntry).values({
			id: req.id,
			timerId: req.timerId,
			sourceProjectId: req.sourceProjectId,
			sourceDeploymentId: req.sourceDeploymentId,
			deploymentHost: req.deploymentHost,
			scheduledTime,
			payload: req.payload,
			intervalMs: req.intervalMs,
			status: TimerEntryStatus.PENDING,
			...(requestLogMode() === "full"
				? {}
				: { createdAt: fullHour(Date.now()) }),
		});

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to set timer", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

timerRoutes.post("/get", async (c) => {
	try {
		const req: GetTimerRequest = await c.req.json();

		const entry = await db.query.timerEntry.findFirst({
			where: {
				id: req.id,
				timerId: req.timerId,
				status: TimerEntryStatus.PENDING,
			},
		});

		if (!entry) {
			return c.json({ timer: null });
		}

		return c.json({
			timer: {
				id: entry.id,
				scheduledTime: entry.scheduledTime.getTime(),
				payload: entry.payload,
				intervalMs: entry.intervalMs ?? undefined,
			},
		});
	} catch (error) {
		logger.error("Failed to get timer", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

timerRoutes.post("/delete", async (c) => {
	try {
		const req: DeleteTimerRequest = await c.req.json();

		await db
			.delete(tables.timerEntry)
			.where(
				and(
					eq(tables.timerEntry.id, req.id),
					eq(tables.timerEntry.timerId, req.timerId),
				),
			);

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to delete timer", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});
