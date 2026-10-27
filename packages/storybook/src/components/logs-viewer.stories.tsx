import { expect, userEvent, within } from "@storybook/test";
import { useState } from "react";

import {
	LogsViewer,
	httpStatusField,
	httpMethodField,
	buildCommandField,
	requestUrlField,
	type LogEntry,
} from "./logs-viewer";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof LogsViewer> = {
	title: "Components/LogsViewer",
	component: LogsViewer,
	parameters: {
		layout: "padded",
	},
	argTypes: {
		parseAnsi: {
			control: "boolean",
			description: "Whether to parse ANSI escape codes in messages",
		},
		showTimings: {
			control: "boolean",
			description:
				"Whether to show wall and CPU time after the message (for HTTP logs)",
		},
		autoScroll: {
			control: "boolean",
			description: "Whether to auto-scroll to the bottom when new logs appear",
		},
		showHeader: {
			control: "boolean",
			description: "Whether to show the header with title and count",
		},
	},
};

export default meta;
type Story = StoryObj<typeof LogsViewer>;

const buildLogs: LogEntry[] = [
	{
		id: "1",
		createdAt: new Date().toISOString(),
		level: "info",
		command: "install",
		message: { message: "Installing dependencies..." },
	},
	{
		id: "2",
		createdAt: new Date().toISOString(),
		level: "info",
		command: "install",
		message: { message: "\x1b[32mSuccess!\x1b[0m Installed 150 packages" },
	},
	{
		id: "3",
		createdAt: new Date().toISOString(),
		level: "info",
		command: "build",
		message: { message: "Building project..." },
	},
	{
		id: "4",
		createdAt: new Date().toISOString(),
		level: "warning",
		command: "build",
		message: { message: "\x1b[33mWarning:\x1b[0m Unused variable 'foo'" },
	},
	{
		id: "5",
		createdAt: new Date().toISOString(),
		level: "info",
		command: "build",
		message: { message: "\x1b[32mBuild completed\x1b[0m in 12.5s" },
	},
];

const liveLogs: LogEntry[] = [
	{
		id: "1",
		timestamp: new Date().toISOString(),
		level: "info",
		requestUrl: "/api/users",
		message: { message: "Fetching user data" },
	},
	{
		id: "2",
		timestamp: new Date().toISOString(),
		level: "log",
		requestUrl: "/api/users",
		message: { payload: { userId: 123, action: "login" } },
	},
	{
		id: "3",
		timestamp: new Date().toISOString(),
		level: "error",
		requestUrl: "/api/posts",
		message: { message: "Database connection failed" },
	},
	{
		id: "4",
		timestamp: new Date().toISOString(),
		level: "warn",
		requestUrl: "/api/health",
		message: { message: "High memory usage detected" },
	},
];

const requestLogs: LogEntry[] = [
	{
		id: "1",
		timestamp: new Date().toISOString(),
		level: "info",
		message: {
			http: {
				method: "GET",
				path: "/api/users",
				statusCode: 200,
				wallTime: 45.32,
				cpuTime: 3,
				requestSize: 0,
				responseSize: 18_432,
			},
		},
	},
	{
		id: "1-internal",
		timestamp: new Date().toISOString(),
		level: "info",
		message: {
			http: {
				method: "GET",
				path: "/api/users/42",
				statusCode: 200,
				wallTime: 6.18,
				cpuTime: 2,
				requestSize: 0,
				responseSize: 512,
				caller: {
					deploymentId: "dpl_web_01",
					projectId: "prj_web",
					projectName: "web",
				},
			},
		},
	},
	{
		id: "1-cron",
		timestamp: new Date().toISOString(),
		level: "info",
		message: {
			http: {
				method: "POST",
				path: "/_ploy/cron/trigger",
				statusCode: 200,
				wallTime: 344,
				cpuTime: 1,
				requestSize: 0,
				responseSize: 32,
				trigger: "cron",
			},
		},
	},
	{
		id: "1-queue",
		timestamp: new Date().toISOString(),
		level: "info",
		message: {
			http: {
				method: "POST",
				path: "/_ploy/queue/message",
				statusCode: 200,
				wallTime: 52.4,
				cpuTime: 3,
				requestSize: 128,
				responseSize: 16,
				trigger: "queue",
			},
		},
	},
	{
		id: "2",
		timestamp: new Date().toISOString(),
		level: "info",
		message: {
			http: {
				method: "POST",
				path: "/api/auth/login",
				statusCode: 201,
				wallTime: 123.45,
				cpuTime: 41,
				requestSize: 312,
				responseSize: 96,
			},
		},
	},
	{
		id: "3",
		timestamp: new Date().toISOString(),
		level: "warning",
		message: {
			http: {
				method: "GET",
				path: "/api/redirect",
				statusCode: 301,
				wallTime: 12.1,
				cpuTime: 0.4,
				requestSize: 0,
				responseSize: 0,
			},
		},
	},
	{
		id: "4",
		timestamp: new Date().toISOString(),
		level: "error",
		message: {
			http: {
				method: "GET",
				path: "/api/not-found",
				statusCode: 404,
				wallTime: 5.67,
				cpuTime: 2,
				requestSize: 0,
				responseSize: 1_245_184,
			},
		},
	},
	{
		id: "5",
		timestamp: new Date().toISOString(),
		level: "error",
		message: {
			http: {
				method: "POST",
				path: "/api/error",
				statusCode: 500,
				wallTime: 250.0,
				cpuTime: 180,
			},
		},
	},
];

// Generate more realistic runtime logs
const runtimeLogs: LogEntry[] = [];
for (let i = 91; i <= 100; i++) {
	runtimeLogs.push({
		id: `log-${String(i)}-1`,
		timestamp: new Date().toISOString(),
		level: "info",
		requestUrl: "http://testdb-370.ploy.io...",
		message: { message: `Batch ${String(i)}: executing 10 statements...` },
	});
	runtimeLogs.push({
		id: `log-${String(i)}-2`,
		timestamp: new Date().toISOString(),
		level: "info",
		requestUrl: "http://testdb-370.ploy.io...",
		message: { message: `Batch ${String(i)}: got 0 results` },
	});
	runtimeLogs.push({
		id: `log-${String(i)}-3`,
		timestamp: new Date().toISOString(),
		level: "error",
		requestUrl: "http://testdb-370.ploy.io...",
		message: {
			message: `Batch ${String(i)}: db.batch returned empty or null results`,
		},
	});
}
runtimeLogs.push({
	id: "log-final",
	timestamp: new Date().toISOString(),
	level: "info",
	requestUrl: "http://testdb-370.ploy.io...",
	message: {
		message: "Bulk insert complete: expected 1000, actually wrote 0 rows",
	},
});

export const BuildLogs: Story = {
	args: {
		logs: buildLogs,
		parseAnsi: true,
		summaryFields: [buildCommandField],
		emptyMessage: "No build logs available",
		title: "Build Logs",
		className: "h-[350px]",
	},
};

export const LiveLogs: Story = {
	args: {
		logs: liveLogs,
		summaryFields: [requestUrlField],
		emptyMessage: "No runtime logs yet",
		title: "Runtime Logs",
		className: "h-[350px]",
	},
};

export const RequestLogs: Story = {
	args: {
		logs: requestLogs,
		summaryFields: [httpStatusField, httpMethodField],
		showTimings: true,
		emptyMessage: "No requests yet",
		title: "Request Logs",
		className: "h-[350px]",
	},
};

export const RuntimeLogsScrollable: Story = {
	args: {
		logs: runtimeLogs,
		summaryFields: [requestUrlField],
		emptyMessage: "No runtime logs yet",
		title: "Runtime Logs",
		className: "h-[500px]",
	},
};

export const Loading: Story = {
	args: {
		logs: [],
		isLoading: true,
		title: "Logs",
		className: "h-[300px]",
	},
};

export const Empty: Story = {
	args: {
		logs: [],
		emptyMessage: "No logs to display",
		title: "Logs",
		className: "h-[300px]",
	},
};

export const NoHeader: Story = {
	args: {
		logs: liveLogs,
		summaryFields: [requestUrlField],
		showHeader: false,
		className: "h-[300px]",
	},
};

export const LightAndDark: Story = {
	render: () => (
		<div className="flex gap-8">
			<div className="flex-1 p-6 rounded-xl bg-gray-100">
				<p className="text-sm text-gray-600 mb-4 font-medium">Light Mode</p>
				<LogsViewer
					logs={runtimeLogs.slice(0, 12)}
					summaryFields={[requestUrlField]}
					title="Runtime Logs"
					className="h-[400px]"
				/>
			</div>
			<div className="flex-1 dark p-6 rounded-xl bg-[#0a0a0a]">
				<p className="text-sm text-gray-400 mb-4 font-medium">Dark Mode</p>
				<LogsViewer
					logs={runtimeLogs.slice(0, 12)}
					summaryFields={[requestUrlField]}
					title="Runtime Logs"
					className="h-[400px]"
				/>
			</div>
		</div>
	),
};

export const RequestLogsLightAndDark: Story = {
	render: () => (
		<div className="flex gap-8">
			<div className="flex-1 p-6 rounded-xl bg-gray-100">
				<p className="text-sm text-gray-600 mb-4 font-medium">Light Mode</p>
				<LogsViewer
					logs={requestLogs}
					summaryFields={[httpStatusField, httpMethodField]}
					showTimings
					title="Request Logs"
					className="h-[350px]"
				/>
			</div>
			<div className="flex-1 dark p-6 rounded-xl bg-[#0a0a0a]">
				<p className="text-sm text-gray-400 mb-4 font-medium">Dark Mode</p>
				<LogsViewer
					logs={requestLogs}
					summaryFields={[httpStatusField, httpMethodField]}
					showTimings
					title="Request Logs"
					className="h-[350px]"
				/>
			</div>
		</div>
	),
};

export const PayloadFallback: Story = {
	args: {
		logs: [
			{
				id: "1",
				timestamp: new Date().toISOString(),
				level: "info",
				message: {
					payload: {
						message: "This message comes from payload.message",
						extra: "data",
					},
				},
			},
			{
				id: "2",
				timestamp: new Date().toISOString(),
				level: "log",
				message: {
					payload: { noMessageHere: true, someData: [1, 2, 3] },
				},
			},
			{
				id: "3",
				timestamp: new Date().toISOString(),
				level: "debug",
				message: {
					payload:
						"This is a very long string payload that should be truncated because it exceeds the maximum preview length limit...",
				},
			},
		],
		emptyMessage: "No logs",
		title: "Payload Logs",
		className: "h-[300px]",
	},
};

export const RequestAttribution: Story = {
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.selectOptions(
			canvas.getByLabelText("Request attribution"),
			"Cause unknown",
		);
		await expect(
			canvas.queryByText("Application response", { selector: "summary" }),
		).not.toBeInTheDocument();
		await userEvent.selectOptions(
			canvas.getByLabelText("Request attribution"),
			"all",
		);
		await userEvent.click(
			canvas.getByText("Ploy issue", { selector: "summary" }),
		);
		await userEvent.click(
			canvas.getByText("Cause unknown · suspected", { selector: "summary" }),
		);
	},
	args: {
		className: "h-[680px]",
		title: "Request logs",
		showHeader: true,
		showTimings: true,
		summaryFields: [httpStatusField, httpMethodField],
		logs: [
			{
				category: "platform_dependency",
				confidence: "confirmed",
				service: "db",
				code: "timeout",
				responseSource: "platform",
			},
			{
				category: "platform_dependency",
				confidence: "suspected",
				service: "db",
				code: "timeout",
				responseSource: "application",
			},
			{
				category: "application_response",
				confidence: "unknown",
				service: null,
				code: "response_5xx",
				responseSource: "application",
			},
			{
				category: "application_exception",
				confidence: "unknown",
				service: "handler",
				code: "uncaught_exception",
				responseSource: "application",
			},
			{
				category: "unknown",
				confidence: "unknown",
				service: null,
				code: "unknown",
				responseSource: "unknown",
			},
		].map((attribution, index) => ({
			id: `fixture-${index}`,
			level: "error",
			createdAt: "2026-10-09T00:00:00Z",
			message: {
				http: {
					method: index === 4 ? null : "GET",
					path: index === 4 ? null : "/fixture",
					statusCode: 500,
					wallTime: null,
					requestId: `a1000000-0000-4000-8000-00000000000${index}`,
					attribution: {
						version: 1,
						...attribution,
						evidenceIds: ["fixture-event"],
						missingEvidence: index === 4,
						streamState: "complete",
					},
					diagnosticTimeline: [
						{
							eventId: "fixture-event",
							timestamp: "2026-10-09T00:00:00Z",
							service: "edge",
							code: "none",
						},
					],
				},
			},
		})) as LogEntry[],
	},
};

export const AttributionFilterRefresh: Story = {
	args: RequestAttribution.args,
	render: function RefreshFixture(args) {
		const [logs, setLogs] = useState(args.logs);
		return (
			<>
				<button
					onClick={() =>
						setLogs([
							{
								id: "legacy",
								level: "info",
								message: {
									http: {
										method: "GET",
										path: "/legacy",
										statusCode: 200,
										wallTime: null,
									},
								},
							},
						])
					}
				>
					Load legacy requests
				</button>
				<LogsViewer {...args} logs={logs} />
			</>
		);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.selectOptions(
			canvas.getByLabelText("Request attribution"),
			"Ploy issue",
		);
		await userEvent.click(
			canvas.getByRole("button", { name: "Load legacy requests" }),
		);
		await expect(canvas.queryByText("GET 200 /legacy")).not.toBeInTheDocument();
		await userEvent.selectOptions(
			canvas.getByLabelText("Request attribution"),
			"all",
		);
		await expect(canvas.getByText("GET 200 /legacy")).toBeVisible();
	},
};
