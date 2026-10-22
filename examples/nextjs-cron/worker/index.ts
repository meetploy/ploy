// Worker entry paired with the Next.js frontend. The builder bundles this file
// as the Ploy handlers module (handlers.js), so its `scheduled` handler
// receives cron triggers in production, where the deployed worker module is
// the Next.js server itself.

export default {
	async fetch(): Promise<Response> {
		return Response.json({ source: "worker-fetch" });
	},

	async scheduled(event, env): Promise<void> {
		await env.DB.prepare(
			`CREATE TABLE IF NOT EXISTS cron_ticks (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				cron TEXT NOT NULL,
				scheduled_time INTEGER NOT NULL
			)`,
		).run();

		await env.DB.prepare(
			"INSERT INTO cron_ticks (cron, scheduled_time) VALUES (?, ?)",
		)
			.bind(event.cron, event.scheduledTime)
			.run();

		// eslint-disable-next-line no-console
		console.log(
			`PLOY_CRON_TEST: scheduled handler fired, cron=${event.cron}, scheduledTime=${event.scheduledTime}`,
		);
	},
} satisfies Ploy;
