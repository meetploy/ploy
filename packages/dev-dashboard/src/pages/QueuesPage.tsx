import { useQuery } from "@tanstack/react-query";
import {
	AlertCircle,
	CheckCircle2,
	Clock,
	Loader2,
	MailWarning,
	XCircle,
} from "lucide-react";
import { useParams } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fetchQueueMessages, fetchQueueMetrics, type QueueMessage, type QueueMetrics } from "@/lib/api";

function QueueStatusBadge({ status }: { status: string }) {
	switch (status) {
		case "PENDING":
			return (
				<Badge variant="outline" className="gap-1">
					<Clock className="h-3 w-3" />
					Pending
				</Badge>
			);
		case "PROCESSING":
			return (
				<Badge variant="outline" className="gap-1 border-blue-500 text-blue-500">
					<Loader2 className="h-3 w-3 animate-spin" />
					Processing
				</Badge>
			);
		case "ACKNOWLEDGED":
			return (
				<Badge variant="outline" className="gap-1 border-green-500 text-green-500">
					<CheckCircle2 className="h-3 w-3" />
					Acknowledged
				</Badge>
			);
		case "FAILED":
			return (
				<Badge variant="outline" className="gap-1 border-red-500 text-red-500">
					<XCircle className="h-3 w-3" />
					Failed
				</Badge>
			);
		case "DEAD_LETTER":
			return (
				<Badge variant="outline" className="gap-1 border-orange-500 text-orange-500">
					<AlertCircle className="h-3 w-3" />
					Dead Letter
				</Badge>
			);
		default:
			return <Badge variant="outline">{status}</Badge>;
	}
}

function QueueMetricsCards({
	metrics,
	isLoading,
}: {
	metrics: QueueMetrics | undefined;
	isLoading: boolean;
}) {
	return (
		<div className="grid gap-4 md:grid-cols-5">
			<Card>
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-sm font-medium">Pending</CardTitle>
					<Clock className="h-4 w-4 text-muted-foreground" />
				</CardHeader>
				<CardContent>
					<div className="text-2xl font-bold">
						{isLoading ? (
							<Loader2 className="h-5 w-5 animate-spin" />
						) : (
							(metrics?.pending ?? 0)
						)}
					</div>
				</CardContent>
			</Card>
			<Card>
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-sm font-medium">Processing</CardTitle>
					<Loader2 className="h-4 w-4 text-muted-foreground" />
				</CardHeader>
				<CardContent>
					<div className="text-2xl font-bold">
						{isLoading ? (
							<Loader2 className="h-5 w-5 animate-spin" />
						) : (
							(metrics?.processing ?? 0)
						)}
					</div>
				</CardContent>
			</Card>
			<Card>
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-sm font-medium">Acknowledged</CardTitle>
					<CheckCircle2 className="h-4 w-4 text-green-500" />
				</CardHeader>
				<CardContent>
					<div className="text-2xl font-bold">
						{isLoading ? (
							<Loader2 className="h-5 w-5 animate-spin" />
						) : (
							(metrics?.acknowledged ?? 0)
						)}
					</div>
				</CardContent>
			</Card>
			<Card>
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-sm font-medium">Failed</CardTitle>
					<XCircle className="h-4 w-4 text-red-500" />
				</CardHeader>
				<CardContent>
					<div className="text-2xl font-bold">
						{isLoading ? (
							<Loader2 className="h-5 w-5 animate-spin" />
						) : (
							(metrics?.failed ?? 0)
						)}
					</div>
				</CardContent>
			</Card>
			<Card>
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-sm font-medium">Dead Letter</CardTitle>
					<MailWarning className="h-4 w-4 text-orange-500" />
				</CardHeader>
				<CardContent>
					<div className="text-2xl font-bold">
						{isLoading ? (
							<Loader2 className="h-5 w-5 animate-spin" />
						) : (
							(metrics?.deadLetter ?? 0)
						)}
					</div>
				</CardContent>
			</Card>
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
					<div className="flex items-center justify-center py-8">
						<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
					</div>
				) : !messages?.length ? (
					<div className="flex items-center justify-center py-8 text-muted-foreground">
						No messages in this queue
					</div>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>ID</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Payload</TableHead>
								<TableHead>Attempt</TableHead>
								<TableHead>Created</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{messages.map((message) => (
								<TableRow key={message.id}>
									<TableCell className="font-mono text-xs">
										{message.id.slice(0, 8)}...
									</TableCell>
									<TableCell>
										<QueueStatusBadge status={message.status} />
									</TableCell>
									<TableCell className="max-w-[200px] truncate font-mono text-xs">
										{JSON.stringify(message.payload)}
									</TableCell>
									<TableCell>{message.attempt}</TableCell>
									<TableCell className="text-xs text-muted-foreground">
										{new Date(message.createdAt).toLocaleString()}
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
				<h2 className="text-3xl font-bold tracking-tight">Queue: {bindingName}</h2>

				<QueueMetricsCards metrics={metricsData?.metrics} isLoading={metricsLoading} />

				<QueueMessagesTable messages={messagesData?.messages} isLoading={messagesLoading} />
			</div>
		</div>
	);
}
