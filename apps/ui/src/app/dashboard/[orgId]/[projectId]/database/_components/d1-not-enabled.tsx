"use client";

import { Database } from "lucide-react";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

export function D1NotEnabled() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Database</h2>
				</div>
				<Card>
					<CardHeader>
						<CardTitle className="flex items-center gap-2">
							<Database className="h-5 w-5" />
							D1 Database Not Enabled
						</CardTitle>
						<CardDescription>
							This project does not have D1 database support enabled.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<p className="text-sm text-muted-foreground">
							To use the database feature, enable D1 in your project settings.
							D1 provides a SQLite-compatible database for your dynamic
							deployments.
						</p>
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
