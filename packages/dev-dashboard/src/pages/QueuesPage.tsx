import { useQuery } from "@tanstack/react-query";
import {
	CheckCircle2,
	Clock,
	Loader2,
	MailWarning,
	XCircle,
} from "lucide-react";
import { useParams } from "react-router-dom";

import {
	EmptyState,
	LoadingState,
	MetricCard,
	PageHeader,
	TruncatedId,
} from "@/components/shared";
import { QueueStatusBadge } from "@/components/status-badges";
import {
	fetchQueueMessages,
	fetchQueueMetrics,
	type QueueMessage,
	type QueueMetrics,
} from "@/lib/api";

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

function QueueMetricsCards({
	metrics,
	isLoading,
}: {
	metrics: QueueMetrics | undefined;
	isLoading: boolean;
}) {
	return (
		<div className="grid gap-4 md:grid-cols-5">
			<MetricCard
				title="Pending"
				value={metrics?.pending ?? 0}
				icon={<Clock className="h-4 w-4 text-muted-foreground" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Processing"
				value={metrics?.processing ?? 0}
				icon={<Loader2 className="h-4 w-4 text-muted-foreground" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Acknowledged"
				value={metrics?.acknowledged ?? 0}
				icon={<CheckCircle2 className="h-4 w-4 text-green-500" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Failed"
				value={metrics?.failed ?? 0}
				icon={<XCircle className="h-4 w-4 text-red-500" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Dead Letter"
				value={metrics?.deadLetter ?? 0}
				icon={<MailWarning className="h-4 w-4 text-orange-500" />}
				isLoading={isLoading}
			/>
		</div>
	);
}

function QueueMessagesTable({
	messages,
	isLoading,
}: {
	messages: QueueMessage[] | undefined;
	isLoading: boolean;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Recent Messages</CardTitle>
				<CardDescription>
					Latest messages in this queue (auto-refreshes every 5 seconds)
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<LoadingState />
				) : !messages?.length ? (
					<EmptyState>No messages in this queue</EmptyState>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>ID</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Payload</TableHead>
								<TableHead>Attempt</TableHead>
								<TableHead>Last Error</TableHead>
								<TableHead>Created</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{messages.map((message) => (
								<TableRow key={message.id}>
									<TableCell>
										<TruncatedId id={message.id} />
									</TableCell>
									<TableCell>
										<QueueStatusBadge status={message.status} />
									</TableCell>
									<TableCell className="max-w-[200px] truncate font-mono text-xs">
										{JSON.stringify(message.payload)}
									</TableCell>
									<TableCell>{message.attempt}</TableCell>
									<TableCell
										className="max-w-[240px] truncate font-mono text-xs text-muted-foreground"
										title={message.lastError ?? undefined}
									>
										{message.lastError ?? "-"}
									</TableCell>
									<TableCell>
										<Time timestamp={message.createdAt} />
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

export function QueuesPage() {
	const { binding } = useParams<{ binding: string }>();
	const bindingName = binding || "";

	const { data: metricsData, isLoading: metricsLoading } = useQuery({
		queryKey: ["queueMetrics", bindingName],
		queryFn: () => fetchQueueMetrics(bindingName),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	const { data: messagesData, isLoading: messagesLoading } = useQuery({
		queryKey: ["queueMessages", bindingName],
		queryFn: () => fetchQueueMessages(bindingName, 10),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<PageHeader title={`Queue: ${bindingName}`} />

				<QueueMetricsCards
					metrics={metricsData?.metrics}
					isLoading={metricsLoading}
				/>

				<QueueMessagesTable
					messages={messagesData?.messages}
					isLoading={messagesLoading}
				/>
			</div>
		</div>
	);
}
