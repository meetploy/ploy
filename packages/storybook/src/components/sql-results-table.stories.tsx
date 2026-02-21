import { SqlResultsTable } from "./sql-results-table";

import type { ColumnDefinition } from "./sql-results-table";
import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof SqlResultsTable> = {
	title: "SQL/SqlResultsTable",
	component: SqlResultsTable,
	parameters: {
		layout: "padded",
	},
	tags: ["autodocs"],
};

export default meta;
type Story = StoryObj<typeof meta>;

// Sample user data with mixed types
const sampleUserData = [
	{
		id: 1,
		name: "Alice Johnson",
		email: "alice@example.com",
		role: "Admin",
		is_verified: true,
		status: "Active",
		last_login: "2024-01-23T09:15:00Z",
		created_at: "2023-05-10T14:00:00Z",
	},
	{
		id: 2,
		name: "Bob Smith",
		email: "bob@example.com",
		role: "Editor",
		is_verified: true,
		status: "Active",
		last_login: "2024-01-22T14:30:00Z",
		created_at: "2023-06-15T09:30:00Z",
	},
	{
		id: 3,
		name: "Carol Williams",
		email: null,
		role: "Viewer",
		is_verified: false,
		status: "Inactive",
		last_login: "2023-12-15T11:20:00Z",
		created_at: "2023-08-20T16:45:00Z",
	},
	{
		id: 4,
		name: "David Brown",
		email: "david@example.com",
		role: null,
		is_verified: true,
		status: "Active",
		last_login: "2024-01-23T08:45:00Z",
		created_at: "2023-09-05T10:15:00Z",
	},
	{
		id: 5,
		name: "Eva Davis",
		email: "eva@example.com",
		role: "Admin",
		is_verified: null,
		status: "Pending",
		last_login: null,
		created_at: "2023-10-12T13:20:00Z",
	},
];

const userColumns: ColumnDefinition[] = [
	{ key: "id", label: "ID", type: "number" },
	{ key: "name", label: "Name", type: "string" },
	{ key: "email", label: "Email", type: "string" },
	{ key: "role", label: "Role", type: "string" },
	{ key: "is_verified", label: "Verified", type: "bool" },
	{ key: "status", label: "Status", type: "string" },
	{ key: "last_login", label: "Last Login", type: "date" },
	{ key: "created_at", label: "Created", type: "date" },
];

export const UsersTable: Story = {
	args: {
		results: sampleUserData,
		columns: userColumns,
		title: "Users Table Results",
		meta: {
			duration: 12.45,
			rows_read: 5,
			rows_written: 0,
		},
		onExportCsv: () => {
			alert("Export CSV clicked");
		},
		onExportJson: () => {
			alert("Export JSON clicked");
		},
	},
};

export const WithResults: Story = {
	args: {
		results: [
			{
				id: 1,
				email: "alice@example.com",
				name: "Alice",
				created_at: "2024-01-15T10:30:00Z",
			},
			{
				id: 2,
				email: "bob@example.com",
				name: "Bob",
				created_at: "2024-01-16T14:20:00Z",
			},
			{
				id: 3,
				email: "charlie@example.com",
				name: "Charlie",
				created_at: "2024-01-17T09:00:00Z",
			},
		],
		meta: {
			duration: 2.45,
			rows_read: 3,
			rows_written: 0,
		},
	},
};

export const EmptyResults: Story = {
	args: {
		results: [],
		meta: {
			duration: 1.23,
			rows_read: 0,
			rows_written: 0,
		},
	},
};

export const WithError: Story = {
	args: {
		results: [],
		meta: {
			duration: 0.5,
			rows_read: 0,
			rows_written: 0,
		},
		error: "SQLITE_ERROR: no such table: nonexistent_table",
	},
};

export const WithRowsAffected: Story = {
	args: {
		results: [],
		meta: {
			duration: 5.67,
			rows_read: 0,
			rows_written: 10,
		},
	},
};

export const WithNullValues: Story = {
	args: {
		results: [
			{ id: 1, name: "Alice", bio: null },
			{ id: 2, name: "Bob", bio: "Software engineer" },
			{ id: 3, name: null, bio: null },
		],
		meta: {
			duration: 1.89,
			rows_read: 3,
			rows_written: 0,
		},
	},
};

export const WithObjectValues: Story = {
	args: {
		results: [
			{ id: 1, metadata: { role: "admin", permissions: ["read", "write"] } },
			{ id: 2, metadata: { role: "user", permissions: ["read"] } },
		],
		meta: {
			duration: 3.21,
			rows_read: 2,
			rows_written: 0,
		},
	},
};

// Generate large dataset for pagination testing
const generateLargeDataset = (count: number) => {
	return Array.from({ length: count }, (_, i) => ({
		id: i + 1,
		name: `User ${String(i + 1)}`,
		email: `user${String(i + 1)}@example.com`,
		active: i % 3 !== 0,
		score: Math.floor(Math.random() * 100),
		created_at: new Date(
			Date.now() - Math.random() * 365 * 24 * 60 * 60 * 1000,
		).toISOString(),
	}));
};

export const WithPagination: Story = {
	args: {
		results: generateLargeDataset(100),
		title: "Large Dataset with Pagination",
		pageSize: 10,
		meta: {
			duration: 45.67,
			rows_read: 100,
			rows_written: 0,
		},
	},
};

export const BooleanColumns: Story = {
	args: {
		results: [
			{ id: 1, feature: "Dark Mode", enabled: true, premium: false },
			{ id: 2, feature: "Notifications", enabled: true, premium: true },
			{ id: 3, feature: "Analytics", enabled: false, premium: true },
			{ id: 4, feature: "API Access", enabled: null, premium: false },
		],
		columns: [
			{ key: "id", label: "ID", type: "number" },
			{ key: "feature", label: "Feature", type: "string" },
			{ key: "enabled", label: "Enabled", type: "bool" },
			{ key: "premium", label: "Premium", type: "bool" },
		],
		meta: {
			duration: 1.5,
			rows_read: 4,
			rows_written: 0,
		},
	},
};

export const WithoutMeta: Story = {
	args: {
		results: [
			{ id: 1, name: "Item 1", value: 100 },
			{ id: 2, name: "Item 2", value: 200 },
		],
		title: "Results Without Meta",
	},
};
