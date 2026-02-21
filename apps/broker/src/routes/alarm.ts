import { and, eq } from "drizzle-orm";
import { Hono } from "hono";

import { db, AlarmEntryStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

interface SetAlarmRequest {
	alarmId: string;
	alarmName: string;
	organizationId: string;
	deploymentHost?: string;
	id: string;
	scheduledTime: number;
	payload?: unknown;
	intervalMs?: number;
}

interface GetAlarmRequest {
	alarmId: string;
	id: string;
}

interface DeleteAlarmRequest {
	alarmId: string;
	id: string;
}

export const alarmRoutes = new Hono();

alarmRoutes.post("/set", async (c) => {
	try {
		const req: SetAlarmRequest = await c.req.json();

		const scheduledTime = new Date(req.scheduledTime);

		// Upsert: delete existing then insert
		await db
			.delete(tables.alarmEntry)
			.where(
				and(
					eq(tables.alarmEntry.id, req.id),
					eq(tables.alarmEntry.alarmId, req.alarmId),
				),
			);

		await db.insert(tables.alarmEntry).values({
			id: req.id,
			alarmId: req.alarmId,
			organizationId: req.organizationId,
			deploymentHost: req.deploymentHost,
			scheduledTime,
			payload: req.payload,
			intervalMs: req.intervalMs,
			status: AlarmEntryStatus.PENDING,
		});

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to set alarm", {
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

alarmRoutes.post("/get", async (c) => {
	try {
		const req: GetAlarmRequest = await c.req.json();

		const entry = await db.query.alarmEntry.findFirst({
			where: {
				id: req.id,
				alarmId: req.alarmId,
				status: AlarmEntryStatus.PENDING,
			},
		});

		if (!entry) {
			return c.json({ alarm: null });
		}

		return c.json({
			alarm: {
				id: entry.id,
				scheduledTime: entry.scheduledTime.getTime(),
				payload: entry.payload,
				intervalMs: entry.intervalMs ?? undefined,
			},
		});
	} catch (error) {
		logger.error("Failed to get alarm", {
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

alarmRoutes.post("/delete", async (c) => {
	try {
		const req: DeleteAlarmRequest = await c.req.json();

		await db
			.delete(tables.alarmEntry)
			.where(
				and(
					eq(tables.alarmEntry.id, req.id),
					eq(tables.alarmEntry.alarmId, req.alarmId),
				),
			);

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to delete alarm", {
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
