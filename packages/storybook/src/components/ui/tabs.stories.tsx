import {
	BrainIcon,
	CodeIcon,
	DatabaseIcon,
	FileTextIcon,
	SettingsIcon,
} from "lucide-react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof Tabs> = {
	title: "UI/Tabs",
	component: Tabs,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
};

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
	render: () => (
		<Tabs defaultValue="tab1" className="w-[400px]">
			<TabsList>
				<TabsTrigger value="tab1">Account</TabsTrigger>
				<TabsTrigger value="tab2">Password</TabsTrigger>
				<TabsTrigger value="tab3">Settings</TabsTrigger>
			</TabsList>
			<TabsContent value="tab1">
				<div className="p-4 text-sm text-muted-foreground">
					Make changes to your account here.
				</div>
			</TabsContent>
			<TabsContent value="tab2">
				<div className="p-4 text-sm text-muted-foreground">
					Change your password here.
				</div>
			</TabsContent>
			<TabsContent value="tab3">
				<div className="p-4 text-sm text-muted-foreground">
					Adjust your settings here.
				</div>
			</TabsContent>
		</Tabs>
	),
};

export const WithIcons: Story = {
	render: () => (
		<Tabs defaultValue="overview" className="w-[500px]">
			<TabsList>
				<TabsTrigger value="overview">
					<FileTextIcon className="size-4" />
					Overview
				</TabsTrigger>
				<TabsTrigger value="database">
					<DatabaseIcon className="size-4" />
					Database
				</TabsTrigger>
				<TabsTrigger value="settings">
					<SettingsIcon className="size-4" />
					Settings
				</TabsTrigger>
			</TabsList>
			<TabsContent value="overview">
				<div className="p-4 text-sm text-muted-foreground">
					Project overview and statistics.
				</div>
			</TabsContent>
			<TabsContent value="database">
				<div className="p-4 text-sm text-muted-foreground">
					Database configuration and management.
				</div>
			</TabsContent>
			<TabsContent value="settings">
				<div className="p-4 text-sm text-muted-foreground">
					Project settings and preferences.
				</div>
			</TabsContent>
		</Tabs>
	),
};

export const ManyTabs: Story = {
	render: () => (
		<Tabs defaultValue="ai" className="w-[600px]">
			<TabsList>
				<TabsTrigger value="ai">
					<BrainIcon className="size-4" />
					AI Models
				</TabsTrigger>
				<TabsTrigger value="code">
					<CodeIcon className="size-4" />
					Code
				</TabsTrigger>
				<TabsTrigger value="database">
					<DatabaseIcon className="size-4" />
					Database
				</TabsTrigger>
				<TabsTrigger value="files">
					<FileTextIcon className="size-4" />
					Files
				</TabsTrigger>
				<TabsTrigger value="settings">
					<SettingsIcon className="size-4" />
					Settings
				</TabsTrigger>
			</TabsList>
			<TabsContent value="ai">
				<div className="p-4 text-sm text-muted-foreground">
					Configure AI models and prompts.
				</div>
			</TabsContent>
			<TabsContent value="code">
				<div className="p-4 text-sm text-muted-foreground">
					View and edit code.
				</div>
			</TabsContent>
			<TabsContent value="database">
				<div className="p-4 text-sm text-muted-foreground">
					Manage database connections.
				</div>
			</TabsContent>
			<TabsContent value="files">
				<div className="p-4 text-sm text-muted-foreground">
					Browse project files.
				</div>
			</TabsContent>
			<TabsContent value="settings">
				<div className="p-4 text-sm text-muted-foreground">
					Adjust project settings.
				</div>
			</TabsContent>
		</Tabs>
	),
};

export const LightAndDark: Story = {
	name: "Light & Dark Mode",
	render: () => (
		<div className="flex gap-8">
			<div className="p-8 rounded-lg bg-white">
				<p className="text-sm text-gray-500 mb-4">Light Mode</p>
				<Tabs defaultValue="tab1" className="w-[300px]">
					<TabsList>
						<TabsTrigger value="tab1">
							<FileTextIcon className="size-4" />
							Overview
						</TabsTrigger>
						<TabsTrigger value="tab2">
							<SettingsIcon className="size-4" />
							Settings
						</TabsTrigger>
					</TabsList>
					<TabsContent value="tab1">
						<div className="p-4 text-sm text-gray-600">
							Overview content here.
						</div>
					</TabsContent>
					<TabsContent value="tab2">
						<div className="p-4 text-sm text-gray-600">
							Settings content here.
						</div>
					</TabsContent>
				</Tabs>
			</div>
			<div className="dark p-8 rounded-lg bg-[#0a0a0a]">
				<p className="text-sm text-gray-500 mb-4">Dark Mode</p>
				<Tabs defaultValue="tab1" className="w-[300px]">
					<TabsList>
						<TabsTrigger value="tab1">
							<FileTextIcon className="size-4" />
							Overview
						</TabsTrigger>
						<TabsTrigger value="tab2">
							<SettingsIcon className="size-4" />
							Settings
						</TabsTrigger>
					</TabsList>
					<TabsContent value="tab1">
						<div className="p-4 text-sm text-gray-400">
							Overview content here.
						</div>
					</TabsContent>
					<TabsContent value="tab2">
						<div className="p-4 text-sm text-gray-400">
							Settings content here.
						</div>
					</TabsContent>
				</Tabs>
			</div>
		</div>
	),
};

export const TextOnly: Story = {
	render: () => (
		<Tabs defaultValue="general" className="w-[400px]">
			<TabsList>
				<TabsTrigger value="general">General</TabsTrigger>
				<TabsTrigger value="security">Security</TabsTrigger>
				<TabsTrigger value="notifications">Notifications</TabsTrigger>
			</TabsList>
			<TabsContent value="general">
				<div className="p-4 text-sm text-muted-foreground">
					General settings for your account.
				</div>
			</TabsContent>
			<TabsContent value="security">
				<div className="p-4 text-sm text-muted-foreground">
					Security and privacy options.
				</div>
			</TabsContent>
			<TabsContent value="notifications">
				<div className="p-4 text-sm text-muted-foreground">
					Notification preferences.
				</div>
			</TabsContent>
		</Tabs>
	),
};

export const PillVariant: Story = {
	name: "Pill Variant",
	render: () => (
		<Tabs defaultValue="query" variant="pill" className="w-[400px]">
			<TabsList>
				<TabsTrigger value="query">SQL Editor</TabsTrigger>
				<TabsTrigger value="tables">Tables</TabsTrigger>
			</TabsList>
			<TabsContent value="query">
				<div className="p-4 text-sm text-muted-foreground">
					Write and execute SQL queries here.
				</div>
			</TabsContent>
			<TabsContent value="tables">
				<div className="p-4 text-sm text-muted-foreground">
					Browse database tables and schemas.
				</div>
			</TabsContent>
		</Tabs>
	),
};

export const PillWithIcons: Story = {
	name: "Pill Variant with Icons",
	render: () => (
		<Tabs defaultValue="database" variant="pill" className="w-[500px]">
			<TabsList>
				<TabsTrigger value="database">
					<DatabaseIcon className="size-4" />
					Database
				</TabsTrigger>
				<TabsTrigger value="code">
					<CodeIcon className="size-4" />
					Code
				</TabsTrigger>
				<TabsTrigger value="settings">
					<SettingsIcon className="size-4" />
					Settings
				</TabsTrigger>
			</TabsList>
			<TabsContent value="database">
				<div className="p-4 text-sm text-muted-foreground">
					Database configuration.
				</div>
			</TabsContent>
			<TabsContent value="code">
				<div className="p-4 text-sm text-muted-foreground">View code.</div>
			</TabsContent>
			<TabsContent value="settings">
				<div className="p-4 text-sm text-muted-foreground">
					Settings and preferences.
				</div>
			</TabsContent>
		</Tabs>
	),
};
