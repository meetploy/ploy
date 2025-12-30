"use client";

import { useState } from "react";

import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/lib/components/tabs";

import { DeadLetterTable } from "./dead-letter-table";
import { MessagesTable } from "./messages-table";
import { QueueStats } from "./queue-stats";

interface QueuePageClientProps {
	projectId: string;
}

export function QueuePageClient({ projectId }: QueuePageClientProps) {
	const [selectedMessageId, setSelectedMessageId] = useState<string | null>(
		null,
	);

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Queue</h2>
				</div>

				<QueueStats projectId={projectId} />

				<Tabs defaultValue="messages">
					<TabsList>
						<TabsTrigger value="messages">Messages</TabsTrigger>
						<TabsTrigger value="dead-letter">Dead Letter</TabsTrigger>
					</TabsList>

					<TabsContent value="messages" className="mt-4">
						<MessagesTable
							projectId={projectId}
							selectedMessageId={selectedMessageId}
							onSelectMessage={setSelectedMessageId}
						/>
					</TabsContent>

					<TabsContent value="dead-letter" className="mt-4">
						<DeadLetterTable projectId={projectId} />
					</TabsContent>
				</Tabs>
			</div>
		</div>
	);
}
