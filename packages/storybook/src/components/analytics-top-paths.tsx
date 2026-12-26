"use client";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";

export interface PathData {
	path: string;
	count: number;
}

export interface AnalyticsTopPathsProps {
	title?: string;
	paths: PathData[];
	isLoading?: boolean;
	formatCount?: (count: number) => string;
	/** Header of the key column. */
	keyLabel?: string;
	/** Header of the count column. */
	countLabel?: string;
	emptyMessage?: string;
	className?: string;
}

export function AnalyticsTopPaths({
	title = "Top Paths",
	paths,
	isLoading,
	formatCount = (c) => c.toLocaleString(),
	keyLabel = "Path",
	countLabel = "Requests",
	emptyMessage = "No data available",
	className,
}: AnalyticsTopPathsProps) {
	const totalRequests = paths.reduce((sum, p) => sum + p.count, 0);

	if (isLoading) {
		return (
			<Card className={cn("py-4", className)}>
				<CardHeader>
					<CardTitle className="text-sm font-medium">{title}</CardTitle>
				</CardHeader>
				<CardContent>
					<Skeleton className="h-[200px] w-full" />
				</CardContent>
			</Card>
		);
	}

	if (paths.length === 0) {
		return (
			<Card className={cn("py-4", className)}>
				<CardHeader>
					<CardTitle className="text-sm font-medium">{title}</CardTitle>
				</CardHeader>
				<CardContent>
					<p className="text-muted-foreground text-sm">{emptyMessage}</p>
				</CardContent>
			</Card>
		);
	}

	return (
		<Card className={cn("py-4", className)}>
			<CardHeader>
				<CardTitle className="text-sm font-medium">{title}</CardTitle>
			</CardHeader>
			<CardContent>
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>{keyLabel}</TableHead>
							<TableHead className="text-right">{countLabel}</TableHead>
							<TableHead className="text-right">%</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{paths.map((path, idx) => (
							<TableRow key={idx}>
								<TableCell className="font-mono text-sm truncate max-w-[300px]">
									{path.path}
								</TableCell>
								<TableCell className="text-right">
									{formatCount(path.count)}
								</TableCell>
								<TableCell className="text-right text-muted-foreground">
									{totalRequests > 0
										? ((path.count / totalRequests) * 100).toFixed(1)
										: "0"}
									%
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</CardContent>
		</Card>
	);
}
