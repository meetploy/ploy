"use client";

import { Loader2 } from "lucide-react";

import { GlassContainer } from "@meetploy/storybook";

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
		<GlassContainer rounded="2xl" shadow="lg" className="p-0 overflow-hidden">
			<div className="p-5 border-b dark:border-white/[0.08] border-gray-200">
				<h2 className="text-lg font-semibold dark:text-white text-gray-900">
					Recent Messages
				</h2>
				<p className="text-sm dark:text-gray-500 text-gray-600 mt-1">
					Latest messages in this queue (auto-refreshes every 5 seconds)
				</p>
			</div>

			{isLoading ? (
				<div className="flex items-center justify-center py-8">
					<Loader2 className="h-6 w-6 animate-spin dark:text-gray-400 text-gray-500" />
				</div>
			) : !messages?.length ? (
				<div className="flex items-center justify-center py-8 dark:text-gray-500 text-gray-500">
					No messages in this queue
				</div>
			) : (
				<div className="overflow-x-auto">
					<table className="w-full text-left text-sm">
						<thead>
							<tr className="dark:bg-white/[0.02] bg-black/[0.02] border-b dark:border-white/[0.08] border-gray-200">
								<th className="px-5 py-3 font-medium dark:text-gray-400 text-gray-600">
									ID
								</th>
								<th className="px-5 py-3 font-medium dark:text-gray-400 text-gray-600">
									Status
								</th>
								<th className="px-5 py-3 font-medium dark:text-gray-400 text-gray-600">
									Payload
								</th>
								<th className="px-5 py-3 font-medium dark:text-gray-400 text-gray-600">
									Attempt
								</th>
								<th className="px-5 py-3 font-medium dark:text-gray-400 text-gray-600">
									Created
								</th>
							</tr>
						</thead>
						<tbody className="divide-y dark:divide-white/[0.08] divide-gray-200">
							{messages.map((message) => (
								<tr
									key={message.id}
									className="group dark:hover:bg-white/[0.04] hover:bg-black/[0.02] transition-colors duration-200"
								>
									<td className="px-5 py-3.5 font-mono text-xs dark:text-gray-300 text-gray-700">
										{message.id.slice(0, 8)}...
									</td>
									<td className="px-5 py-3.5">
										<QueueStatusBadge status={message.status} />
									</td>
									<td className="px-5 py-3.5 font-mono text-xs dark:text-gray-400 text-gray-600 max-w-xs truncate">
										{JSON.stringify(message.payload)}
									</td>
									<td className="px-5 py-3.5 dark:text-gray-300 text-gray-700">
										{message.attempt}
									</td>
									<td className="px-5 py-3.5 dark:text-gray-400 text-gray-500 whitespace-nowrap">
										{new Date(message.createdAt).toLocaleString()}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</GlassContainer>
	);
}
