import {
	Grid3X3Icon,
	BrainIcon,
	CodeIcon,
	FunctionSquareIcon,
	SparklesIcon,
	DiamondIcon,
	MessageSquareIcon,
	ZapIcon,
} from "lucide-react";

import { Button } from "./Button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "./Card";
import { GlassContainer } from "./GlassContainer";
import { IconContainer } from "./IconContainer";
import { ModelCard } from "./ModelCard";
import { Tag } from "./Tag";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof GlassContainer> = {
	title: "Glass/Components",
	component: GlassContainer,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
};

export default meta;
type Story = StoryObj<typeof meta>;

export const Container: Story = {
	name: "GlassContainer",
	render: () => (
		<GlassContainer className="p-6">
			<p className="dark:text-white text-gray-900">Glass Container Content</p>
		</GlassContainer>
	),
};

export const CardStory: Story = {
	name: "Card",
	render: () => (
		<Card className="w-[300px]">
			<CardHeader>
				<CardTitle>Card Title</CardTitle>
			</CardHeader>
			<CardDescription>This is a description</CardDescription>
			<CardContent>Card content goes here.</CardContent>
		</Card>
	),
};

export const TagStory: Story = {
	name: "Tag",
	render: () => (
		<div className="flex gap-2">
			<Tag icon={BrainIcon} label="Intelligence" />
			<Tag icon={CodeIcon} label="Coding" />
			<Tag icon={FunctionSquareIcon} label="Math" />
		</div>
	),
};

export const ButtonStory: Story = {
	name: "Button",
	render: () => (
		<div className="space-y-4">
			<div className="flex gap-2">
				<Button variant="icon" icon={SparklesIcon} />
				<Button variant="icon" icon={BrainIcon} />
				<Button variant="icon" icon={CodeIcon} />
			</div>
			<div className="flex gap-1">
				<Button variant="tab" icon={Grid3X3Icon} active>
					All Models
				</Button>
				<Button variant="tab" icon={BrainIcon}>
					Intelligence
				</Button>
				<Button variant="tab" icon={CodeIcon}>
					Coding
				</Button>
			</div>
		</div>
	),
};

export const IconContainerStory: Story = {
	name: "IconContainer",
	render: () => (
		<div className="flex gap-3">
			<IconContainer icon={SparklesIcon} size="sm" />
			<IconContainer icon={DiamondIcon} size="md" />
			<IconContainer icon={MessageSquareIcon} size="lg" filled />
		</div>
	),
};

export const ModelCardStory: Story = {
	name: "ModelCard",
	render: () => (
		<ModelCard
			icon={SparklesIcon}
			name="OpenAI: GPT-5.2"
			provider="OpenAI"
			modelId="openai/gpt-5.2"
			capabilities={[
				{ icon: BrainIcon, label: "Intelligence" },
				{ icon: CodeIcon, label: "Coding" },
				{ icon: FunctionSquareIcon, label: "Math" },
			]}
		/>
	),
};

const models = [
	{
		id: 1,
		icon: SparklesIcon,
		name: "OpenAI: GPT-5.2",
		provider: "OpenAI",
		modelId: "openai/gpt-5.2",
		capabilities: [
			{ icon: BrainIcon, label: "Intelligence" },
			{ icon: CodeIcon, label: "Coding" },
			{ icon: FunctionSquareIcon, label: "Math" },
		],
	},
	{
		id: 2,
		icon: DiamondIcon,
		name: "Google: Gemini 2.5 Pro",
		provider: "Google",
		modelId: "google/gemini-2.5-pro",
		capabilities: [
			{ icon: BrainIcon, label: "Intelligence" },
			{ icon: CodeIcon, label: "Coding" },
			{ icon: FunctionSquareIcon, label: "Math" },
		],
	},
	{
		id: 3,
		icon: MessageSquareIcon,
		name: "Claude Opus 4.5",
		provider: "Anthropic",
		modelId: "anthropic/claude-opus-4.5",
		capabilities: [
			{ icon: CodeIcon, label: "Coding" },
			{ icon: FunctionSquareIcon, label: "Math" },
		],
	},
	{
		id: 4,
		icon: ZapIcon,
		name: "Qwen: Qwen3 Coder",
		provider: "Qwen",
		modelId: "qwen/qwen3-coder",
		capabilities: [
			{ icon: BrainIcon, label: "Intelligence" },
			{ icon: CodeIcon, label: "Coding" },
			{ icon: FunctionSquareIcon, label: "Math" },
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
				<Button variant="tab" icon={Grid3X3Icon} active>
					All Models
				</Button>
				<Button variant="tab" icon={BrainIcon}>
					Top Intelligence
				</Button>
				<Button variant="tab" icon={CodeIcon}>
					Top Coding
				</Button>
				<Button variant="tab" icon={FunctionSquareIcon}>
					Top Math
				</Button>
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
