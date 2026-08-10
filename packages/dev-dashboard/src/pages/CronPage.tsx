import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Clock, Play, XCircle } from "lucide-react";
import { useParams } from "react-router-dom";

import {
	EmptyState,
	LoadingState,
	MetricCard,
	PageHeader,
	TruncatedId,
} from "@/components/shared";
import { ExecutionStatusBadge } from "@/components/status-badges";
import {
	fetchCronExecutions,
	triggerCron,
	type CronExecution,
} from "@/lib/api";

import {
	Button,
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

function CronMetricsCards({
	executions,
	cronExpression,
	isLoading,
}: {
	executions: CronExecution[] | undefined;
	cronExpression: string | undefined;
	isLoading: boolean;
}) {
	const completed =
		executions?.filter((e) => e.status === "COMPLETED").length ?? 0;
	const failed = executions?.filter((e) => e.status === "FAILED").length ?? 0;

	return (
		<div className="grid gap-4 md:grid-cols-3">
			<MetricCard
				title="Schedule"
				value={cronExpression ?? "-"}
				icon={<Clock className="h-4 w-4 text-muted-foreground" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Completed"
				value={completed}
				icon={<CheckCircle2 className="h-4 w-4 text-green-500" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Failed"
				value={failed}
				icon={<XCircle className="h-4 w-4 text-red-500" />}
				isLoading={isLoading}
			/>
		</div>
	);
}

function CronExecutionsTable({
	executions,
	isLoading,
}: {
	executions: CronExecution[] | undefined;
	isLoading: boolean;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Execution History</CardTitle>
				<CardDescription>
					Recent cron handler executions (auto-refreshes every 5 seconds)
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<LoadingState />
				) : !executions?.length ? (
					<EmptyState>No cron executions yet</EmptyState>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>ID</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Triggered</TableHead>
								<TableHead>Duration</TableHead>
								<TableHead>Error</TableHead>
								<TableHead>Completed</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{executions.map((exec) => (
								<TableRow key={exec.id}>
									<TableCell>
										<TruncatedId id={exec.id} />
									</TableCell>
									<TableCell>
										<ExecutionStatusBadge status={exec.status} />
									</TableCell>
									<TableCell>
										<Time timestamp={exec.triggeredAt} />
									</TableCell>
									<TableCell>
										{exec.durationMs !== undefined && exec.durationMs !== null
											? `${exec.durationMs}ms`
											: "-"}
									</TableCell>
									<TableCell className="max-w-[200px] truncate text-xs text-red-500">
										{exec.error ?? "-"}
									</TableCell>
									<TableCell>
										{exec.completedAt ? (
											<Time timestamp={exec.completedAt} />
										) : (
											"-"
										)}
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

export function CronPage() {
	const { binding } = useParams<{ binding: string }>();
	const bindingName = binding || "";
	const queryClient = useQueryClient();

	const { data, isLoading } = useQuery({
		queryKey: ["cronExecutions", bindingName],
		queryFn: () => fetchCronExecutions(bindingName, 20),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	const triggerMutation = useMutation({
		mutationFn: () => triggerCron(bindingName),
		onSettled: () => {
			void queryClient.invalidateQueries({
				queryKey: ["cronExecutions", bindingName],
			});
		},
	});

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<PageHeader title={`Cron: ${bindingName}`}>
					<Button
						size="sm"
						disabled={!bindingName || triggerMutation.isPending}
						onClick={() => {
							triggerMutation.mutate();
						}}
					>
						<Play className="h-4 w-4 mr-1" />
						{triggerMutation.isPending ? "Running..." : "Run now"}
					</Button>
				</PageHeader>

				<CronMetricsCards
					executions={data?.executions}
					cronExpression={data?.cronExpression}
					isLoading={isLoading}
				/>

				<CronExecutionsTable
					executions={data?.executions}
					isLoading={isLoading}
				/>
			</div>
		</div>
	);
}
