/**
 * What a person has to know before turning request logs off. The dashboard and
 * the CLI show all of it before they ask for a confirmation.
 */
export interface RequestLogsOffSection {
	title: string;
	items: { label: string; text: string }[];
}

export const REQUEST_LOGS_OFF_SUMMARY =
	"Requests are only counted for your bill. Ploy stores nothing about a caller: no IP address, URL, browser or visitor ID, and no time more exact than the full hour.";

export const REQUEST_LOGS_OFF_SECTIONS: readonly RequestLogsOffSection[] = [
	{
		title: "Stored data is deleted",
		items: [
			{
				label: "Request data of this project",
				text: "What is stored about its requests so far is deleted for good, after it is billed. Turning request logs on again does not bring it back.",
			},
			{
				label: "Web and product analytics",
				text: "Their visits, events, people and links are deleted for good too. Their settings stay.",
			},
			{
				label: "Console lines, errors and charts",
				text: "They stay, with the full hour and without the URL and IDs of their requests.",
			},
			{
				label: "Queue messages, runs and emails",
				text: "They stay, with the full hour and a new ID. Links to them stop working, and your app cannot look up a workflow run from before by its ID any more.",
			},
			{
				label: "Projects that yours has called",
				text: "Calls through a service binding stay in their logs without your project's name. Calls over a public address are deleted there when they are too old to be kept.",
			},
			{
				label: "Database backups",
				text: "They keep the deleted data for up to seven more days.",
			},
		],
	},
	{
		title: "Exceptions",
		items: [
			{
				label: "Waiting work",
				text: "Delayed queue messages, timers, sleeping workflows and runs in progress keep their exact time while they need it. Then only the full hour is left. What was started before the change gets its new ID up to four hours after it ends.",
			},
			{
				label: "Cache and state entries that expire",
				text: "They keep the exact time at which they expire, and are deleted within an hour after it.",
			},
			{
				label: "Cached pages of Next.js",
				text: "They keep the exact time at which they were made while they are cached, at most seven days. When a tag was revalidated is kept for 30 days.",
			},
			{
				label: "Sign-in codes, links and replaced tokens",
				text: "Ploy Auth keeps their exact time only while they are valid. Accounts and sessions have the full hour.",
			},
			{
				label: "Providers outside Ploy",
				text: "File storage, mail providers, the AI gateway, Turso databases and Cloudflare Turnstile keep their own records and know exact times.",
			},
			{
				label: "What your app writes itself",
				text: "Its console lines, databases and queue messages stay as your app wrote them. The email log keeps sender, recipient and subject.",
			},
		],
	},
	{
		title: "What it costs you",
		items: [
			{
				label: "Request logs and visitors",
				text: "There are no single requests, paths, visitors or response times. Charts of requests, errors, bandwidth and CPU time go on, per hour.",
			},
			{
				label: "Web and product analytics",
				text: "They cannot be used, because they store the time of each visit.",
			},
			{
				label: "Sign-in limits",
				text: "Limits per IP address, account and email address are weaker: each server counts for itself and starts over with a new release of Ploy.",
			},
			{
				label: "Abusive IP addresses",
				text: "Ploy Auth cannot block them.",
			},
			{
				label: "Sessions",
				text: "An idle session of Ploy Auth can last up to two hours longer.",
			},
			{
				label: "Error alerts",
				text: "They wait for the full hour, so an alert can arrive up to about 65 minutes after the error.",
			},
			{
				label: "Logs, queues, workflows, crons and email",
				text: "They show the full hour only, without an order within it. Logs cannot be filtered by request or run.",
			},
			{
				label: "What your app receives",
				text: "The timestamp of a queue message is the full hour, and auth hooks get no IP address.",
			},
			{
				label: "AI usage",
				text: "It cannot be told apart by label or tenant.",
			},
		],
	},
];
