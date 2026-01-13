"use client";

import { useState } from "react";

import { QueueMetricsCards, QueueMessagesTable } from "@/components/queues";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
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
