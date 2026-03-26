import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

export interface TimerEntry {
	id: string;
	timer_name: string;
	scheduled_time: number;
	payload: string | null;
	interval_ms: number | null;
	status: string;
	created_at: number;
}

export function createTimerHandlers(db: SqliteDatabase) {
	const setHandler = async (c: Context) => {
		try {
			const body: {
				timerName: string;
				id: string;
				scheduledTime: number;
				payload?: unknown;
				intervalMs?: number;
			} = await c.req.json();
			const { timerName, id, scheduledTime, payload, intervalMs } = body;

			const now = Math.floor(Date.now() / 1000);
			const scheduledTimeSec = Math.floor(scheduledTime / 1000);

			db.prepare(
				`INSERT OR REPLACE INTO timer_entries (id, timer_name, scheduled_time, payload, interval_ms, status, created_at)
				 VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
			).run(
				id,
				timerName,
				scheduledTimeSec,
				payload !== undefined ? JSON.stringify(payload) : null,
				intervalMs ?? null,
				now,
			);

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const getHandler = async (c: Context) => {
		try {
			const body: { timerName: string; id: string } = await c.req.json();
			const { timerName, id } = body;

			const row = db
				.prepare(
					`SELECT id, scheduled_time, payload, interval_ms FROM timer_entries
					 WHERE timer_name = ? AND id = ? AND status = 'pending'`,
				)
				.get(timerName, id) as
				| {
						id: string;
						scheduled_time: number;
						payload: string | null;
						interval_ms: number | null;
				  }
				| undefined;

			if (!row) {
				return c.json({ timer: null });
			}

			return c.json({
				timer: {
					id: row.id,
					scheduledTime: row.scheduled_time * 1000,
					payload: row.payload ? JSON.parse(row.payload) : undefined,
					intervalMs: row.interval_ms ?? undefined,
				},
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const deleteHandler = async (c: Context) => {
		try {
			const body: { timerName: string; id: string } = await c.req.json();
			const { timerName, id } = body;

			db.prepare(
				`DELETE FROM timer_entries WHERE timer_name = ? AND id = ?`,
			).run(timerName, id);

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	return {
		setHandler,
		getHandler,
		deleteHandler,
	};
}

export interface TimerProcessor {
	start: () => void;
	stop: () => void;
}

export function createTimerProcessor(
	db: SqliteDatabase,
	workerUrl: string,
): TimerProcessor {
	let interval: ReturnType<typeof setInterval> | null = null;

	async function processTimers(): Promise<void> {
		const now = Math.floor(Date.now() / 1000);

		const rows = db
			.prepare(
				`SELECT id, timer_name, scheduled_time, payload, interval_ms
				 FROM timer_entries
				 WHERE status = 'pending' AND scheduled_time <= ?
				 ORDER BY scheduled_time ASC
				 LIMIT 50`,
			)
			.all(now) as Array<{
			id: string;
			timer_name: string;
			scheduled_time: number;
			payload: string | null;
			interval_ms: number | null;
		}>;

		for (const row of rows) {
			const startTime = Date.now();
			try {
				const response = await fetch(workerUrl, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Ploy-Timer-Fire": "true",
						"X-Ploy-Timer-Id": row.id,
						"X-Ploy-Timer-Name": row.timer_name,
						"X-Ploy-Timer-Time": String(row.scheduled_time * 1000),
					},
					body: JSON.stringify({
						scheduledTime: row.scheduled_time * 1000,
						payload: row.payload ? JSON.parse(row.payload) : undefined,
						intervalMs: row.interval_ms ?? undefined,
					}),
				});

				const durationMs = Date.now() - startTime;

				if (response.ok) {
					if (row.interval_ms) {
						// Recurring timer: reschedule at next interval
						const nextTimeSec =
							row.scheduled_time + Math.floor(row.interval_ms / 1000);
						db.prepare(
							`UPDATE timer_entries SET scheduled_time = ? WHERE id = ? AND timer_name = ?`,
						).run(nextTimeSec, row.id, row.timer_name);
					} else {
						// One-shot timer: mark as fired
						db.prepare(
							`UPDATE timer_entries SET status = 'fired' WHERE id = ? AND timer_name = ?`,
						).run(row.id, row.timer_name);
					}

					db.prepare(
						`INSERT INTO timer_executions (timer_id, timer_name, scheduled_time, status, duration_ms, created_at)
						 VALUES (?, ?, ?, 'completed', ?, ?)`,
					).run(row.id, row.timer_name, row.scheduled_time, durationMs, now);
				} else {
					db.prepare(
						`INSERT INTO timer_executions (timer_id, timer_name, scheduled_time, status, error, duration_ms, created_at)
						 VALUES (?, ?, ?, 'failed', ?, ?, ?)`,
					).run(
						row.id,
						row.timer_name,
						row.scheduled_time,
						`HTTP ${String(response.status)}`,
						durationMs,
						now,
					);

					// Retry with backoff: push scheduled_time forward by 5 seconds
					db.prepare(
						`UPDATE timer_entries SET scheduled_time = ? WHERE id = ? AND timer_name = ?`,
					).run(now + 5, row.id, row.timer_name);
				}
			} catch (err) {
				const durationMs = Date.now() - startTime;
				const errorMessage = err instanceof Error ? err.message : String(err);

				db.prepare(
					`INSERT INTO timer_executions (timer_id, timer_name, scheduled_time, status, error, duration_ms, created_at)
					 VALUES (?, ?, ?, 'failed', ?, ?, ?)`,
				).run(
					row.id,
					row.timer_name,
					row.scheduled_time,
					errorMessage,
					durationMs,
					now,
				);

				db.prepare(
					`UPDATE timer_entries SET scheduled_time = ? WHERE id = ? AND timer_name = ?`,
				).run(now + 5, row.id, row.timer_name);
			}
		}
	}

	return {
		start() {
			if (interval) {
				return;
			}
			interval = setInterval(() => {
				processTimers().catch(() => {});
			}, 1000);
		},
		stop() {
			if (interval) {
				clearInterval(interval);
				interval = null;
			}
		},
	};
}
