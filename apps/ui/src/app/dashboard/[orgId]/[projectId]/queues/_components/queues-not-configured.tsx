"use client";

import { QueuesEmptyState } from "@/components/queues";

export function QueuesNotConfigured() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Queues</h2>
				</div>
				<QueuesEmptyState
					title="No Queue Bindings Configured"
					description="This project does not have any queue bindings configured."
				/>
			</div>
		</div>
	);
}
