import { AnalyticsChart, type ChartDataPoint } from "./analytics-chart";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof AnalyticsChart> = {
	title: "Analytics/Chart",
	component: AnalyticsChart,
	parameters: {
		layout: "padded",
	},
	tags: ["autodocs"],
};

export default meta;
type Story = StoryObj<typeof meta>;

// Generate sample data for the last 24 hours
function generateSampleData(
	hours: number,
	baseValue: number,
): ChartDataPoint[] {
	const data: ChartDataPoint[] = [];
	const now = new Date();

	for (let i = hours - 1; i >= 0; i--) {
		const timestamp = new Date(now.getTime() - i * 60 * 60 * 1000);
		const variance = Math.random() * 0.4 - 0.2; // -20% to +20%
		const value = Math.round(baseValue * (1 + variance));
		data.push({
			timestamp: timestamp.toISOString(),
			value,
		});
	}

	return data;
}

const requestsData = generateSampleData(24, 500);
const visitorsData = generateSampleData(24, 200);
const errorsData = generateSampleData(24, 10);

export const Default: Story = {
	args: {
		title: "Requests Over Time",
		data: requestsData,
	},
};

export const Visitors: Story = {
	args: {
		title: "Unique Visitors Over Time",
		data: visitorsData,
		color: "oklch(var(--color-chart-2))",
	},
};

export const Errors: Story = {
	args: {
		title: "Errors Over Time",
		data: errorsData,
		color: "oklch(var(--color-chart-5))",
	},
};

export const Loading: Story = {
	args: {
		title: "Loading Chart",
		data: [],
		isLoading: true,
	},
};

export const EmptyData: Story = {
	args: {
		title: "No Data Available",
		data: [],
	},
};

export const CustomFormatters: Story = {
	args: {
		title: "Bandwidth Over Time",
		data: generateSampleData(24, 1024 * 1024 * 100), // ~100MB base
		color: "oklch(var(--color-chart-4))",
		formatValue: (v: number) => {
			if (v >= 1024 * 1024 * 1024) {
				return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
			}
			if (v >= 1024 * 1024) {
				return `${(v / (1024 * 1024)).toFixed(2)} MB`;
			}
			if (v >= 1024) {
				return `${(v / 1024).toFixed(2)} KB`;
			}
			return `${String(v)} B`;
		},
	},
};

export const MultipleCharts: Story = {
	render: () => (
		<div className="grid gap-4 md:grid-cols-2">
			<AnalyticsChart
				title="Requests Over Time"
				data={requestsData}
				color="oklch(var(--color-chart-1))"
			/>
			<AnalyticsChart
				title="Unique Visitors Over Time"
				data={visitorsData}
				color="oklch(var(--color-chart-2))"
			/>
			<AnalyticsChart
				title="Pageviews Over Time"
				data={generateSampleData(24, 350)}
				color="oklch(var(--color-chart-3))"
			/>
			<AnalyticsChart
				title="Errors Over Time"
				data={errorsData}
				color="oklch(var(--color-chart-5))"
			/>
		</div>
	),
};
