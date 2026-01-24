import {
	BrainIcon,
	CodeIcon,
	FunctionSquareIcon,
	Grid3X3Icon,
	PlusIcon,
	SparklesIcon,
} from "lucide-react";

import { Button, TabButton } from "./button";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof Button> = {
	title: "UI/Button",
	component: Button,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
	argTypes: {
		variant: {
			control: "select",
			options: [
				"default",
				"destructive",
				"outline",
				"secondary",
				"ghost",
				"link",
				"icon",
			],
		},
		size: {
			control: "select",
			options: ["default", "sm", "lg", "icon-sm", "icon-md"],
		},
	},
};

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
	args: {
		children: "Button",
	},
};

export const Secondary: Story = {
	args: {
		variant: "secondary",
		children: "Secondary",
	},
};

export const Destructive: Story = {
	args: {
		variant: "destructive",
		children: "Destructive",
	},
};

export const Outline: Story = {
	args: {
		variant: "outline",
		children: "Outline",
	},
};

export const Ghost: Story = {
	args: {
		variant: "ghost",
		children: "Ghost",
	},
};

export const Link: Story = {
	args: {
		variant: "link",
		children: "Link",
	},
};

export const IconButton: Story = {
	name: "Icon Button",
	render: () => (
		<div className="flex gap-2">
			<Button variant="icon" size="icon-sm">
				<PlusIcon />
			</Button>
			<Button variant="icon" size="icon-sm">
				<SparklesIcon />
			</Button>
			<Button variant="icon" size="icon-sm">
				<BrainIcon />
			</Button>
		</div>
	),
};

export const IconButtonLightAndDark: Story = {
	name: "Icon Button (Light & Dark)",
	render: () => (
		<div className="flex gap-8">
			<div className="p-8 rounded-lg bg-white">
				<p className="text-sm text-gray-500 mb-4">Light Mode</p>
				<div className="flex gap-2">
					<Button variant="icon" size="icon-sm">
						<PlusIcon />
					</Button>
					<Button variant="icon" size="icon-sm">
						<SparklesIcon />
					</Button>
					<Button variant="icon" size="icon-sm">
						<BrainIcon />
					</Button>
				</div>
			</div>
			<div className="dark p-8 rounded-lg bg-[#0a0a0a]">
				<p className="text-sm text-gray-500 mb-4">Dark Mode</p>
				<div className="flex gap-2">
					<Button variant="icon" size="icon-sm">
						<PlusIcon />
					</Button>
					<Button variant="icon" size="icon-sm">
						<SparklesIcon />
					</Button>
					<Button variant="icon" size="icon-sm">
						<BrainIcon />
					</Button>
				</div>
			</div>
		</div>
	),
};

export const TabButtons: Story = {
	name: "Tab Buttons",
	render: () => (
		<div className="flex items-center gap-1">
			<TabButton active>
				<Grid3X3Icon className="size-4" />
				All Models
			</TabButton>
			<TabButton>
				<BrainIcon className="size-4" />
				Intelligence
			</TabButton>
			<TabButton>
				<CodeIcon className="size-4" />
				Coding
			</TabButton>
			<TabButton>
				<FunctionSquareIcon className="size-4" />
				Math
			</TabButton>
		</div>
	),
};

export const TabButtonsLightAndDark: Story = {
	name: "Tab Buttons (Light & Dark)",
	render: () => (
		<div className="flex gap-8">
			<div className="p-8 rounded-lg bg-white">
				<p className="text-sm text-gray-500 mb-4">Light Mode</p>
				<div className="flex items-center gap-1">
					<TabButton active>
						<Grid3X3Icon className="size-4" />
						All Models
					</TabButton>
					<TabButton>
						<BrainIcon className="size-4" />
						Intelligence
					</TabButton>
					<TabButton>
						<CodeIcon className="size-4" />
						Coding
					</TabButton>
				</div>
			</div>
			<div className="dark p-8 rounded-lg bg-[#0a0a0a]">
				<p className="text-sm text-gray-500 mb-4">Dark Mode</p>
				<div className="flex items-center gap-1">
					<TabButton active>
						<Grid3X3Icon className="size-4" />
						All Models
					</TabButton>
					<TabButton>
						<BrainIcon className="size-4" />
						Intelligence
					</TabButton>
					<TabButton>
						<CodeIcon className="size-4" />
						Coding
					</TabButton>
				</div>
			</div>
		</div>
	),
};

export const AllVariants: Story = {
	render: () => (
		<div className="flex flex-col gap-4">
			<div className="flex gap-2">
				<Button>Default</Button>
				<Button variant="secondary">Secondary</Button>
				<Button variant="destructive">Destructive</Button>
				<Button variant="outline">Outline</Button>
				<Button variant="ghost">Ghost</Button>
				<Button variant="link">Link</Button>
			</div>
			<div className="flex gap-2 items-center">
				<Button size="sm">Small</Button>
				<Button size="default">Default</Button>
				<Button size="lg">Large</Button>
			</div>
			<div className="flex gap-2 items-center">
				<Button variant="icon" size="icon-sm">
					<PlusIcon />
				</Button>
				<Button variant="icon" size="icon-md">
					<PlusIcon />
				</Button>
			</div>
		</div>
	),
};

export const Disabled: Story = {
	args: {
		disabled: true,
		children: "Disabled",
	},
};
