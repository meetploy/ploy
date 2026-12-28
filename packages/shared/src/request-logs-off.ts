/**
 * What a person has to know before turning request logs off. The dashboard and
 * the CLI show all of it before they ask for a confirmation.
 */
export function requestLogsOffText(retentionDays: number): {
	summary: string;
	items: { label: string; text: string }[];
} {
	return {
		summary:
			"While request logs are off, Ploy records no request of this project: no IP address, URL, browser, visitor, request ID or trace ID. Requests are only counted per hour, for your bill and the charts. Nothing that is stored is deleted.",
		items: [
			{
				label: "What is stored already",
				text: `Request logs, console lines and web analytics stay until they are ${retentionDays} days old, and the content of received email until it is 30 days old. Queue messages, workflow and cron runs and the list of emails have no end date. Backups keep everything for up to seven more days.`,
			},
			{
				label: "What stays as it is",
				text: "Console lines, queue messages, runs, email, AI usage, accounts and sessions are still recorded with their exact time, because they are the work of your app. Whatever your app writes about a caller stays, too.",
			},
			{
				label: "Request logs and visitors",
				text: "There are no new entries for single requests, paths, visitors or response times. Console lines no longer belong to a request, and failed requests are counted without their cause.",
			},
			{
				label: "Web and product analytics",
				text: "They record nothing while request logs are off. Their settings stay, also how long product analytics are kept.",
			},
			{
				label: "Ploy Auth",
				text: "It cannot block abusive IP addresses, and auth hooks get no IP address. Sign-in limits work as before.",
			},
			{
				label: "Providers outside Ploy",
				text: "File storage, database, mail and AI providers and the bot check at sign-up keep their own records.",
			},
		],
	};
}
