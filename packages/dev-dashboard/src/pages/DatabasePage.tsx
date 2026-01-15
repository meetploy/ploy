import { useMutation, useQuery } from "@tanstack/react-query";
import {
	ChevronLeft,
	ChevronRight,
	Loader2,
	Play,
	RefreshCw,
	Table as TableIcon,
} from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { useParams } from "react-router-dom";

import { SqlCodeMirror } from "@/components/sql-codemirror";
import { SqlResultsTable } from "@/components/sql-results-table";
import { TableSchemaSidebar } from "@/components/table-schema-sidebar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
	executeQuery,
	fetchSchema,
	fetchTableData,
	fetchTables,
	type QueryResult,
	type TableSchema,
} from "@/lib/api";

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

export function DatabasePage() {
	const { binding } = useParams<{ binding: string }>();
	const bindingName = binding || "";

	const [activeTab, setActiveTab] = useState("query");
	const [query, setQuery] = useState("");
	const [result, setResult] = useState<QueryResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [selectedTable, setSelectedTable] = useState<string | null>(null);
	const [offset, setOffset] = useState(0);
	const limit = 50;

	const editorRef = useRef<HTMLDivElement & { insertText?: (text: string) => void }>(null);

	// Fetch schema for autocomplete
	const schemaQuery = useQuery({
		queryKey: ["schema", bindingName],
		queryFn: () => fetchSchema(bindingName),
		staleTime: 30000,
		enabled: !!bindingName,
	});

	const schema = (schemaQuery.data?.tables as TableSchema[] | undefined) || [];

	// Insert text at cursor position via CodeMirror
	const handleInsertText = useCallback((text: string) => {
		if (editorRef.current?.insertText) {
			editorRef.current.insertText(text);
		} else {
			setQuery((prev) => prev + text);
		}
	}, []);

	// Execute query mutation
	const executeMutation = useMutation({
		mutationFn: (sql: string) => executeQuery(bindingName, sql),
		onSuccess: (data) => {
			setResult(data);
			setError(null);
		},
		onError: (err) => {
			setError(err instanceof Error ? err.message : "Failed to execute query");
			setResult(null);
		},
	});

	const handleExecute = () => {
		if (!query.trim()) return;
		executeMutation.mutate(query);
	};

	// Tables list query
	const tablesQuery = useQuery({
		queryKey: ["tables", bindingName],
		queryFn: () => fetchTables(bindingName),
		staleTime: 0,
		gcTime: 0,
		enabled: !!bindingName,
	});

	// Table data query
	const tableDataQuery = useQuery({
		queryKey: ["tableData", bindingName, selectedTable, limit, offset],
		queryFn: () => fetchTableData(bindingName, selectedTable!, limit, offset),
		staleTime: 0,
		gcTime: 0,
		enabled: !!bindingName && !!selectedTable,
	});

	const tables = tablesQuery.data?.tables || [];
	const tableData = tableDataQuery.data?.data || [];
	const columns = tableDataQuery.data?.columns || [];
	const total = tableDataQuery.data?.total || 0;

	const handleTableSelect = (tableName: string) => {
		setSelectedTable(tableName);
		setOffset(0);
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<h2 className="text-3xl font-bold tracking-tight">Database: {bindingName}</h2>

				<Tabs value={activeTab} onValueChange={setActiveTab}>
					<TabsList>
						<TabsTrigger value="query">SQL Editor</TabsTrigger>
						<TabsTrigger value="tables">Tables</TabsTrigger>
					</TabsList>

					<TabsContent value="query" className="mt-4">
						<div className="grid grid-cols-1 gap-0 lg:grid-cols-[1fr_280px]">
							<div className="space-y-4">
								<Card>
									<CardHeader>
										<CardTitle>SQL Query</CardTitle>
										<CardDescription>Execute SQL queries against your database</CardDescription>
									</CardHeader>
									<CardContent className="space-y-4">
										<div ref={editorRef}>
											<SqlCodeMirror
												value={query}
												onChange={setQuery}
												onExecute={handleExecute}
												schema={schema}
												placeholder="SELECT * FROM users LIMIT 10;"
											/>
										</div>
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
									<SqlResultsTable results={result.results} meta={result.meta} error={result.error} />
								)}
							</div>

							{/* Table Schema Sidebar */}
							<div className="hidden h-[500px] lg:block">
								<TableSchemaSidebar bindingName={bindingName} onInsertText={handleInsertText} />
							</div>
						</div>
					</TabsContent>

					<TabsContent value="tables" className="mt-4">
						<div className="grid grid-cols-1 gap-4 md:grid-cols-4">
							{/* Table List */}
							<Card className="md:col-span-1">
								<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
									<CardTitle className="text-base">Tables</CardTitle>
									<Button
										variant="ghost"
										size="icon"
										onClick={() => tablesQuery.refetch()}
										className="h-8 w-8"
									>
										<RefreshCw className="h-4 w-4" />
									</Button>
								</CardHeader>
								<CardContent>
									{tablesQuery.isLoading ? (
										<p className="text-sm text-muted-foreground">Loading...</p>
									) : tables.length === 0 ? (
										<p className="text-sm text-muted-foreground">No tables found</p>
									) : (
										<div className="space-y-1">
											{tables.map((table) => (
												<button
													key={table.name}
													onClick={() => handleTableSelect(table.name)}
													className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-muted ${
														selectedTable === table.name ? "bg-muted font-medium" : ""
													}`}
												>
													<TableIcon className="h-4 w-4 shrink-0" />
													<span className="truncate">{table.name}</span>
												</button>
											))}
										</div>
									)}
								</CardContent>
							</Card>

							{/* Table Data */}
							<Card className="md:col-span-3">
								<CardHeader>
									<CardTitle>{selectedTable ? selectedTable : "Select a Table"}</CardTitle>
									{selectedTable && <CardDescription>{total} total rows</CardDescription>}
								</CardHeader>
								<CardContent>
									{!selectedTable ? (
										<p className="py-8 text-center text-muted-foreground">
											Select a table from the list to view its data
										</p>
									) : tableDataQuery.isLoading ? (
										<div className="flex items-center justify-center py-8">
											<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
										</div>
									) : tableData.length === 0 ? (
										<p className="py-8 text-center text-muted-foreground">No data in this table</p>
									) : (
										<div className="space-y-4">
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
														{tableData.map((row, idx) => (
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

											{/* Pagination */}
											<div className="flex items-center justify-between">
												<span className="text-sm text-muted-foreground">
													Showing {offset + 1} - {Math.min(offset + limit, total)} of {total}
												</span>
												<div className="flex gap-2">
													<Button
														variant="outline"
														size="sm"
														disabled={offset === 0}
														onClick={() => setOffset(Math.max(0, offset - limit))}
													>
														<ChevronLeft className="mr-1 h-4 w-4" />
														Previous
													</Button>
													<Button
														variant="outline"
														size="sm"
														disabled={offset + limit >= total}
														onClick={() => setOffset(offset + limit)}
													>
														Next
														<ChevronRight className="ml-1 h-4 w-4" />
													</Button>
												</div>
											</div>
										</div>
									)}
								</CardContent>
							</Card>
						</div>
					</TabsContent>
				</Tabs>
			</div>
		</div>
	);
}
