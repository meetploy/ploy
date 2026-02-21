import type { Ploy, ScheduledEvent } from "@meetploy/types";

let lastCronRun: { cron: string; time: string } | null = null;
let cronRunCount = 0;

export default {
	async fetch(request) {
		const url = new URL(request.url);

		if (url.pathname === "/status") {
			return Response.json({
				lastCronRun,
				cronRunCount,
			});
		}

		const baseUrl = new URL(request.url).origin;
		const doc = `# Cron Simple Example

## Available Routes

### GET /status
Check the last cron execution status.

\`\`\`bash
curl ${baseUrl}/status
\`\`\`

## Cron Triggers

- \`EVERY_MINUTE\`: Runs every minute (\`* * * * *\`)
`;
		return new Response(doc, {
			headers: { "Content-Type": "text/markdown" },
		});
	},

	async scheduled(event: ScheduledEvent) {
		cronRunCount++;
		lastCronRun = {
			cron: event.cron,
			time: new Date(event.scheduledTime).toISOString(),
		};
		// eslint-disable-next-line no-console
		console.log(
			`PLOY_CRON_TEST: scheduled handler fired, cron=${event.cron}, scheduledTime=${event.scheduledTime}, count=${cronRunCount}`,
		);
	},
} satisfies Ploy;
