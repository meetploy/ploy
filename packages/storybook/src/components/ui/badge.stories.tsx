import { Tag } from "./badge";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof Tag> = {
	title: "UI/Badge",
	component: Tag,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
	argTypes: {
		variant: {
			control: "select",
			options: [
				"default",
				"success",
				"error",
				"warning",
				"purple",
				"blue",
				"orange",
				"emerald",
			],
		},
	},
};

export default meta;
type Story = StoryObj<typeof meta>;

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

export const TagWithIcon: Story = {
	render: () => (
		<Tag variant="success" icon={<BrainIcon />}>
			Intelligence
		</Tag>
	),
};

export const TagSuccess: Story = {
	render: () => (
		<Tag variant="success" icon={<MathIcon />}>
			Math
		</Tag>
	),
};

export const TagGroup: Story = {
	render: () => (
		<div className="flex gap-2">
			<Tag variant="success" icon={<BrainIcon />}>
				Intelligence
			</Tag>
			<Tag variant="blue" icon={<CodeIcon />}>
				Coding
			</Tag>
			<Tag variant="purple" icon={<MathIcon />}>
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
					<Tag variant="success" icon={<BrainIcon />}>
						Intelligence
					</Tag>
					<Tag variant="blue" icon={<CodeIcon />}>
						Coding
					</Tag>
					<Tag variant="purple" icon={<MathIcon />}>
						Math
					</Tag>
				</div>
			</div>
			<div className="dark p-8 rounded-lg bg-[#0a0a0a]">
				<p className="text-sm text-gray-500 mb-4">Dark Mode</p>
				<div className="flex gap-2">
					<Tag variant="success" icon={<BrainIcon />}>
						Intelligence
					</Tag>
					<Tag variant="blue" icon={<CodeIcon />}>
						Coding
					</Tag>
					<Tag variant="purple" icon={<MathIcon />}>
						Math
					</Tag>
				</div>
			</div>
		</div>
	),
};

export const TagAllVariants: Story = {
	render: () => (
		<div className="flex flex-col gap-2">
			<div className="flex gap-2">
				<Tag icon={<BrainIcon />}>Default</Tag>
				<Tag variant="success" icon={<BrainIcon />}>
					Success
				</Tag>
				<Tag variant="error" icon={<BrainIcon />}>
					Error
				</Tag>
			</div>
			<div className="flex gap-2">
				<Tag variant="warning" icon={<BrainIcon />}>
					Warning
				</Tag>
				<Tag variant="purple" icon={<BrainIcon />}>
					Purple
				</Tag>
				<Tag variant="blue" icon={<BrainIcon />}>
					Blue
				</Tag>
			</div>
			<div className="flex gap-2">
				<Tag variant="orange" icon={<BrainIcon />}>
					Orange
				</Tag>
				<Tag variant="emerald" icon={<BrainIcon />}>
					Emerald
				</Tag>
			</div>
		</div>
	),
};

export const AllVariants: Story = {
	render: () => (
		<div className="flex gap-8">
			<div className="p-4 rounded-lg bg-white">
				<p className="text-xs text-gray-500 mb-2">Light</p>
				<div className="flex flex-col gap-2">
					<div className="flex gap-2">
						<Tag icon={<BrainIcon />}>Default</Tag>
						<Tag variant="success" icon={<BrainIcon />}>
							Success
						</Tag>
						<Tag variant="error" icon={<BrainIcon />}>
							Error
						</Tag>
					</div>
					<div className="flex gap-2">
						<Tag variant="warning" icon={<BrainIcon />}>
							Warning
						</Tag>
						<Tag variant="purple" icon={<BrainIcon />}>
							Purple
						</Tag>
						<Tag variant="blue" icon={<BrainIcon />}>
							Blue
						</Tag>
					</div>
					<div className="flex gap-2">
						<Tag variant="orange" icon={<BrainIcon />}>
							Orange
						</Tag>
						<Tag variant="emerald" icon={<BrainIcon />}>
							Emerald
						</Tag>
					</div>
				</div>
			</div>
			<div className="dark p-4 rounded-lg bg-[#0a0a0a]">
				<p className="text-xs text-gray-500 mb-2">Dark</p>
				<div className="flex flex-col gap-2">
					<div className="flex gap-2">
						<Tag icon={<BrainIcon />}>Default</Tag>
						<Tag variant="success" icon={<BrainIcon />}>
							Success
						</Tag>
						<Tag variant="error" icon={<BrainIcon />}>
							Error
						</Tag>
					</div>
					<div className="flex gap-2">
						<Tag variant="warning" icon={<BrainIcon />}>
							Warning
						</Tag>
						<Tag variant="purple" icon={<BrainIcon />}>
							Purple
						</Tag>
						<Tag variant="blue" icon={<BrainIcon />}>
							Blue
						</Tag>
					</div>
					<div className="flex gap-2">
						<Tag variant="orange" icon={<BrainIcon />}>
							Orange
						</Tag>
						<Tag variant="emerald" icon={<BrainIcon />}>
							Emerald
						</Tag>
					</div>
				</div>
			</div>
		</div>
	),
};
