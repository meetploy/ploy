"use client";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";

interface SqlResultsTableProps {
	results: Record<string, unknown>[];
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
	};
	error?: string;
}

function formatCellValue(value: unknown): string {
	if (value === null) {
		return "NULL";
	}
	if (value === undefined) {
		return "";
	}
	if (typeof value === "object") {
		return JSON.stringify(value);
	}
	return String(value);
}

export function SqlResultsTable({
	results,
	meta,
	error,
}: SqlResultsTableProps) {
	if (error) {
		return (
			<Card className="border-destructive/50">
				<CardHeader>
					<CardTitle className="text-destructive">Query Error</CardTitle>
				</CardHeader>
				<CardContent>
					<p className="font-mono text-sm text-destructive">{error}</p>
				</CardContent>
			</Card>
		);
	}

	const columns = results.length > 0 ? Object.keys(results[0]) : [];

	return (
		<Card>
			<CardHeader>
				<CardTitle>Results</CardTitle>
				<CardDescription className="flex items-center gap-4">
					<span>{results.length} row(s)</span>
					<span>{meta.duration.toFixed(2)}ms</span>
					{meta.rows_written > 0 && (
						<span>{meta.rows_written} row(s) affected</span>
					)}
				</CardDescription>
			</CardHeader>
			<CardContent>
				{results.length > 0 ? (
					<div className="overflow-x-auto rounded-md border">
						<Table>
							<TableHeader>
								<TableRow>
									{columns.map((col) => (
										<TableHead key={col} className="font-mono">
											{col}
										</TableHead>
									))}
								</TableRow>
							</TableHeader>
							<TableBody>
								{results.map((row, idx) => (
									<TableRow key={idx}>
										{columns.map((col) => (
											<TableCell key={col} className="font-mono text-sm">
												{formatCellValue(row[col])}
											</TableCell>
										))}
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				) : (
					<p className="text-center text-muted-foreground">
						Query executed successfully. No rows returned.
					</p>
				)}
			</CardContent>
		</Card>
	);
}
