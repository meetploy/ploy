import {
	BrainIcon,
	CodeIcon,
	DiamondIcon,
	FunctionSquareIcon,
	Grid3X3Icon,
	MessageSquareIcon,
	SparklesIcon,
	ZapIcon,
} from "lucide-react";

import { Tag } from "./badge";
import { Button, TabButton } from "./button";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
	GlassContainer,
} from "./card";
import { IconContainer } from "./icon-container";
import { ModelCard } from "./model-card";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof Card> = {
	title: "UI/Card",
	component: Card,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
	argTypes: {
		rounded: {
			control: "select",
			options: ["sm", "md", "lg", "xl", "2xl"],
		},
		shadow: {
			control: "select",
			options: ["sm", "md", "lg"],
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
				<p className="dark:text-gray-400 text-gray-600">Card Content</p>
			</CardContent>
			<CardFooter>
				<p className="dark:text-gray-400 text-gray-600">Card Footer</p>
			</CardFooter>
		</Card>
	),
};

export const CardLightAndDark: Story = {
	name: "Card (Light & Dark)",
	render: () => (
		<div className="flex gap-8">
			<div className="p-8 rounded-lg bg-white">
				<p className="text-sm text-gray-500 mb-4">Light Mode</p>
				<Card className="w-[300px]">
					<CardHeader>
						<CardTitle>Card Title</CardTitle>
						<CardDescription>Subtle glass effect</CardDescription>
					</CardHeader>
					<CardContent>
						<p className="text-gray-600">Content goes here</p>
					</CardContent>
				</Card>
			</div>
			<div className="dark p-8 rounded-lg bg-[#0a0a0a]">
				<p className="text-sm text-gray-500 mb-4">Dark Mode</p>
				<Card className="w-[300px]">
					<CardHeader>
						<CardTitle>Card Title</CardTitle>
						<CardDescription>Subtle glass effect</CardDescription>
					</CardHeader>
					<CardContent>
						<p className="text-gray-400">Content goes here</p>
					</CardContent>
				</Card>
			</div>
		</div>
	),
};

export const GlassContainerStory: Story = {
	name: "GlassContainer",
	render: () => (
		<GlassContainer className="p-6">
			<p className="dark:text-white text-gray-900">Glass Container Content</p>
		</GlassContainer>
	),
};

export const TagStory: Story = {
	name: "Tags",
	render: () => (
		<div className="flex gap-2">
			<Tag icon={<BrainIcon />}>Intelligence</Tag>
			<Tag icon={<CodeIcon />}>Coding</Tag>
			<Tag icon={<FunctionSquareIcon />}>Math</Tag>
		</div>
	),
};

export const IconContainerStory: Story = {
	name: "IconContainer",
	render: () => (
		<div className="flex gap-3">
			<IconContainer icon={<SparklesIcon />} size="sm" />
			<IconContainer icon={<DiamondIcon />} size="md" />
			<IconContainer icon={<MessageSquareIcon />} size="lg" />
		</div>
	),
};

export const ModelCardStory: Story = {
	name: "ModelCard",
	render: () => (
		<ModelCard
			icon={<SparklesIcon />}
			name="OpenAI: GPT-5.2"
			provider="OpenAI"
			modelId="openai/gpt-5.2"
			capabilities={[
				{ icon: <BrainIcon />, label: "Intelligence" },
				{ icon: <CodeIcon />, label: "Coding" },
				{ icon: <FunctionSquareIcon />, label: "Math" },
			]}
		/>
	),
};

export const ModelCardLightAndDark: Story = {
	name: "ModelCard (Light & Dark)",
	render: () => (
		<div className="flex gap-8">
			<div className="p-8 rounded-lg bg-white">
				<p className="text-sm text-gray-500 mb-4">Light Mode</p>
				<ModelCard
					icon={<SparklesIcon />}
					name="OpenAI: GPT-5.2"
					provider="OpenAI"
					modelId="openai/gpt-5.2"
					capabilities={[
						{ icon: <BrainIcon />, label: "Intelligence" },
						{ icon: <CodeIcon />, label: "Coding" },
						{ icon: <FunctionSquareIcon />, label: "Math" },
					]}
				/>
			</div>
			<div className="dark p-8 rounded-lg bg-[#0a0a0a]">
				<p className="text-sm text-gray-500 mb-4">Dark Mode</p>
				<ModelCard
					icon={<SparklesIcon />}
					name="OpenAI: GPT-5.2"
					provider="OpenAI"
					modelId="openai/gpt-5.2"
					capabilities={[
						{ icon: <BrainIcon />, label: "Intelligence" },
						{ icon: <CodeIcon />, label: "Coding" },
						{ icon: <FunctionSquareIcon />, label: "Math" },
					]}
				/>
			</div>
		</div>
	),
};

const models = [
	{
		id: 1,
		icon: <SparklesIcon />,
		name: "OpenAI: GPT-5.2",
		provider: "OpenAI",
		modelId: "openai/gpt-5.2",
		capabilities: [
			{ icon: <BrainIcon />, label: "Intelligence" },
			{ icon: <CodeIcon />, label: "Coding" },
			{ icon: <FunctionSquareIcon />, label: "Math" },
		],
	},
	{
		id: 2,
		icon: <DiamondIcon />,
		name: "Google: Gemini 2.5 Pro",
		provider: "Google",
		modelId: "google/gemini-2.5-pro",
		capabilities: [
			{ icon: <BrainIcon />, label: "Intelligence" },
			{ icon: <CodeIcon />, label: "Coding" },
			{ icon: <FunctionSquareIcon />, label: "Math" },
		],
	},
	{
		id: 3,
		icon: <MessageSquareIcon />,
		name: "Claude Opus 4.5",
		provider: "Anthropic",
		modelId: "anthropic/claude-opus-4.5",
		capabilities: [
			{ icon: <CodeIcon />, label: "Coding" },
			{ icon: <FunctionSquareIcon />, label: "Math" },
		],
	},
	{
		id: 4,
		icon: <ZapIcon />,
		name: "Qwen: Qwen3 Coder",
		provider: "Qwen",
		modelId: "qwen/qwen3-coder",
		capabilities: [
			{ icon: <BrainIcon />, label: "Intelligence" },
			{ icon: <CodeIcon />, label: "Coding" },
			{ icon: <FunctionSquareIcon />, label: "Math" },
		],
	},
];

export const ModelCatalog: Story = {
	name: "Model Catalog",
	render: () => (
		<div className="max-w-4xl">
			<h1 className="text-3xl font-semibold mb-8 dark:text-white text-gray-900">
				Model Catalog
			</h1>

			<div className="flex items-center gap-1 mb-8">
				<TabButton active>
					<Grid3X3Icon className="size-4" />
					All Models
				</TabButton>
				<TabButton>
					<BrainIcon className="size-4" />
					Top Intelligence
				</TabButton>
				<TabButton>
					<CodeIcon className="size-4" />
					Top Coding
				</TabButton>
				<TabButton>
					<FunctionSquareIcon className="size-4" />
					Top Math
				</TabButton>
			</div>

			<div className="grid grid-cols-2 gap-4">
				{models.map((model) => (
					<ModelCard
						key={model.id}
						icon={model.icon}
						name={model.name}
						provider={model.provider}
						modelId={model.modelId}
						capabilities={model.capabilities}
					/>
				))}
			</div>
		</div>
	),
};

export const WithAction: Story = {
	render: () => (
		<Card className="w-[350px]">
			<CardHeader>
				<div>
					<CardTitle>Card with Action</CardTitle>
					<CardDescription>This card has an action button</CardDescription>
				</div>
				<CardAction>
					<Button variant="icon" size="icon-sm">
						<SparklesIcon />
					</Button>
				</CardAction>
			</CardHeader>
			<CardContent>
				<p className="dark:text-gray-400 text-gray-600">
					The CardAction component positions itself in the header area.
				</p>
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
						<span className="text-sm dark:text-gray-300 text-gray-700">
							New comment on your post
						</span>
					</div>
					<div className="flex items-center space-x-2">
						<span className="h-2 w-2 rounded-full bg-blue-500" />
						<span className="text-sm dark:text-gray-300 text-gray-700">
							Someone mentioned you
						</span>
					</div>
					<div className="flex items-center space-x-2">
						<span className="h-2 w-2 rounded-full bg-blue-500" />
						<span className="text-sm dark:text-gray-300 text-gray-700">
							New follower
						</span>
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
						<label className="text-sm font-medium dark:text-white text-gray-900">
							Name
						</label>
						<input
							className="w-full rounded-md border dark:border-white/10 border-gray-200 dark:bg-white/5 bg-white px-3 py-2 text-sm dark:text-white text-gray-900"
							placeholder="My Project"
						/>
					</div>
					<div className="space-y-2">
						<label className="text-sm font-medium dark:text-white text-gray-900">
							Framework
						</label>
						<select className="w-full rounded-md border dark:border-white/10 border-gray-200 dark:bg-white/5 bg-white px-3 py-2 text-sm dark:text-white text-gray-900">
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
