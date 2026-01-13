"use client";

import { Loader2 } from "lucide-react";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";

import { QueueStatusBadge } from "./queue-status-badge";

interface QueueMessage {
	id: string;
	status: string;
	payload?: unknown;
	attempt: number;
	createdAt: string;
}

interface QueueMessagesTableProps {
	messages: QueueMessage[] | undefined;
	isLoading: boolean;
}

export function QueueMessagesTable({
	messages,
	isLoading,
}: QueueMessagesTableProps) {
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
