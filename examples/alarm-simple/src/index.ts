import type { AlarmBinding, Ploy } from "@meetploy/types";

interface Env {
	REMINDERS: AlarmBinding;
}

const alarmLog: Array<{
	id: string;
	scheduledTime: number;
	payload: unknown;
	firedAt: number;
	intervalMs?: number;
}> = [];

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		if (url.pathname === "/set" && request.method === "POST") {
			const body = (await request.json()) as {
				id: string;
				delayMs: number;
				payload?: unknown;
				intervalMs?: number;
			};
			const scheduledTime = Date.now() + body.delayMs;
			await env.REMINDERS.set(body.id, scheduledTime, {
				payload: body.payload,
				intervalMs: body.intervalMs,
			});
			return Response.json({ success: true, id: body.id, scheduledTime });
		}

		if (url.pathname === "/get" && request.method === "POST") {
			const body = (await request.json()) as { id: string };
			const alarm = await env.REMINDERS.get(body.id);
			return Response.json({ alarm });
		}

		if (url.pathname === "/delete" && request.method === "POST") {
			const body = (await request.json()) as { id: string };
			await env.REMINDERS.delete(body.id);
			return Response.json({ success: true });
		}

		if (url.pathname === "/log") {
			return Response.json({ entries: alarmLog });
		}

		const baseUrl = url.origin;
		const doc = `# Alarm Simple Example

## Available Routes

### POST /set
Schedule an alarm.
\`\`\`bash
curl -X POST ${baseUrl}/set -H "Content-Type: application/json" \\
  -d '{"id": "reminder-1", "delayMs": 5000, "payload": {"msg": "hello"}}'
\`\`\`

### POST /get
Get alarm details.
\`\`\`bash
curl -X POST ${baseUrl}/get -H "Content-Type: application/json" \\
  -d '{"id": "reminder-1"}'
\`\`\`

### POST /delete
Delete a scheduled alarm.
\`\`\`bash
curl -X POST ${baseUrl}/delete -H "Content-Type: application/json" \\
  -d '{"id": "reminder-1"}'
\`\`\`

### GET /log
View all fired alarm events.
\`\`\`bash
curl ${baseUrl}/log
\`\`\`
`;
		return new Response(doc, {
			headers: { "Content-Type": "text/markdown" },
		});
	},

	async alarm(event, env) {
		alarmLog.push({
			id: event.id,
			scheduledTime: event.scheduledTime,
			payload: event.payload,
			firedAt: Date.now(),
			intervalMs: event.intervalMs,
		});
		// eslint-disable-next-line no-console
		console.log(
			`PLOY_ALARM_TEST: alarm fired, id=${event.id}, scheduledTime=${event.scheduledTime}, payload=${JSON.stringify(event.payload)}`,
		);
	},
} satisfies Ploy<Env>;
