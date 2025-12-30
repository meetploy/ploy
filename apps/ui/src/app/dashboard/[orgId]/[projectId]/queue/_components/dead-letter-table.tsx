"use client";

import { formatDistanceToNow } from "date-fns";
import { RotateCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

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

interface DeadLetterTableProps {
	projectId: string;
}

export function DeadLetterTable({ projectId }: DeadLetterTableProps) {
	const api = useApi();
	const [selectedMessageId, setSelectedMessageId] = useState<string | null>(
		null,
	);

	const { data, isLoading, error, refetch } = api.useQuery(
		"get",
		"/projects/{id}/queue/dead-letter",
		{
			params: {
				path: { id: projectId },
				query: { limit: 50 },
			},
		},
		{
			refetchInterval: 10000,
		},
	);

	const requeueMutation = api.useMutation(
		"post",
		"/projects/{id}/queue/dead-letter/{messageId}/requeue",
	);

	const handleRequeue = async (messageId: string) => {
		try {
			await requeueMutation.mutateAsync({
				params: {
					path: { id: projectId, messageId },
				},
			});
			toast.success("Message requeued successfully");
			refetch();
		} catch {
			toast.error("Failed to requeue message");
		}
	};

	const selectedMessage = data?.messages?.find(
		(m) => m.id === selectedMessageId,
	);

	if (isLoading) {
		return (
			<Card>
				<CardHeader>
					<CardTitle>Dead Letter Queue</CardTitle>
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
					<CardTitle>Dead Letter Queue</CardTitle>
				</CardHeader>
				<CardContent>
					<p className="text-sm text-muted-foreground">
						Failed to load dead letter messages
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
					<CardTitle>Dead Letter Queue</CardTitle>
					<CardDescription>
						Messages that failed all retry attempts ({data?.total || 0} total)
					</CardDescription>
				</CardHeader>
				<CardContent>
					{messages.length === 0 ? (
						<p className="text-sm text-muted-foreground py-8 text-center">
							No dead letter messages
						</p>
					) : (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Queue</TableHead>
									<TableHead>Attempts</TableHead>
									<TableHead>Last Error</TableHead>
									<TableHead>Dead Lettered</TableHead>
									<TableHead>Actions</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{messages.map((message) => (
									<TableRow
										key={message.id}
										className="cursor-pointer"
										onClick={() => setSelectedMessageId(message.id)}
									>
										<TableCell className="font-mono text-sm">
											{message.queueName}
										</TableCell>
										<TableCell>{message.attempt}</TableCell>
										<TableCell className="max-w-xs truncate">
											{message.lastError || "-"}
										</TableCell>
										<TableCell>
											{message.deadLetteredAt
												? formatDistanceToNow(
														new Date(message.deadLetteredAt),
														{
															addSuffix: true,
														},
													)
												: "-"}
										</TableCell>
										<TableCell>
											<Button
												variant="ghost"
												size="sm"
												onClick={(e) => {
													e.stopPropagation();
													handleRequeue(message.id);
												}}
												disabled={requeueMutation.isPending}
											>
												<RotateCw className="h-4 w-4 mr-1" />
												Requeue
											</Button>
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
				onOpenChange={(open) => !open && setSelectedMessageId(null)}
			>
				<DialogContent className="max-w-2xl">
					<DialogHeader>
						<DialogTitle>Dead Letter Message</DialogTitle>
						<DialogDescription>
							View failed message details and requeue
						</DialogDescription>
					</DialogHeader>

					{selectedMessage ? (
						<div className="space-y-4">
							<div>
								<h4 className="text-sm font-medium mb-2">Payload</h4>
								<pre className="bg-muted p-4 rounded-md text-sm overflow-auto max-h-48">
									{JSON.stringify(selectedMessage.payload, null, 2)}
								</pre>
							</div>

							{selectedMessage.lastError && (
								<div>
									<h4 className="text-sm font-medium mb-2">Last Error</h4>
									<pre className="bg-destructive/10 text-destructive p-4 rounded-md text-sm overflow-auto">
										{selectedMessage.lastError}
									</pre>
								</div>
							)}

							<div className="flex justify-end">
								<Button
									onClick={() => handleRequeue(selectedMessage.id)}
									disabled={requeueMutation.isPending}
								>
									<RotateCw className="h-4 w-4 mr-2" />
									Requeue Message
								</Button>
							</div>
						</div>
					) : (
						<p className="text-sm text-muted-foreground">Message not found</p>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}
