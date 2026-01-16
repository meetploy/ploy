import { useState } from "react";

import { SqlCodeMirror, type TableSchema } from "./sql-codemirror";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof SqlCodeMirror> = {
	title: "SQL/SqlCodeMirror",
	component: SqlCodeMirror,
	parameters: {
		layout: "padded",
	},
	tags: ["autodocs"],
};

export default meta;
type Story = StoryObj<typeof meta>;

const sampleSchema: TableSchema[] = [
	{
		name: "users",
		columns: [
			{ name: "id", type: "INTEGER", notNull: true, primaryKey: true },
			{ name: "email", type: "TEXT", notNull: true, primaryKey: false },
			{ name: "name", type: "TEXT", notNull: false, primaryKey: false },
			{
				name: "created_at",
				type: "DATETIME",
				notNull: true,
				primaryKey: false,
			},
		],
	},
	{
		name: "posts",
		columns: [
			{ name: "id", type: "INTEGER", notNull: true, primaryKey: true },
			{ name: "user_id", type: "INTEGER", notNull: true, primaryKey: false },
			{ name: "title", type: "TEXT", notNull: true, primaryKey: false },
			{ name: "content", type: "TEXT", notNull: false, primaryKey: false },
			{ name: "published", type: "BOOLEAN", notNull: true, primaryKey: false },
		],
	},
];

function SqlCodeMirrorWithState(
	props: Omit<Parameters<typeof SqlCodeMirror>[0], "value" | "onChange">,
) {
	const [value, setValue] = useState("SELECT * FROM users LIMIT 10;");
	return <SqlCodeMirror {...props} value={value} onChange={setValue} />;
}

export const Default: Story = {
	render: () => <SqlCodeMirrorWithState />,
};

export const WithSchema: Story = {
	render: () => <SqlCodeMirrorWithState schema={sampleSchema} />,
};

export const WithExecuteHandler: Story = {
	render: () => (
		<SqlCodeMirrorWithState
			schema={sampleSchema}
			onExecute={() => {
				console.log("Execute query!");
			}}
		/>
	),
};

export const CustomPlaceholder: Story = {
	render: () => (
		<SqlCodeMirrorWithState
			placeholder="Enter your SQL query here..."
			schema={sampleSchema}
		/>
	),
};

export const CustomClassName: Story = {
	render: () => (
		<SqlCodeMirrorWithState className="shadow-lg" schema={sampleSchema} />
	),
};
