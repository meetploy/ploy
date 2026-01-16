import { SqlResultsTable } from "./sql-results-table";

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
