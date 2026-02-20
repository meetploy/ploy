import {
	Building2,
	ChevronDown,
	LogOut,
	Monitor,
	Moon,
	Plus,
	Settings,
	Sun,
	User,
} from "lucide-react";
import { useState } from "react";

import { Button } from "./button";
import { Dropdown } from "./dropdown";

import type { DropdownItem } from "./dropdown";
import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof Dropdown> = {
	title: "UI/Dropdown",
	component: Dropdown,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
};

export default meta;
type Story = StoryObj<typeof meta>;

// Simple options for select-like behavior
const themeOptions: DropdownItem[] = [
	{ type: "option", value: "light", label: "Light", icon: Sun },
	{ type: "option", value: "dark", label: "Dark", icon: Moon },
	{ type: "option", value: "system", label: "System", icon: Monitor },
];

// Story components with hooks
function DefaultStory() {
	const [theme, setTheme] = useState("light");
	return (
		<Dropdown
			value={theme}
			onValueChange={setTheme}
			placeholder="Select theme"
			items={themeOptions}
		/>
	);
}

function WithPlaceholderStory() {
	const [value, setValue] = useState<string | undefined>(undefined);
	return (
		<Dropdown
			value={value}
			onValueChange={setValue}
			placeholder="Select theme..."
			items={themeOptions}
		/>
	);
}

// Action menu with onClick handlers
const userMenuItems: DropdownItem[] = [
	{ type: "label", label: "john@example.com" },
	{ type: "separator" },
	{ type: "item", label: "Profile", icon: User, href: "/profile" },
	{ type: "item", label: "Settings", icon: Settings, href: "/settings" },
	{ type: "separator" },
	{
		type: "item",
		label: "Log out",
		icon: LogOut,
		variant: "destructive",
		onClick: () => {
			alert("Logging out...");
		},
	},
];

// Organization switcher with selection + action
const orgs = [
	{ id: "1", name: "Acme Corp" },
	{ id: "2", name: "Startup Inc" },
	{ id: "3", name: "Enterprise Ltd" },
];

function OrganizationSwitcherStory() {
	const [selectedOrgId, setSelectedOrgId] = useState("1");
	const selectedOrg = orgs.find((o) => o.id === selectedOrgId);

	const items: DropdownItem[] = [
		{ type: "label", label: "Organizations" },
		{ type: "separator" },
		...orgs.map((org) => ({
			type: "item" as const,
			label: org.name,
			icon: Building2,
			selected: org.id === selectedOrgId,
			onClick: () => {
				setSelectedOrgId(org.id);
			},
		})),
		{ type: "separator" },
		{
			type: "item",
			label: "New Organization",
			icon: Plus,
			onClick: () => {
				alert("Create new org");
			},
		},
	];

	return (
		<Dropdown
			items={items}
			triggerLabel={selectedOrg?.name ?? "Select Organization"}
			triggerIcon={Building2}
		/>
	);
}

// With subtitles
const deploymentOptions: DropdownItem[] = [
	{
		type: "option",
		value: "latest",
		label: "Latest",
		subtitle: "dcbac64 - fix: add more logging (1/24/2026)",
	},
	{
		type: "option",
		value: "previous",
		label: "Previous",
		subtitle: "a1b2c3d - feat: initial batch implementation",
	},
	{
		type: "option",
		value: "staging",
		label: "Staging",
		subtitle: "e5f6g7h - chore: update dependencies",
	},
];

function WithSubtitlesStory() {
	const [deployment, setDeployment] = useState("latest");
	return (
		<Dropdown
			value={deployment}
			onValueChange={setDeployment}
			placeholder="Select deployment"
			items={deploymentOptions}
			width={320}
		/>
	);
}

// With separators and labels
const fileMenuItems: DropdownItem[] = [
	{ type: "label", label: "File" },
	{ type: "item", label: "New File", onClick: () => {} },
	{ type: "item", label: "Open...", onClick: () => {} },
	{ type: "separator" },
	{ type: "label", label: "Recent" },
	{ type: "item", label: "project.tsx", onClick: () => {} },
	{ type: "item", label: "config.json", onClick: () => {} },
	{ type: "separator" },
	{ type: "item", label: "Exit", onClick: () => {}, variant: "destructive" },
];

function LightAndDarkStory() {
	const [theme1, setTheme1] = useState("light");
	const [theme2, setTheme2] = useState("dark");

	return (
		<div className="flex gap-8">
			<div className="p-8 rounded-lg bg-white">
				<p className="text-sm text-gray-500 mb-4">Light Mode</p>
				<Dropdown
					value={theme1}
					onValueChange={setTheme1}
					placeholder="Select theme"
					items={themeOptions}
				/>
			</div>
			<div className="dark p-8 rounded-lg bg-[#0a0a0a]">
				<p className="text-sm text-gray-500 mb-4">Dark Mode</p>
				<Dropdown
					value={theme2}
					onValueChange={setTheme2}
					placeholder="Select theme"
					items={themeOptions}
				/>
			</div>
		</div>
	);
}

function CustomTriggerStory() {
	const [theme, setTheme] = useState("light");
	return (
		<Dropdown
			value={theme}
			onValueChange={setTheme}
			items={themeOptions}
			align="end"
		>
			<button className="p-2 rounded-lg bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors">
				{theme === "light" ? (
					<Sun className="w-5 h-5" />
				) : theme === "dark" ? (
					<Moon className="w-5 h-5" />
				) : (
					<Monitor className="w-5 h-5" />
				)}
			</button>
		</Dropdown>
	);
}

// Disabled items
const itemsWithDisabled: DropdownItem[] = [
	{ type: "option", value: "active", label: "Active" },
	{
		type: "option",
		value: "disabled",
		label: "Disabled (coming soon)",
		disabled: true,
	},
	{ type: "option", value: "beta", label: "Beta" },
];

function DisabledItemsStory() {
	const [value, setValue] = useState("active");
	return (
		<Dropdown
			value={value}
			onValueChange={setValue}
			items={itemsWithDisabled}
			placeholder="Select status"
		/>
	);
}

// Stories
export const Default: Story = {
	render: () => <DefaultStory />,
};

export const WithPlaceholder: Story = {
	render: () => <WithPlaceholderStory />,
};

export const ActionMenu: Story = {
	render: () => (
		<Dropdown items={userMenuItems} triggerLabel="Account" align="end">
			<Button variant="outline" size="sm">
				<User className="w-4 h-4 mr-2" />
				Account
				<ChevronDown className="w-4 h-4 ml-2" />
			</Button>
		</Dropdown>
	),
};

export const OrganizationSwitcher: Story = {
	render: () => <OrganizationSwitcherStory />,
};

export const WithSubtitles: Story = {
	render: () => <WithSubtitlesStory />,
};

export const WithSeparatorsAndLabels: Story = {
	render: () => (
		<Dropdown items={fileMenuItems} triggerLabel="File" width={200} />
	),
};

export const LightAndDark: Story = {
	render: () => <LightAndDarkStory />,
};

export const AlignmentOptions: Story = {
	render: () => (
		<div className="flex gap-8 items-start">
			<div>
				<p className="text-xs text-gray-500 mb-2">align=start</p>
				<Dropdown
					items={themeOptions}
					triggerLabel="Theme"
					align="start"
					value="light"
				/>
			</div>
			<div>
				<p className="text-xs text-gray-500 mb-2">align=center</p>
				<Dropdown
					items={themeOptions}
					triggerLabel="Theme"
					align="center"
					value="light"
				/>
			</div>
			<div>
				<p className="text-xs text-gray-500 mb-2">align=end</p>
				<Dropdown
					items={themeOptions}
					triggerLabel="Theme"
					align="end"
					value="light"
				/>
			</div>
		</div>
	),
};

export const CustomTrigger: Story = {
	render: () => <CustomTriggerStory />,
};

export const DisabledItems: Story = {
	render: () => <DisabledItemsStory />,
};
