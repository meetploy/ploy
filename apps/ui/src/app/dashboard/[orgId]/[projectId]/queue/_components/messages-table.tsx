"use client";

import { formatDistanceToNow } from "date-fns";
import { RotateCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/lib/components/dialog";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import { Skeleton } from "@/lib/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { useApi } from "@/lib/fetch-client";

interface MessagesTableProps {
	projectId: string;
	selectedMessageId: string | null;
	onSelectMessage: (id: string | null) => void;
}

type MessageStatus =
	| "pending"
	| "processing"
	| "acknowledged"
	| "failed"
	| "dead_letter";

const statusVariants: Record<
	MessageStatus,
	"default" | "secondary" | "destructive" | "outline"
> = {
	pending: "outline",
	processing: "secondary",
	acknowledged: "default",
	failed: "destructive",
	dead_letter: "destructive",
};

const statusLabels: Record<MessageStatus, string> = {
	pending: "Pending",
	processing: "Processing",
	acknowledged: "Acknowledged",
	failed: "Failed",
	dead_letter: "Dead Letter",
};

export function MessagesTable({
	projectId,
	selectedMessageId,
	onSelectMessage,
}: MessagesTableProps) {
	const api = useApi();
	const [statusFilter, setStatusFilter] = useState<string>("all");

	const { data, isLoading, error, refetch } = api.useQuery(
		"get",
		"/projects/{id}/queue/messages",
		{
			params: {
				path: { id: projectId },
				query: {
					status: statusFilter !== "all" ? (statusFilter as any) : undefined,
					limit: 50,
				},
			},
		},
		{
			refetchInterval: 5000,
		},
	);

	const { data: messageDetails, isLoading: detailsLoading } = api.useQuery(
		"get",
		"/projects/{id}/queue/messages/{messageId}",
		{
			params: {
				path: { id: projectId, messageId: selectedMessageId || "" },
			},
		},
		{
			enabled: !!selectedMessageId,
		},
	);

	const retryMutation = api.useMutation(
		"post",
		"/projects/{id}/queue/messages/{messageId}/retry",
	);

	const handleRetry = async (messageId: string) => {
		try {
			await retryMutation.mutateAsync({
				params: {
					path: { id: projectId, messageId },
				},
			});
			toast.success("Message queued for retry");
			refetch();
		} catch {
			toast.error("Failed to retry message");
		}
	};

	if (isLoading) {
		return (
			<Card>
				<CardHeader>
					<CardTitle>Messages</CardTitle>
				</CardHeader>
				<CardContent>
					<div className="space-y-2">
						{[...Array(5)].map((_, i) => (
							<Skeleton key={i} className="h-12 w-full" />
						))}
					</div>
				</CardContent>
			</Card>
		);
	}

	if (error) {
		return (
			<Card>
				<CardHeader>
					<CardTitle>Messages</CardTitle>
				</CardHeader>
				<CardContent>
					<p className="text-sm text-muted-foreground">
						Failed to load messages
					</p>
				</CardContent>
			</Card>
		);
	}

	const messages = data?.messages || [];

	return (
		<>
			<Card>
				<CardHeader>
					<div className="flex items-center justify-between">
						<div>
							<CardTitle>Messages</CardTitle>
							<CardDescription>
								{data?.total || 0} total messages
							</CardDescription>
						</div>
						<Select value={statusFilter} onValueChange={setStatusFilter}>
							<SelectTrigger className="w-40">
								<SelectValue placeholder="Filter by status" />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">All</SelectItem>
								<SelectItem value="pending">Pending</SelectItem>
								<SelectItem value="processing">Processing</SelectItem>
								<SelectItem value="acknowledged">Acknowledged</SelectItem>
								<SelectItem value="failed">Failed</SelectItem>
							</SelectContent>
						</Select>
					</div>
				</CardHeader>
				<CardContent>
					{messages.length === 0 ? (
						<p className="text-sm text-muted-foreground py-8 text-center">
							No messages found
						</p>
					) : (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Queue</TableHead>
									<TableHead>Status</TableHead>
									<TableHead>Attempts</TableHead>
									<TableHead>Created</TableHead>
									<TableHead>Actions</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{messages.map((message) => (
									<TableRow
										key={message.id}
										className="cursor-pointer"
										onClick={() => onSelectMessage(message.id)}
									>
										<TableCell className="font-mono text-sm">
											{message.queueName}
										</TableCell>
										<TableCell>
											<Badge
												variant={
													statusVariants[message.status as MessageStatus]
												}
											>
												{statusLabels[message.status as MessageStatus] ||
													message.status}
											</Badge>
										</TableCell>
										<TableCell>
											{message.attempt} / {message.maxAttempts}
										</TableCell>
										<TableCell>
											{formatDistanceToNow(new Date(message.createdAt), {
												addSuffix: true,
											})}
										</TableCell>
										<TableCell>
											{message.status === "failed" && (
												<Button
													variant="ghost"
													size="sm"
													onClick={(e) => {
														e.stopPropagation();
														handleRetry(message.id);
													}}
													disabled={retryMutation.isPending}
												>
													<RotateCw className="h-4 w-4" />
												</Button>
											)}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
				</CardContent>
			</Card>

			<Dialog
				open={!!selectedMessageId}
				onOpenChange={(open) => !open && onSelectMessage(null)}
			>
				<DialogContent className="max-w-2xl">
					<DialogHeader>
						<DialogTitle>Message Details</DialogTitle>
						<DialogDescription>
							View message payload and delivery history
						</DialogDescription>
					</DialogHeader>

					{detailsLoading ? (
						<div className="space-y-4">
							<Skeleton className="h-20 w-full" />
							<Skeleton className="h-32 w-full" />
						</div>
					) : messageDetails?.message ? (
						<div className="space-y-4">
							<div>
								<h4 className="text-sm font-medium mb-2">Payload</h4>
								<pre className="bg-muted p-4 rounded-md text-sm overflow-auto max-h-48">
									{JSON.stringify(messageDetails.message.payload, null, 2)}
								</pre>
							</div>

							{messageDetails.message.lastError && (
								<div>
									<h4 className="text-sm font-medium mb-2">Last Error</h4>
									<pre className="bg-destructive/10 text-destructive p-4 rounded-md text-sm overflow-auto">
										{messageDetails.message.lastError}
									</pre>
								</div>
							)}

							{messageDetails.deliveries &&
								messageDetails.deliveries.length > 0 && (
									<div>
										<h4 className="text-sm font-medium mb-2">
											Delivery History
										</h4>
										<Table>
											<TableHeader>
												<TableRow>
													<TableHead>Attempt</TableHead>
													<TableHead>Status</TableHead>
													<TableHead>Duration</TableHead>
													<TableHead>Time</TableHead>
												</TableRow>
											</TableHeader>
											<TableBody>
												{messageDetails.deliveries.map((delivery) => (
													<TableRow key={delivery.id}>
														<TableCell>{delivery.attempt}</TableCell>
														<TableCell>
															<Badge
																variant={
																	delivery.success ? "default" : "destructive"
																}
															>
																{delivery.success ? "Success" : "Failed"}
															</Badge>
														</TableCell>
														<TableCell>
															{delivery.durationMs
																? `${delivery.durationMs}ms`
																: "-"}
														</TableCell>
														<TableCell>
															{formatDistanceToNow(
																new Date(delivery.createdAt),
																{
																	addSuffix: true,
																},
															)}
														</TableCell>
													</TableRow>
												))}
											</TableBody>
										</Table>
									</div>
								)}
						</div>
					) : (
						<p className="text-sm text-muted-foreground">
							Failed to load message details
						</p>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}
