"use client";

import { BarChart3, Shield } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

import { InsightsSummary } from "./insights-summary";
import { QueryDetailView } from "./query-detail-view";
import { TopQueriesTable } from "./top-queries-table";

interface InsightsTabProps {
	orgId: string;
	databaseId: string;
	organizationPlan: string;
}

export function InsightsTab({
	orgId,
	databaseId,
	organizationPlan,
}: InsightsTabProps) {
	const isPro = organizationPlan === "pro";
	const [selectedQueryHash, setSelectedQueryHash] = useState<string | null>(
		null,
	);

	if (!isPro) {
		return (
			<Card>
				<CardHeader>
					<div className="flex items-center gap-2">
						<Shield className="h-5 w-5" />
						<CardTitle>Query Insights</CardTitle>
					</div>
					<CardDescription>Query insights require a Pro plan</CardDescription>
				</CardHeader>
				<CardContent>
					<p className="text-sm text-muted-foreground mb-4">
						Upgrade to Pro to enable SQL query analytics. Track your most
						expensive queries by execution time, rows read/written, and call
						frequency.
					</p>
					<Button variant="outline" asChild>
						<Link href={`/dashboard/${orgId}/settings/billing`}>
							Upgrade to Pro
						</Link>
					</Button>
				</CardContent>
			</Card>
		);
	}

	// Show query detail view when a query is selected
	if (selectedQueryHash) {
		return (
			<QueryDetailView
				orgId={orgId}
				databaseId={databaseId}
				queryHash={selectedQueryHash}
				onBack={() => setSelectedQueryHash(null)}
			/>
		);
	}

	return (
		<div className="space-y-6">
			<div className="flex items-center gap-2">
				<BarChart3 className="h-5 w-5" />
				<h3 className="text-lg font-semibold">Query Insights</h3>
			</div>

			<InsightsSummary orgId={orgId} databaseId={databaseId} />

			<TopQueriesTable
				orgId={orgId}
				databaseId={databaseId}
				onSelectQuery={setSelectedQueryHash}
			/>
		</div>
	);
}
