import { Tag } from "./badge";
import { Button } from "./button";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "./card";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof Card> = {
	title: "UI/Card",
	component: Card,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
	argTypes: {
		variant: {
			control: "select",
			options: ["default", "elevated"],
		},
	},
};

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
	render: () => (
		<Card className="w-[350px]">
			<CardHeader>
				<CardTitle>Card Title</CardTitle>
				<CardDescription>Card Description</CardDescription>
			</CardHeader>
			<CardContent>
				<p>Card Content</p>
			</CardContent>
			<CardFooter>
				<p>Card Footer</p>
			</CardFooter>
		</Card>
	),
};

const PlusIcon = () => (
	<svg
		xmlns="http://www.w3.org/2000/svg"
		width="16"
		height="16"
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		strokeWidth="2"
		strokeLinecap="round"
		strokeLinejoin="round"
	>
		<path d="M12 5v14M5 12h14" />
	</svg>
);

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

const CopyIcon = () => (
	<svg
		xmlns="http://www.w3.org/2000/svg"
		width="12"
		height="12"
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		strokeWidth="2"
		strokeLinecap="round"
		strokeLinejoin="round"
	>
		<rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
		<path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
	</svg>
);

const ModelCard = ({
	title,
	subtitle,
	copyText,
	iconType = "clock",
}: {
	title: string;
	subtitle: string;
	copyText: string;
	iconType?: "clock" | "star" | "brain";
}) => (
	<Card variant="elevated" className="w-[320px]">
		<CardHeader>
			<div className="flex items-center gap-3">
				<div className="w-10 h-10 rounded-lg bg-foreground/10 flex items-center justify-center text-card-elevated-foreground">
					{iconType === "clock" && (
						<svg
							width="24"
							height="24"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
						>
							<circle cx="12" cy="12" r="10" />
							<path d="M12 6v6l4 2" />
						</svg>
					)}
					{iconType === "star" && (
						<svg
							width="24"
							height="24"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
						>
							<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
						</svg>
					)}
					{iconType === "brain" && (
						<svg
							width="24"
							height="24"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
						>
							<circle cx="12" cy="12" r="10" />
							<path d="M12 16v-4M12 8h.01" />
						</svg>
					)}
				</div>
				<div className="flex-1">
					<CardTitle className="text-card-elevated-title">{title}</CardTitle>
					<CardDescription className="text-card-elevated-muted text-xs flex items-center gap-1">
						{subtitle} | {copyText}
						<CopyIcon />
					</CardDescription>
				</div>
			</div>
			<CardAction>
				<Button
					variant="ghost"
					size="icon"
					className="text-card-elevated-muted hover:text-card-elevated-foreground"
				>
					<PlusIcon />
				</Button>
			</CardAction>
		</CardHeader>
		<CardFooter className="gap-2 flex-wrap">
			<Tag progress={45} icon={<BrainIcon />}>
				Intelligence
			</Tag>
			<Tag progress={30} icon={<CodeIcon />}>
				Coding
			</Tag>
			<Tag progress={60} active icon={<MathIcon />}>
				Math
			</Tag>
		</CardFooter>
	</Card>
);

export const Elevated: Story = {
	render: () => (
		<ModelCard
			title="OpenAI: GPT-5.2"
			subtitle="OpenAI"
			copyText="openai/gpt-5.2"
		/>
	),
};

export const ElevatedLightAndDark: Story = {
	render: () => (
		<div className="flex gap-8">
			<div className="p-8 rounded-lg bg-white">
				<p className="text-sm text-gray-500 mb-4">Light Mode</p>
				<ModelCard
					title="OpenAI: GPT-5.2"
					subtitle="OpenAI"
					copyText="openai/gpt-5.2"
				/>
			</div>
			<div className="dark p-8 rounded-lg bg-[#0a0a0a]">
				<p className="text-sm text-gray-500 mb-4">Dark Mode</p>
				<ModelCard
					title="OpenAI: GPT-5.2"
					subtitle="OpenAI"
					copyText="openai/gpt-5.2"
				/>
			</div>
		</div>
	),
};

export const WithAction: Story = {
	render: () => (
		<Card className="w-[350px]">
			<CardHeader>
				<CardTitle>Card with Action</CardTitle>
				<CardDescription>This card has an action button</CardDescription>
				<CardAction>
					<Button variant="outline" size="sm">
						Action
					</Button>
				</CardAction>
			</CardHeader>
			<CardContent>
				<p>The CardAction component positions itself in the header area.</p>
			</CardContent>
		</Card>
	),
};

export const Simple: Story = {
	render: () => (
		<Card className="w-[350px]">
			<CardHeader>
				<CardTitle>Notifications</CardTitle>
				<CardDescription>You have 3 unread messages.</CardDescription>
			</CardHeader>
			<CardContent>
				<div className="space-y-2">
					<div className="flex items-center space-x-2">
						<span className="h-2 w-2 rounded-full bg-blue-500" />
						<span className="text-sm">New comment on your post</span>
					</div>
					<div className="flex items-center space-x-2">
						<span className="h-2 w-2 rounded-full bg-blue-500" />
						<span className="text-sm">Someone mentioned you</span>
					</div>
					<div className="flex items-center space-x-2">
						<span className="h-2 w-2 rounded-full bg-blue-500" />
						<span className="text-sm">New follower</span>
					</div>
				</div>
			</CardContent>
			<CardFooter>
				<Button className="w-full">Mark all as read</Button>
			</CardFooter>
		</Card>
	),
};

export const WithForm: Story = {
	render: () => (
		<Card className="w-[350px]">
			<CardHeader>
				<CardTitle>Create project</CardTitle>
				<CardDescription>Deploy your new project in one-click.</CardDescription>
			</CardHeader>
			<CardContent>
				<div className="space-y-4">
					<div className="space-y-2">
						<label className="text-sm font-medium">Name</label>
						<input
							className="w-full rounded-md border px-3 py-2 text-sm"
							placeholder="My Project"
						/>
					</div>
					<div className="space-y-2">
						<label className="text-sm font-medium">Framework</label>
						<select className="w-full rounded-md border px-3 py-2 text-sm">
							<option>Next.js</option>
							<option>React</option>
							<option>Vue</option>
						</select>
					</div>
				</div>
			</CardContent>
			<CardFooter className="flex justify-between">
				<Button variant="outline">Cancel</Button>
				<Button>Deploy</Button>
			</CardFooter>
		</Card>
	),
};
