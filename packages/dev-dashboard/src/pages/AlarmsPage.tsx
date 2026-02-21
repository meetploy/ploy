import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Clock, Repeat } from "lucide-react";
import { useParams } from "react-router-dom";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Time,
} from "@meetploy/storybook";
import {
	EmptyState,
	LoadingState,
	MetricCard,
	PageHeader,
	TruncatedId,
} from "@/components/shared";
import { AlarmStatusBadge } from "@/components/status-badges";
import {
	fetchAlarmEntries,
	fetchAlarmExecutions,
	fetchAlarmMetrics,
	type AlarmEntry,
	type AlarmExecution,
	type AlarmMetrics,
} from "@/lib/api";

function formatInterval(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	const totalSeconds = Math.floor(ms / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const totalMinutes = Math.floor(totalSeconds / 60);
	const remainingSeconds = totalSeconds % 60;
	if (totalMinutes < 60) {
		return remainingSeconds === 0
			? `${totalMinutes}m`
			: `${totalMinutes}m ${remainingSeconds}s`;
	}
	const totalHours = Math.floor(totalMinutes / 60);
	const remainingMinutes = totalMinutes % 60;
	if (totalHours < 24) {
		return remainingMinutes === 0
			? `${totalHours}h`
			: `${totalHours}h ${remainingMinutes}m`;
	}
	const totalDays = Math.floor(totalHours / 24);
	const remainingHours = totalHours % 24;
	return remainingHours === 0
		? `${totalDays}d`
		: `${totalDays}d ${remainingHours}h`;
}

function AlarmMetricsCards({
	metrics,
	isLoading,
}: {
	metrics: AlarmMetrics | undefined;
	isLoading: boolean;
}) {
	return (
		<div className="grid gap-4 md:grid-cols-2">
			<MetricCard
				title="Pending"
				value={metrics?.pending ?? 0}
				icon={<Clock className="h-4 w-4 text-muted-foreground" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Fired"
				value={metrics?.fired ?? 0}
				icon={<CheckCircle2 className="h-4 w-4 text-green-500" />}
				isLoading={isLoading}
			/>
		</div>
	);
}

function AlarmEntriesTable({
	entries,
	isLoading,
}: {
	entries: AlarmEntry[] | undefined;
	isLoading: boolean;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Scheduled Alarms</CardTitle>
				<CardDescription>
					Alarm entries scheduled by your worker (auto-refreshes every 5
					seconds)
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<LoadingState />
				) : !entries?.length ? (
					<EmptyState>No alarms scheduled</EmptyState>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>ID</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Scheduled Time</TableHead>
								<TableHead>Interval</TableHead>
								<TableHead>Payload</TableHead>
								<TableHead>Created</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{entries.map((entry) => (
								<TableRow key={entry.id}>
									<TableCell>
										<TruncatedId id={entry.id} />
									</TableCell>
									<TableCell>
										<AlarmStatusBadge status={entry.status} />
									</TableCell>
									<TableCell>
										<Time timestamp={entry.scheduledTime} />
									</TableCell>
									<TableCell className="text-xs">
										{entry.intervalMs != null ? (
											<span className="inline-flex items-center gap-1">
												<Repeat className="h-3 w-3" />
												{formatInterval(entry.intervalMs)}
											</span>
										) : (
											"-"
										)}
									</TableCell>
									<TableCell className="max-w-[200px] truncate font-mono text-xs">
										{entry.payload != null
											? JSON.stringify(entry.payload)
											: "-"}
									</TableCell>
									<TableCell>
										<Time timestamp={entry.createdAt} />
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

function AlarmExecutionsTable({
	executions,
	isLoading,
}: {
	executions: AlarmExecution[] | undefined;
	isLoading: boolean;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Execution History</CardTitle>
				<CardDescription>
					Recent alarm handler executions
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<LoadingState />
				) : !executions?.length ? (
					<EmptyState>No alarm executions yet</EmptyState>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Alarm ID</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Scheduled Time</TableHead>
								<TableHead>Duration</TableHead>
								<TableHead>Error</TableHead>
								<TableHead>Executed</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{executions.map((exec) => (
								<TableRow key={exec.id}>
									<TableCell>
										<TruncatedId id={exec.alarmId} />
									</TableCell>
									<TableCell>
										<AlarmStatusBadge status={exec.status} />
									</TableCell>
									<TableCell>
										<Time timestamp={exec.scheduledTime} />
									</TableCell>
									<TableCell>
										{exec.durationMs != null ? `${exec.durationMs}ms` : "-"}
									</TableCell>
									<TableCell className="max-w-[200px] truncate text-xs text-red-500">
										{exec.error ?? "-"}
									</TableCell>
									<TableCell>
										<Time timestamp={exec.createdAt} />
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

export function AlarmsPage() {
	const { binding } = useParams<{ binding: string }>();
	const bindingName = binding || "";

	const { data: metricsData, isLoading: metricsLoading } = useQuery({
		queryKey: ["alarmMetrics", bindingName],
		queryFn: () => fetchAlarmMetrics(bindingName),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	const { data: entriesData, isLoading: entriesLoading } = useQuery({
		queryKey: ["alarmEntries", bindingName],
		queryFn: () => fetchAlarmEntries(bindingName, 20),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	const { data: executionsData, isLoading: executionsLoading } = useQuery({
		queryKey: ["alarmExecutions", bindingName],
		queryFn: () => fetchAlarmExecutions(bindingName, 20),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<PageHeader title={`Alarms: ${bindingName}`} />

				<AlarmMetricsCards
					metrics={metricsData?.metrics}
					isLoading={metricsLoading}
				/>

				<AlarmEntriesTable
					entries={entriesData?.entries}
					isLoading={entriesLoading}
				/>

				<AlarmExecutionsTable
					executions={executionsData?.executions}
					isLoading={executionsLoading}
				/>
			</div>
		</div>
	);
}
