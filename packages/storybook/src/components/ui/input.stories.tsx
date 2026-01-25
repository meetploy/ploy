import { Mail, Search, Eye } from "lucide-react";

import { Input } from "./input";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof Input> = {
	title: "UI/Input",
	component: Input,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
	argTypes: {
		inputSize: {
			control: "select",
			options: ["sm", "md", "lg"],
		},
	},
};

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
	args: {
		placeholder: "Enter text...",
	},
};

export const WithLabel: Story = {
	args: {
		label: "Email",
		placeholder: "you@example.com",
	},
};

export const WithError: Story = {
	args: {
		label: "Email",
		placeholder: "you@example.com",
		error: "Please enter a valid email address",
	},
};

export const WithLeftIcon: Story = {
	args: {
		placeholder: "Search...",
		leftIcon: Search,
	},
};

export const WithRightContent: Story = {
	args: {
		label: "Password",
		type: "password",
		placeholder: "Enter password",
		rightContent: (
			<button
				type="button"
				className="p-1 hover:bg-white/10 rounded transition-colors"
			>
				<Eye className="w-4 h-4 text-gray-400" />
			</button>
		),
	},
};

export const FullExample: Story = {
	args: {
		label: "Email Address",
		placeholder: "you@example.com",
		leftIcon: Mail,
	},
};

export const Sizes: Story = {
	render: () => (
		<div className="space-y-4 w-80">
			<Input inputSize="sm" placeholder="Small input" />
			<Input inputSize="md" placeholder="Medium input (default)" />
			<Input inputSize="lg" placeholder="Large input" />
		</div>
	),
};

export const Disabled: Story = {
	args: {
		label: "Disabled Input",
		placeholder: "Cannot edit",
		disabled: true,
	},
};

export const LightAndDark: Story = {
	render: () => (
		<div className="flex gap-8">
			<div className="p-8 rounded-lg bg-white w-80">
				<p className="text-sm text-gray-500 mb-4">Light Mode</p>
				<div className="space-y-4">
					<Input label="Email" placeholder="you@example.com" leftIcon={Mail} />
					<Input
						label="Search"
						placeholder="Search..."
						leftIcon={Search}
						error="No results found"
					/>
				</div>
			</div>
			<div className="dark p-8 rounded-lg bg-[#0a0a0a] w-80">
				<p className="text-sm text-gray-500 mb-4">Dark Mode</p>
				<div className="space-y-4">
					<Input label="Email" placeholder="you@example.com" leftIcon={Mail} />
					<Input
						label="Search"
						placeholder="Search..."
						leftIcon={Search}
						error="No results found"
					/>
				</div>
			</div>
		</div>
	),
};
