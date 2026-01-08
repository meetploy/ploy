"use client";

import {
	AlertCircle,
	CheckCircle2,
	Clock,
	Loader2,
	MailWarning,
	XCircle,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "@/lib/components/badge";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { useApi } from "@/lib/fetch-client";

interface QueueBinding {
	id: string;
	bindingName: string;
	queueId: string;
	queueName: string;
	maxAttempts: number;
	visibilityTimeoutSeconds: number;
}

interface QueuesPageClientProps {
	projectId: string;
	bindings: QueueBinding[];
}

export function QueuesPageClient({
	projectId,
	bindings,
}: QueuesPageClientProps) {
	const api = useApi();
	const [selectedQueueId, setSelectedQueueId] = useState<string>(
		bindings[0]?.queueId || "",
	);

	const currentBinding = bindings.find((b) => b.queueId === selectedQueueId);

	const { data: metricsData, isLoading: metricsLoading } = api.useQuery(
		"get",
		"/projects/{id}/queues/{queueId}/metrics",
		{
			params: {
				path: { id: projectId, queueId: selectedQueueId },
			},
		},
		{
			enabled: !!selectedQueueId,
			refetchInterval: 5000,
		},
	);

	const { data: messagesData, isLoading: messagesLoading } = api.useQuery(
		"get",
		"/projects/{id}/queues/{queueId}/messages",
		{
			params: {
				path: { id: projectId, queueId: selectedQueueId },
				query: { limit: "10" },
			},
		},
		{
			enabled: !!selectedQueueId,
			refetchInterval: 5000,
		},
	);

	const metrics = metricsData?.metrics;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Queues</h2>
					{bindings.length >= 1 && (
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Queue:</span>
							<Select
								value={selectedQueueId}
								onValueChange={setSelectedQueueId}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select queue" />
								</SelectTrigger>
								<SelectContent>
									{bindings.map((binding) => (
										<SelectItem key={binding.id} value={binding.queueId}>
											{binding.queueName}
											<span className="ml-2 text-xs text-muted-foreground">
												({binding.bindingName})
											</span>
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					)}
				</div>

				{currentBinding && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>Max attempts: {currentBinding.maxAttempts}</span>
						<span>
							Visibility timeout: {currentBinding.visibilityTimeoutSeconds}s
						</span>
					</div>
				)}

				{/* Metrics Cards */}
				<div className="grid gap-4 md:grid-cols-5">
					<Card>
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardTitle className="text-sm font-medium">Pending</CardTitle>
							<Clock className="h-4 w-4 text-muted-foreground" />
						</CardHeader>
						<CardContent>
							<div className="text-2xl font-bold">
								{metricsLoading ? (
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
								{metricsLoading ? (
									<Loader2 className="h-5 w-5 animate-spin" />
								) : (
									(metrics?.processing ?? 0)
								)}
							</div>
						</CardContent>
					</Card>
					<Card>
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardTitle className="text-sm font-medium">
								Acknowledged
							</CardTitle>
							<CheckCircle2 className="h-4 w-4 text-green-500" />
						</CardHeader>
						<CardContent>
							<div className="text-2xl font-bold">
								{metricsLoading ? (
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
								{metricsLoading ? (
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
								{metricsLoading ? (
									<Loader2 className="h-5 w-5 animate-spin" />
								) : (
									(metrics?.deadLetter ?? 0)
								)}
							</div>
						</CardContent>
					</Card>
				</div>

				{/* Recent Messages */}
				<Card>
					<CardHeader>
						<CardTitle>Recent Messages</CardTitle>
						<CardDescription>
							Latest messages in this queue (auto-refreshes every 5 seconds)
						</CardDescription>
					</CardHeader>
					<CardContent>
						{messagesLoading ? (
							<div className="flex items-center justify-center py-8">
								<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
							</div>
						) : messagesData?.messages?.length === 0 ? (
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
									{messagesData?.messages?.map((message) => (
										<TableRow key={message.id}>
											<TableCell className="font-mono text-xs">
												{message.id.slice(0, 8)}...
											</TableCell>
											<TableCell>
												<StatusBadge status={message.status} />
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
			</div>
		</div>
	);
}

function StatusBadge({ status }: { status: string }) {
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
				<Badge
					variant="outline"
					className="gap-1 border-blue-500 text-blue-500"
				>
					<Loader2 className="h-3 w-3 animate-spin" />
					Processing
				</Badge>
			);
		case "ACKNOWLEDGED":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-green-500 text-green-500"
				>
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
				<Badge
					variant="outline"
					className="gap-1 border-orange-500 text-orange-500"
				>
					<AlertCircle className="h-3 w-3" />
					Dead Letter
				</Badge>
			);
		default:
			return <Badge variant="outline">{status}</Badge>;
	}
}
