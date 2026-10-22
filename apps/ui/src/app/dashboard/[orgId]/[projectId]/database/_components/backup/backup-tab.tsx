"use client";

import { DatabaseBackup } from "lucide-react";

import { Card, CardContent } from "@meetploy/storybook";

export function BackupTab() {
	return (
		<Card>
			<CardContent className="flex flex-col items-center justify-center gap-2 py-12 text-center">
				<DatabaseBackup className="h-8 w-8 text-muted-foreground" />
				<h3 className="text-lg font-semibold">Backups are coming soon</h3>
				<p className="max-w-md text-sm text-muted-foreground">
					Automated backups and point-in-time restores for your databases are
					not available yet.
				</p>
			</CardContent>
		</Card>
	);
}
