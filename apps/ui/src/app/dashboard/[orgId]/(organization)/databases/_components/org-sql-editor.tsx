"use client";

import { Loader2, Play } from "lucide-react";
import { useState } from "react";

import { SqlResultsTable } from "@/components/dashboard/sql-results-table";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Textarea } from "@/lib/components/textarea";
import { useAppConfig } from "@/lib/config";

interface OrgSqlEditorProps {
	orgId: string;
	databaseId: string;
}

interface QueryResult {
	results: Record<string, unknown>[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
	};
	error?: string;
}

export function OrgSqlEditor({ orgId, databaseId }: OrgSqlEditorProps) {
	const [query, setQuery] = useState("");
	const [result, setResult] = useState<QueryResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [isExecuting, setIsExecuting] = useState(false);

	const config = useAppConfig();

	const handleExecute = async () => {
		if (!query.trim()) {
			return;
		}

		setError(null);
		setResult(null);
		setIsExecuting(true);

		try {
			const response = await fetch(
				`${config.apiUrl}/orgs/org/${orgId}/db/${databaseId}/query`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					credentials: "include",
					body: JSON.stringify({ query }),
				},
			);

			const data = await response.json();

			if (!response.ok) {
				setError(data.message || "Failed to execute query");
			} else {
				setResult(data as QueryResult);
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to execute query");
		} finally {
			setIsExecuting(false);
		}
	};

	const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
			e.preventDefault();
			handleExecute();
		}
	};

	return (
		<div className="space-y-4">
			<Card>
				<CardHeader>
					<CardTitle>SQL Query</CardTitle>
					<CardDescription>
						Execute SQL queries against your database
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					<Textarea
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						onKeyDown={handleKeyDown}
						placeholder="SELECT * FROM users LIMIT 10;"
						className="min-h-[200px] font-mono text-sm"
					/>
					<div className="flex items-center justify-between">
						<span className="text-xs text-muted-foreground">
							Press Cmd/Ctrl + Enter to execute
						</span>
						<Button
							onClick={handleExecute}
							disabled={isExecuting || !query.trim()}
						>
							{isExecuting ? (
								<>
									<Loader2 className="mr-2 h-4 w-4 animate-spin" />
									Executing...
								</>
							) : (
								<>
									<Play className="mr-2 h-4 w-4" />
									Execute
								</>
							)}
						</Button>
					</div>
				</CardContent>
			</Card>

			{error && (
				<Card className="border-destructive/50">
					<CardContent className="pt-6">
						<p className="font-mono text-sm text-destructive">{error}</p>
					</CardContent>
				</Card>
			)}

			{result && (
				<SqlResultsTable
					results={result.results}
					meta={result.meta}
					error={result.error}
				/>
			)}
		</div>
	);
}
