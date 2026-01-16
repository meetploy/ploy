import { AnalyticsTopPaths, type PathData } from "./analytics-top-paths";

import type { Meta, StoryObj } from "@storybook/react";

const meta: Meta<typeof AnalyticsTopPaths> = {
	title: "Analytics/TopPaths",
	component: AnalyticsTopPaths,
	parameters: {
		layout: "padded",
	},
	tags: ["autodocs"],
};

export default meta;
type Story = StoryObj<typeof meta>;

const samplePaths: PathData[] = [
	{ path: "/", count: 5420 },
	{ path: "/api/health", count: 3210 },
	{ path: "/dashboard", count: 2150 },
	{ path: "/api/users", count: 1890 },
	{ path: "/login", count: 1456 },
	{ path: "/api/projects", count: 1234 },
	{ path: "/settings", count: 987 },
	{ path: "/docs", count: 654 },
	{ path: "/api/deployments", count: 543 },
	{ path: "/profile", count: 321 },
];

export const Default: Story = {
	args: {
		paths: samplePaths,
	},
};

export const CustomTitle: Story = {
	args: {
		title: "Most Visited Pages",
		paths: samplePaths,
	},
};

export const Loading: Story = {
	args: {
		paths: [],
		isLoading: true,
	},
};

export const Empty: Story = {
	args: {
		paths: [],
	},
};

export const FewPaths: Story = {
	args: {
		paths: samplePaths.slice(0, 3),
	},
};

export const LongPaths: Story = {
	args: {
		paths: [
			{
				path: "/api/v1/organizations/org_123456789/projects/proj_987654321/deployments",
				count: 1500,
			},
			{
				path: "/dashboard/settings/integrations/github/repositories",
				count: 1200,
			},
			{ path: "/api/v2/users/user_abc123/sessions/active", count: 890 },
			{ path: "/docs/getting-started/quick-start-guide", count: 650 },
			{ path: "/api/internal/metrics/prometheus", count: 420 },
		],
	},
};

export const CustomFormatter: Story = {
	args: {
		paths: [
			{ path: "/", count: 1000000 },
			{ path: "/api", count: 500000 },
			{ path: "/dashboard", count: 250000 },
		],
		formatCount: (c: number) => {
			if (c >= 1000000) {
				return `${(c / 1000000).toFixed(1)}M`;
			}
			if (c >= 1000) {
				return `${(c / 1000).toFixed(1)}K`;
			}
			return c.toString();
		},
	},
};
