import type Database from "better-sqlite3";
import type { Context } from "hono";

export interface AlarmEntry {
	id: string;
	alarm_name: string;
	scheduled_time: number;
	payload: string | null;
	status: string;
	created_at: number;
}

export function createAlarmHandlers(db: Database.Database) {
	const setHandler = async (c: Context) => {
		try {
			const body: {
				alarmName: string;
				id: string;
				scheduledTime: number;
				payload?: unknown;
			} = await c.req.json();
			const { alarmName, id, scheduledTime, payload } = body;

			const now = Math.floor(Date.now() / 1000);
			const scheduledTimeSec = Math.floor(scheduledTime / 1000);

			db.prepare(
				`INSERT OR REPLACE INTO alarm_entries (id, alarm_name, scheduled_time, payload, status, created_at)
				 VALUES (?, ?, ?, ?, 'pending', ?)`,
			).run(
				id,
				alarmName,
				scheduledTimeSec,
				payload !== undefined ? JSON.stringify(payload) : null,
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
			const body: { alarmName: string; id: string } = await c.req.json();
			const { alarmName, id } = body;

			const row = db
				.prepare(
					`SELECT id, scheduled_time, payload FROM alarm_entries
					 WHERE alarm_name = ? AND id = ? AND status = 'pending'`,
				)
				.get(alarmName, id) as
				| { id: string; scheduled_time: number; payload: string | null }
				| undefined;

			if (!row) {
				return c.json({ alarm: null });
			}

			return c.json({
				alarm: {
					id: row.id,
					scheduledTime: row.scheduled_time * 1000,
					payload: row.payload ? JSON.parse(row.payload) : undefined,
				},
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const deleteHandler = async (c: Context) => {
		try {
			const body: { alarmName: string; id: string } = await c.req.json();
			const { alarmName, id } = body;

			db.prepare(
				`DELETE FROM alarm_entries WHERE alarm_name = ? AND id = ?`,
			).run(alarmName, id);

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

export interface AlarmProcessor {
	start: () => void;
	stop: () => void;
}

export function createAlarmProcessor(
	db: Database.Database,
	workerUrl: string,
): AlarmProcessor {
	let interval: ReturnType<typeof setInterval> | null = null;

	async function processAlarms(): Promise<void> {
		const now = Math.floor(Date.now() / 1000);

		const rows = db
			.prepare(
				`SELECT id, alarm_name, scheduled_time, payload
				 FROM alarm_entries
				 WHERE status = 'pending' AND scheduled_time <= ?
				 ORDER BY scheduled_time ASC
				 LIMIT 50`,
			)
			.all(now) as Array<{
			id: string;
			alarm_name: string;
			scheduled_time: number;
			payload: string | null;
		}>;

		for (const row of rows) {
			const startTime = Date.now();
			try {
				const response = await fetch(workerUrl, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Ploy-Alarm-Fire": "true",
						"X-Ploy-Alarm-Id": row.id,
						"X-Ploy-Alarm-Name": row.alarm_name,
						"X-Ploy-Alarm-Time": String(row.scheduled_time * 1000),
					},
					body: JSON.stringify({
						scheduledTime: row.scheduled_time * 1000,
						payload: row.payload ? JSON.parse(row.payload) : undefined,
					}),
				});

				const durationMs = Date.now() - startTime;

				if (response.ok) {
					db.prepare(
						`UPDATE alarm_entries SET status = 'fired' WHERE id = ? AND alarm_name = ?`,
					).run(row.id, row.alarm_name);

					db.prepare(
						`INSERT INTO alarm_executions (alarm_id, alarm_name, scheduled_time, status, duration_ms, created_at)
						 VALUES (?, ?, ?, 'completed', ?, ?)`,
					).run(row.id, row.alarm_name, row.scheduled_time, durationMs, now);
				} else {
					db.prepare(
						`INSERT INTO alarm_executions (alarm_id, alarm_name, scheduled_time, status, error, duration_ms, created_at)
						 VALUES (?, ?, ?, 'failed', ?, ?, ?)`,
					).run(
						row.id,
						row.alarm_name,
						row.scheduled_time,
						`HTTP ${String(response.status)}`,
						durationMs,
						now,
					);

					// Retry with backoff: push scheduled_time forward by 5 seconds
					db.prepare(
						`UPDATE alarm_entries SET scheduled_time = ? WHERE id = ? AND alarm_name = ?`,
					).run(now + 5, row.id, row.alarm_name);
				}
			} catch (err) {
				const durationMs = Date.now() - startTime;
				const errorMessage = err instanceof Error ? err.message : String(err);

				db.prepare(
					`INSERT INTO alarm_executions (alarm_id, alarm_name, scheduled_time, status, error, duration_ms, created_at)
					 VALUES (?, ?, ?, 'failed', ?, ?, ?)`,
				).run(
					row.id,
					row.alarm_name,
					row.scheduled_time,
					errorMessage,
					durationMs,
					now,
				);

				db.prepare(
					`UPDATE alarm_entries SET scheduled_time = ? WHERE id = ? AND alarm_name = ?`,
				).run(now + 5, row.id, row.alarm_name);
			}
		}
	}

	return {
		start() {
			if (interval) {
				return;
			}
			interval = setInterval(() => {
				processAlarms().catch(() => {});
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
