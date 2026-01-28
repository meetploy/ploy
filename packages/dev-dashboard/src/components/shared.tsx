import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";

import { Card, CardContent, CardHeader, CardTitle } from "@meetploy/storybook";

/**
 * Centered loading spinner for content areas.
 */
export function LoadingState() {
	return (
		<div className="flex items-center justify-center py-8">
			<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
		</div>
	);
}

/**
 * Centered message for empty content areas.
 */
export function EmptyState({ children }: { children: ReactNode }) {
	return (
		<div className="flex items-center justify-center py-8 text-muted-foreground">
			{children}
		</div>
	);
}

/**
 * Displays a truncated ID (first 8 characters + ellipsis).
 */
export function TruncatedId({ id }: { id: string }) {
	return <span className="font-mono text-xs">{id.slice(0, 8)}...</span>;
}

/**
 * Displays a formatted timestamp.
 */
export function Timestamp({ date }: { date: string | Date }) {
	const d = typeof date === "string" ? new Date(date) : date;
	return (
		<span className="text-xs text-muted-foreground">{d.toLocaleString()}</span>
	);
}

/**
 * A metric card for displaying a single statistic.
 */
export function MetricCard({
	title,
	value,
	icon,
	isLoading,
}: {
	title: string;
	value: number | string;
	icon: ReactNode;
	isLoading?: boolean;
}) {
	return (
		<Card>
			<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
				<CardTitle className="text-sm font-medium">{title}</CardTitle>
				{icon}
			</CardHeader>
			<CardContent>
				<div className="text-2xl font-bold">
					{isLoading ? (
						<Loader2 className="h-5 w-5 animate-spin" />
					) : (
						value
					)}
				</div>
			</CardContent>
		</Card>
	);
}

/**
 * Page header with title.
 */
export function PageHeader({
	title,
	children,
}: {
	title: string;
	children?: ReactNode;
}) {
	return (
		<div className="flex items-center justify-between">
			<h2 className="text-3xl font-bold tracking-tight">{title}</h2>
			{children}
		</div>
	);
}
