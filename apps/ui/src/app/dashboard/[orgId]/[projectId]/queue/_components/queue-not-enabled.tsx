"use client";

import { Inbox } from "lucide-react";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

export function QueueNotEnabled() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Queue</h2>
				</div>
				<Card>
					<CardHeader>
						<CardTitle className="flex items-center gap-2">
							<Inbox className="h-5 w-5" />
							Queue Not Enabled
						</CardTitle>
						<CardDescription>
							This project does not have queue support enabled.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<p className="text-sm text-muted-foreground">
							To use the queue feature, enable Queue in your project settings.
							The queue provides message processing and workflow execution for
							your dynamic deployments.
						</p>
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
