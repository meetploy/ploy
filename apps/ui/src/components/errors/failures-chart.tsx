"use client";

import {
	Bar,
	BarChart,
	CartesianGrid,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";

import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	Skeleton,
} from "@meetploy/storybook";

import {
	FAILURE_CAUSES,
	shownFailureCauses,
	type FailureCauseCounts,
} from "./failure-causes";

import type { paths } from "@/lib/api/v1";

type FailurePoint =
	paths["/projects/{id}/errors"]["get"]["responses"]["200"]["content"]["application/json"]["timeseries"][number];

function formatHour(value: string, multiDay: boolean): string {
	const date = new Date(value);
	return multiDay
		? date.toLocaleDateString([], { month: "short", day: "numeric" })
		: date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function FailuresChart({
	data,
	causes,
	isLoading,
}: {
	data: FailurePoint[];
	/** The counts of the whole period: which causes get a color. */
	causes: FailureCauseCounts | undefined;
	isLoading: boolean;
}) {
	const multiDay = data.length > 48;

	return (
		<Card className="py-4">
			<CardHeader>
				<CardTitle className="text-sm font-medium">
					Failed requests over time
				</CardTitle>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<Skeleton className="h-[240px] w-full" />
				) : (
					<ResponsiveContainer width="100%" height={240}>
						<BarChart data={data}>
							<CartesianGrid
								strokeDasharray="3 3"
								stroke="var(--color-border)"
								vertical={false}
							/>
							<XAxis
								dataKey="timestamp"
								tickFormatter={(value: string) => formatHour(value, multiDay)}
								fontSize={12}
								stroke="var(--color-muted-foreground)"
								tickLine={false}
								axisLine={false}
								minTickGap={24}
							/>
							<YAxis
								allowDecimals={false}
								fontSize={12}
								stroke="var(--color-muted-foreground)"
								tickLine={false}
								axisLine={false}
								width={48}
							/>
							<Tooltip
								cursor={{ fill: "var(--color-muted)", opacity: 0.4 }}
								labelFormatter={(value: string) =>
									new Date(value).toLocaleString([], {
										month: "short",
										day: "numeric",
										hour: "2-digit",
										minute: "2-digit",
									})
								}
								contentStyle={{
									backgroundColor: "var(--color-card)",
									border: "1px solid var(--color-border)",
									borderRadius: "var(--radius)",
									fontSize: "12px",
									color: "var(--color-card-foreground)",
								}}
								labelStyle={{ color: "var(--color-card-foreground)" }}
							/>
							{shownFailureCauses(causes).map((cause) => (
								<Bar
									key={cause}
									dataKey={cause}
									name={FAILURE_CAUSES[cause].label}
									stackId="failures"
									fill={FAILURE_CAUSES[cause].color}
								/>
							))}
						</BarChart>
					</ResponsiveContainer>
				)}
			</CardContent>
		</Card>
	);
}
