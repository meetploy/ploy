import {
	Activity,
	AlertTriangle,
	Cpu,
	Eye,
	HardDrive,
	Timer,
	Users,
} from "lucide-react";

import { AnalyticsMetricCard } from "./analytics-metric-card";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof AnalyticsMetricCard> = {
	title: "Analytics/MetricCard",
	component: AnalyticsMetricCard,
	parameters: {
		layout: "padded",
	},
	tags: ["autodocs"],
};

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
	args: {
		title: "Total Requests",
		value: "12,345",
		icon: Activity,
	},
};

export const WithTrendPositive: Story = {
	args: {
		title: "Unique Visitors",
		value: "5,678",
		icon: Users,
		iconColor: "text-blue-500",
		trend: {
			value: 12.5,
			isPositive: true,
		},
	},
};

export const WithTrendNegative: Story = {
	args: {
		title: "Errors",
		value: "23",
		icon: AlertTriangle,
		iconColor: "text-red-500",
		trend: {
			value: 5.2,
			isPositive: false,
		},
	},
};

export const Loading: Story = {
	args: {
		title: "Pageviews",
		value: "0",
		icon: Eye,
		iconColor: "text-green-500",
		isLoading: true,
	},
};

export const Bandwidth: Story = {
	args: {
		title: "Bandwidth",
		value: "1.23 GB",
		icon: HardDrive,
		iconColor: "text-purple-500",
	},
};

export const WithDescription: Story = {
	args: {
		title: "Avg CPU Time",
		value: "12ms",
		description: "CPU time per request",
		icon: Cpu,
		iconColor: "text-cyan-500",
	},
};

export const Performance: Story = {
	render: () => (
		<div className="grid gap-4 md:grid-cols-3">
			<AnalyticsMetricCard
				title="Avg Response Time"
				value="184ms"
				description="Wall time per request"
				icon={Timer}
				iconColor="text-amber-500"
			/>
			<AnalyticsMetricCard
				title="Avg CPU Time"
				value="12ms"
				description="CPU time per request"
				icon={Cpu}
				iconColor="text-cyan-500"
			/>
			<AnalyticsMetricCard
				title="Total CPU Time"
				value="2.5m"
				description="Across all requests in this period"
				icon={Cpu}
				iconColor="text-cyan-500"
			/>
		</div>
	),
};

export const AllMetrics: Story = {
	render: () => (
		<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-5">
			<AnalyticsMetricCard
				title="Total Requests"
				value="12,345"
				icon={Activity}
			/>
			<AnalyticsMetricCard
				title="Unique Visitors"
				value="5,678"
				icon={Users}
				iconColor="text-blue-500"
			/>
			<AnalyticsMetricCard
				title="Pageviews"
				value="8,901"
				icon={Eye}
				iconColor="text-green-500"
			/>
			<AnalyticsMetricCard
				title="Errors"
				value="23"
				icon={AlertTriangle}
				iconColor="text-red-500"
			/>
			<AnalyticsMetricCard
				title="Bandwidth"
				value="1.23 GB"
				icon={HardDrive}
				iconColor="text-purple-500"
			/>
		</div>
	),
};
