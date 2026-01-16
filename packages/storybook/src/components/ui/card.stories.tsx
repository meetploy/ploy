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
