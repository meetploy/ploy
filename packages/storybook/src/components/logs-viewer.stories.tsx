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
		showWallTime: {
			control: "boolean",
			description:
				"Whether to show wall time after the message (for HTTP logs)",
		},
		autoScroll: {
			control: "boolean",
			description: "Whether to auto-scroll to the bottom when new logs appear",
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
			},
		},
	},
];

export const BuildLogs: Story = {
	args: {
		logs: buildLogs,
		parseAnsi: true,
		summaryFields: [buildCommandField],
		emptyMessage: "No build logs available",
	},
};

export const LiveLogs: Story = {
	args: {
		logs: liveLogs,
		summaryFields: [requestUrlField],
		emptyMessage: "No runtime logs yet",
	},
};

export const RequestLogs: Story = {
	args: {
		logs: requestLogs,
		summaryFields: [httpStatusField, httpMethodField],
		showWallTime: true,
		emptyMessage: "No requests yet",
	},
};

export const Loading: Story = {
	args: {
		logs: [],
		isLoading: true,
	},
};

export const Empty: Story = {
	args: {
		logs: [],
		emptyMessage: "No logs to display",
	},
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
	},
};
