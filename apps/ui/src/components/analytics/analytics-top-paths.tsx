"use client";

import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Skeleton } from "@/lib/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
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
	className?: string;
}

export function AnalyticsTopPaths({
	title = "Top Paths",
	paths,
	isLoading,
	formatCount = (c) => c.toLocaleString(),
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
					<p className="text-muted-foreground text-sm">No data available</p>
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
							<TableHead>Path</TableHead>
							<TableHead className="text-right">Requests</TableHead>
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
