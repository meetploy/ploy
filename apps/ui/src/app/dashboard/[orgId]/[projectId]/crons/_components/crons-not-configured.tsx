"use client";

import { CronsEmptyState } from "@/components/crons";

export function CronsNotConfigured() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Crons</h2>
				</div>
				<CronsEmptyState
					title="No Cron Bindings Configured"
					description="This project does not have any cron bindings configured."
				/>
			</div>
		</div>
	);
}
