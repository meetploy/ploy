"use client";

import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { useMemo, useState } from "react";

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
import { cn, formatBytes } from "@/lib/utils";

export interface ProjectUsageRow {
	id: string;
	name: string;
	/** Swatch color matching the project's line in the charts. */
	color?: string;
	requests: number;
	errors: number;
	requestBytes: number;
	responseBytes: number;
	/** Total CPU time across all requests, in milliseconds. */
	cpuTime: number;
	/** Requests are only counted, so wall and response times are not known. */
	requestLogsOff?: boolean;
	/** Total wall time across all requests, in milliseconds. */
	wallTime: number | null;
	/** Mean wall time per request, in milliseconds; null when nothing was timed. */
	avgResponseTime: number | null;
}

export type ProjectUsageSortKey =
	| "name"
	| "requests"
	| "errors"
	| "bandwidth"
	| "cpuTime"
	| "wallTime"
	| "avgResponseTime";

export interface AnalyticsProjectsTableProps {
	title?: string;
	rows: ProjectUsageRow[];
	isLoading?: boolean;
	defaultSort?: ProjectUsageSortKey;
	formatDuration: (ms: number | null | undefined) => string;
	onSelectProject?: (projectId: string) => void;
	className?: string;
}

interface Column {
	key: ProjectUsageSortKey;
	label: string;
	numeric: boolean;
	sortValue: (row: ProjectUsageRow) => number | string;
}

const COLUMNS: Column[] = [
	{ key: "name", label: "Project", numeric: false, sortValue: (r) => r.name },
	{
		key: "requests",
		label: "Requests",
		numeric: true,
		sortValue: (r) => r.requests,
	},
	{ key: "errors", label: "Errors", numeric: true, sortValue: (r) => r.errors },
	{
		key: "bandwidth",
		label: "Bandwidth",
		numeric: true,
		sortValue: (r) => r.requestBytes + r.responseBytes,
	},
	{
		key: "cpuTime",
		label: "CPU time",
		numeric: true,
		sortValue: (r) => r.cpuTime,
	},
	{
		key: "wallTime",
		label: "Wall time",
		numeric: true,
		sortValue: (r) => r.wallTime ?? -1,
	},
	{
		key: "avgResponseTime",
		label: "Avg response",
		numeric: true,
		sortValue: (r) => r.avgResponseTime ?? -1,
	},
];

/** Per-project usage totals, sortable by any column. */
export function AnalyticsProjectsTable({
	title = "Usage by project",
	rows,
	isLoading,
	defaultSort = "requests",
	formatDuration,
	onSelectProject,
	className,
}: AnalyticsProjectsTableProps) {
	const [sortKey, setSortKey] = useState<ProjectUsageSortKey>(defaultSort);
	const [descending, setDescending] = useState(defaultSort !== "name");

	const sorted = useMemo(() => {
		const column = COLUMNS.find((c) => c.key === sortKey) ?? COLUMNS[0];
		const direction = descending ? -1 : 1;
		return [...rows].sort((a, b) => {
			const av = column.sortValue(a);
			const bv = column.sortValue(b);
			if (typeof av === "string" && typeof bv === "string") {
				return av.localeCompare(bv) * direction;
			}
			return (Number(av) - Number(bv)) * direction;
		});
	}, [rows, sortKey, descending]);

	const toggleSort = (key: ProjectUsageSortKey) => {
		if (key === sortKey) {
			setDescending((d) => !d);
			return;
		}
		setSortKey(key);
		setDescending(key !== "name");
	};

	return (
		<Card className={cn("py-4", className)}>
			<CardHeader>
				<CardTitle className="text-sm font-medium">{title}</CardTitle>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<Skeleton className="h-[200px] w-full" />
				) : rows.length === 0 ? (
					<p className="text-muted-foreground text-sm">No data available</p>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								{COLUMNS.map((column) => {
									const active = column.key === sortKey;
									const Icon = active
										? descending
											? ArrowDown
											: ArrowUp
										: ArrowUpDown;
									return (
										<TableHead
											key={column.key}
											className={cn(column.numeric && "text-right")}
											aria-sort={
												active
													? descending
														? "descending"
														: "ascending"
													: "none"
											}
										>
											<button
												type="button"
												onClick={() => {
													toggleSort(column.key);
												}}
												className={cn(
													"hover:text-foreground inline-flex items-center gap-1",
													active ? "text-foreground" : "text-muted-foreground",
												)}
											>
												{column.label}
												<Icon
													className={cn("h-3 w-3", !active && "opacity-50")}
												/>
											</button>
										</TableHead>
									);
								})}
							</TableRow>
						</TableHeader>
						<TableBody>
							{sorted.map((row) => (
								<TableRow key={row.id}>
									<TableCell className="font-medium">
										<button
											type="button"
											onClick={
												onSelectProject
													? () => {
															onSelectProject(row.id);
														}
													: undefined
											}
											className={cn(
												"inline-flex items-center gap-2 text-left",
												onSelectProject && "hover:underline",
											)}
										>
											{row.color && (
												<span
													aria-hidden
													className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
													style={{ backgroundColor: row.color }}
												/>
											)}
											{row.name}
										</button>
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{row.requests.toLocaleString()}
									</TableCell>
									<TableCell
										className={cn(
											"text-right tabular-nums",
											row.errors > 0 && "text-red-600 dark:text-red-400",
										)}
									>
										{row.errors.toLocaleString()}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										<div>
											{formatBytes(row.requestBytes + row.responseBytes)}
										</div>
										<div className="text-muted-foreground text-xs">
											{formatBytes(row.requestBytes)} in ·{" "}
											{formatBytes(row.responseBytes)} out
										</div>
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{formatDuration(row.cpuTime)}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{row.requestLogsOff ? "Off" : formatDuration(row.wallTime)}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{row.requestLogsOff
											? "Off"
											: formatDuration(row.avgResponseTime)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
			</CardContent>
		</Card>
	);
}
