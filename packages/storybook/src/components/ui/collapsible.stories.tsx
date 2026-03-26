import { ChevronDown, ChevronRight, Settings } from "lucide-react";
import { useState } from "react";

import { Button } from "./button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "./collapsible";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof Collapsible> = {
	title: "UI/Collapsible",
	component: Collapsible,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
};

export default meta;
type Story = StoryObj<typeof meta>;

function DefaultCollapsible() {
	const [isOpen, setIsOpen] = useState(false);
	return (
		<Collapsible open={isOpen} onOpenChange={setIsOpen} className="w-[350px]">
			<CollapsibleTrigger asChild>
				<Button variant="ghost" className="w-full justify-between">
					<span>Click to expand</span>
					{isOpen ? (
						<ChevronDown className="size-4" />
					) : (
						<ChevronRight className="size-4" />
					)}
				</Button>
			</CollapsibleTrigger>
			<CollapsibleContent className="mt-2">
				<div className="rounded-md border p-4 text-sm text-muted-foreground">
					This is the collapsible content. It can contain any content you want.
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

export const Default: Story = {
	render: () => <DefaultCollapsible />,
};

function SettingsPanel() {
	const [isOpen, setIsOpen] = useState(true);
	return (
		<Collapsible open={isOpen} onOpenChange={setIsOpen} className="w-[350px]">
			<CollapsibleTrigger className="flex w-full items-center gap-2 rounded-md p-2 hover:bg-muted">
				{isOpen ? (
					<ChevronDown className="size-4 shrink-0" />
				) : (
					<ChevronRight className="size-4 shrink-0" />
				)}
				<Settings className="size-4 shrink-0" />
				<span className="font-medium">Advanced Settings</span>
			</CollapsibleTrigger>
			<CollapsibleContent className="ml-6 mt-1 space-y-2 border-l pl-4">
				<div className="py-1 text-sm">Debug mode: Enabled</div>
				<div className="py-1 text-sm">Cache TTL: 3600s</div>
				<div className="py-1 text-sm">Max connections: 100</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

export const WithSettings: Story = {
	name: "Settings Panel",
	render: () => <SettingsPanel />,
};

function MultipleCollapsibleItems() {
	const [openItems, setOpenItems] = useState<string[]>(["item-1"]);

	const toggle = (item: string) => {
		setOpenItems((prev) =>
			prev.includes(item) ? prev.filter((i) => i !== item) : [...prev, item],
		);
	};

	const items = [
		{ id: "item-1", title: "Users Table", columns: ["id", "name", "email"] },
		{
			id: "item-2",
			title: "Orders Table",
			columns: ["id", "user_id", "total"],
		},
		{
			id: "item-3",
			title: "Products Table",
			columns: ["id", "name", "price"],
		},
	];

	return (
		<div className="w-[350px] space-y-1">
			{items.map((item) => (
				<Collapsible
					key={item.id}
					open={openItems.includes(item.id)}
					onOpenChange={() => {
						toggle(item.id);
					}}
				>
					<CollapsibleTrigger className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted">
						{openItems.includes(item.id) ? (
							<ChevronDown className="size-4 shrink-0" />
						) : (
							<ChevronRight className="size-4 shrink-0" />
						)}
						<span className="font-medium">{item.title}</span>
						<span className="ml-auto text-xs text-muted-foreground">
							{item.columns.length} cols
						</span>
					</CollapsibleTrigger>
					<CollapsibleContent className="ml-4 border-l pl-2">
						{item.columns.map((col) => (
							<div
								key={col}
								className="px-2 py-1 text-xs text-muted-foreground"
							>
								{col}
							</div>
						))}
					</CollapsibleContent>
				</Collapsible>
			))}
		</div>
	);
}

export const MultipleCollapsibles: Story = {
	name: "Multiple Items",
	render: () => <MultipleCollapsibleItems />,
};
