"use client";

import { useState } from "react";

import { QueueMetricsCards, QueueMessagesTable } from "@/components/queues";
import { RequestLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
import { useApi } from "@/lib/fetch-client";

import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
} from "@meetploy/storybook";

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
		bindings[0]?.queueId ?? "",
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
			<div className="flex-1 space-y-8 pt-6">
				{/* Header Section */}
				<header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
					<div>
						<h1 className="text-3xl font-bold dark:text-white text-gray-900 tracking-tight">
							Queues
						</h1>
						{currentBinding && (
							<div className="flex items-center gap-6 mt-2 text-sm dark:text-gray-500 text-gray-600 font-medium">
								<span>Max attempts: {currentBinding.maxAttempts}</span>
								<span>
									Visibility timeout: {currentBinding.visibilityTimeoutSeconds}s
								</span>
							</div>
						)}
					</div>

					{bindings.length >= 1 && (
						<div className="w-full md:w-64">
							<div className="flex items-center gap-3">
								<span className="text-sm dark:text-gray-400 text-gray-500">
									Queue:
								</span>
								<Select
									value={selectedQueueId}
									onValueChange={setSelectedQueueId}
								>
									<SelectTrigger className="flex-1 dark:bg-[#1a1a1a] bg-white dark:border-white/[0.08] border-gray-200">
										<div className="flex items-center gap-2">
											<span className="text-sm font-medium dark:text-white text-gray-900">
												{currentBinding?.queueName ?? "Select queue"}
											</span>
											<span className="text-xs dark:text-gray-600 text-gray-400 uppercase tracking-wider">
												({currentBinding?.bindingName ?? ""})
											</span>
										</div>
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
						</div>
					)}
				</header>

				<RequestLogsOffNote place="queues" />

				{/* Status Cards Grid */}
				<QueueMetricsCards
					metrics={metricsData?.metrics}
					isLoading={metricsLoading}
				/>

				{/* Message Table Section */}
				<QueueMessagesTable
					messages={messagesData?.messages}
					isLoading={messagesLoading}
				/>
			</div>
		</div>
	);
}
