import { Badge, Tag } from "./badge";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof Badge> = {
	title: "UI/Badge",
	component: Badge,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
	argTypes: {
		variant: {
			control: "select",
			options: [
				"default",
				"secondary",
				"destructive",
				"outline",
				"tag",
				"tag-active",
			],
		},
	},
};

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
	args: {
		children: "Badge",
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

const BrainIcon = () => (
	<svg
		xmlns="http://www.w3.org/2000/svg"
		width="10"
		height="10"
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		strokeWidth="2"
		strokeLinecap="round"
		strokeLinejoin="round"
	>
		<circle cx="12" cy="12" r="10" />
	</svg>
);

const CodeIcon = () => (
	<svg
		xmlns="http://www.w3.org/2000/svg"
		width="10"
		height="10"
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		strokeWidth="2"
		strokeLinecap="round"
		strokeLinejoin="round"
	>
		<path d="m16 18 6-6-6-6M8 6l-6 6 6 6" />
	</svg>
);

const MathIcon = () => (
	<svg
		xmlns="http://www.w3.org/2000/svg"
		width="10"
		height="10"
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		strokeWidth="2"
		strokeLinecap="round"
		strokeLinejoin="round"
	>
		<path d="M12 6v12M6 12h12" />
	</svg>
);

export const TagBasic: Story = {
	render: () => <Tag icon={<BrainIcon />}>Intelligence</Tag>,
};

export const TagWithProgress: Story = {
	render: () => (
		<Tag progress={60} icon={<BrainIcon />}>
			Intelligence
		</Tag>
	),
};

export const TagActive: Story = {
	render: () => (
		<Tag progress={75} active icon={<MathIcon />}>
			Math
		</Tag>
	),
};

export const TagGroup: Story = {
	render: () => (
		<div className="flex gap-2">
			<Tag progress={80} active icon={<BrainIcon />}>
				Intelligence
			</Tag>
			<Tag progress={45} icon={<CodeIcon />}>
				Coding
			</Tag>
			<Tag progress={60} icon={<MathIcon />}>
				Math
			</Tag>
		</div>
	),
};

export const TagLightAndDark: Story = {
	render: () => (
		<div className="flex gap-8">
			<div className="p-8 rounded-lg bg-white">
				<p className="text-sm text-gray-500 mb-4">Light Mode</p>
				<div className="flex gap-2">
					<Tag progress={80} active icon={<BrainIcon />}>
						Intelligence
					</Tag>
					<Tag progress={45} icon={<CodeIcon />}>
						Coding
					</Tag>
					<Tag progress={60} icon={<MathIcon />}>
						Math
					</Tag>
				</div>
			</div>
			<div className="dark p-8 rounded-lg bg-[#0a0a0a]">
				<p className="text-sm text-gray-500 mb-4">Dark Mode</p>
				<div className="flex gap-2">
					<Tag progress={80} active icon={<BrainIcon />}>
						Intelligence
					</Tag>
					<Tag progress={45} icon={<CodeIcon />}>
						Coding
					</Tag>
					<Tag progress={60} icon={<MathIcon />}>
						Math
					</Tag>
				</div>
			</div>
		</div>
	),
};

export const TagVariousProgress: Story = {
	render: () => (
		<div className="flex flex-col gap-2">
			<div className="flex gap-2">
				<Tag progress={0} icon={<BrainIcon />}>
					0%
				</Tag>
				<Tag progress={25} icon={<BrainIcon />}>
					25%
				</Tag>
				<Tag progress={50} icon={<BrainIcon />}>
					50%
				</Tag>
			</div>
			<div className="flex gap-2">
				<Tag progress={75} icon={<BrainIcon />}>
					75%
				</Tag>
				<Tag progress={100} active icon={<BrainIcon />}>
					100%
				</Tag>
			</div>
		</div>
	),
};

export const AllVariants: Story = {
	render: () => (
		<div className="space-y-4">
			<div className="flex gap-2">
				<Badge>Default</Badge>
				<Badge variant="secondary">Secondary</Badge>
				<Badge variant="destructive">Destructive</Badge>
				<Badge variant="outline">Outline</Badge>
			</div>
			<div className="flex gap-8">
				<div className="p-4 rounded-lg bg-white">
					<p className="text-xs text-gray-500 mb-2">Light</p>
					<div className="flex gap-2">
						<Tag progress={45} icon={<BrainIcon />}>
							Intelligence
						</Tag>
						<Tag progress={60} active icon={<MathIcon />}>
							Math
						</Tag>
					</div>
				</div>
				<div className="dark p-4 rounded-lg bg-[#0a0a0a]">
					<p className="text-xs text-gray-500 mb-2">Dark</p>
					<div className="flex gap-2">
						<Tag progress={45} icon={<BrainIcon />}>
							Intelligence
						</Tag>
						<Tag progress={60} active icon={<MathIcon />}>
							Math
						</Tag>
					</div>
				</div>
			</div>
		</div>
	),
};
