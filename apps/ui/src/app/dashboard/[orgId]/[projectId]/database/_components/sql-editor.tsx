"use client";

import { Play } from "lucide-react";
import { useState } from "react";

import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Textarea } from "@/lib/components/textarea";
import { useApi } from "@/lib/fetch-client";

import { SqlResultsTable } from "./sql-results-table";

interface SqlEditorProps {
	projectId: string;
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

export function SqlEditor({ projectId }: SqlEditorProps) {
	const [query, setQuery] = useState("");
	const [result, setResult] = useState<QueryResult | null>(null);
	const [error, setError] = useState<string | null>(null);

	const api = useApi();

	const executeMutation = api.useMutation("post", "/projects/{id}/d1/query");

	const handleExecute = async () => {
		if (!query.trim()) {
			return;
		}

		setError(null);
		setResult(null);

		try {
			const response = await executeMutation.mutateAsync({
				params: { path: { id: projectId } },
				body: { query },
			});

			setResult(response as QueryResult);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to execute query");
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
						Execute SQL queries against your D1 database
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
							disabled={executeMutation.isPending || !query.trim()}
						>
							<Play className="mr-2 h-4 w-4" />
							{executeMutation.isPending ? "Executing..." : "Execute"}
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
