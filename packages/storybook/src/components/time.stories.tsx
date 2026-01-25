import { Time } from "./time.js";

import type { Meta, StoryObj } from "@storybook/react";

const meta = {
	title: "Components/Time",
	component: Time,
	parameters: {
		layout: "centered",
	},
	tags: ["autodocs"],
	argTypes: {
		timestamp: {
			control: "date",
			description: "The timestamp to display",
		},
		className: {
			control: "text",
			description: "Additional CSS classes",
		},
		rawValue: {
			control: "text",
			description: "Raw value to show in popover",
		},
	},
} satisfies Meta<typeof Time>;

export default meta;
type Story = StoryObj<typeof meta>;

// Helper to create dates relative to now
const minutesAgo = (minutes: number) =>
	new Date(Date.now() - minutes * 60 * 1000).toISOString();
const hoursAgo = (hours: number) =>
	new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
const daysAgo = (days: number) =>
	new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

// Helper for numeric timestamps
const timestampSecondsAgo = (seconds: number) =>
	Math.floor(Date.now() / 1000) - seconds;

export const JustNow: Story = {
	args: {
		timestamp: minutesAgo(0),
	},
};

export const MinutesAgo: Story = {
	args: {
		timestamp: minutesAgo(15),
	},
};

export const HoursAgo: Story = {
	args: {
		timestamp: hoursAgo(3),
	},
};

export const DaysAgo: Story = {
	args: {
		timestamp: daysAgo(5),
	},
};

export const NumericTimestamp: Story = {
	args: {
		timestamp: timestampSecondsAgo(3600),
		rawValue: timestampSecondsAgo(3600),
	},
};

export const WithCustomClass: Story = {
	args: {
		timestamp: hoursAgo(1),
		className: "text-blue-500",
	},
};

export const NullTimestamp: Story = {
	args: {
		timestamp: null,
	},
};

export const WithPopoverOpen: Story = {
	args: {
		timestamp: hoursAgo(2),
		forceOpen: true,
	},
	decorators: [
		(Story) => (
			<div className="pt-48">
				<Story />
			</div>
		),
	],
};

export const WithRawValuePopoverOpen: Story = {
	args: {
		timestamp: timestampSecondsAgo(3600),
		rawValue: timestampSecondsAgo(3600),
		forceOpen: true,
	},
	decorators: [
		(Story) => (
			<div className="pt-48">
				<Story />
			</div>
		),
	],
};

export const AllVariations: Story = {
	args: {
		timestamp: new Date().toISOString(),
	},
	render: () => (
		<div className="space-y-6 text-sm">
			<p className="text-xs text-muted-foreground mb-4">
				Hover over any time to see the full date details.
			</p>
			<div className="flex items-center gap-4">
				<span className="w-32 text-muted-foreground">Just now:</span>
				<Time timestamp={minutesAgo(0)} />
			</div>
			<div className="flex items-center gap-4">
				<span className="w-32 text-muted-foreground">5 min ago:</span>
				<Time timestamp={minutesAgo(5)} />
			</div>
			<div className="flex items-center gap-4">
				<span className="w-32 text-muted-foreground">30 min ago:</span>
				<Time timestamp={minutesAgo(30)} />
			</div>
			<div className="flex items-center gap-4">
				<span className="w-32 text-muted-foreground">2 hours ago:</span>
				<Time timestamp={hoursAgo(2)} />
			</div>
			<div className="flex items-center gap-4">
				<span className="w-32 text-muted-foreground">1 day ago:</span>
				<Time timestamp={daysAgo(1)} />
			</div>
			<div className="flex items-center gap-4">
				<span className="w-32 text-muted-foreground">1 week ago:</span>
				<Time timestamp={daysAgo(7)} />
			</div>
			<div className="flex items-center gap-4">
				<span className="w-32 text-muted-foreground">Unix timestamp:</span>
				<Time
					timestamp={timestampSecondsAgo(7200)}
					rawValue={timestampSecondsAgo(7200)}
				/>
			</div>
		</div>
	),
};
