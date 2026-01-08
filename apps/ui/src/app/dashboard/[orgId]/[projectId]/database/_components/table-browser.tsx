"use client";

import {
	ChevronLeft,
	ChevronRight,
	RefreshCw,
	Table as TableIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "@/lib/components/button";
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
import { useApi } from "@/lib/fetch-client";

interface TableBrowserProps {
	projectId: string;
	bindingName: string;
	selectedTable: string | null;
	onSelectTable: (table: string | null) => void;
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

export function TableBrowser({
	projectId,
	bindingName,
	selectedTable,
	onSelectTable,
}: TableBrowserProps) {
	const [offset, setOffset] = useState(0);
	const limit = 50;

	const api = useApi();

	const {
		data: tablesData,
		isLoading: tablesLoading,
		refetch: refetchTables,
	} = api.useQuery(
		"get",
		"/projects/{id}/db/{bindingName}/tables",
		{
			params: { path: { id: projectId, bindingName } },
		},
		{
			staleTime: 0,
			gcTime: 0,
		},
	);

	const { data: tableData, isLoading: dataLoading } = api.useQuery(
		"get",
		"/projects/{id}/db/{bindingName}/tables/{tableName}",
		{
			params: {
				path: { id: projectId, bindingName, tableName: selectedTable || "" },
				query: { limit: String(limit), offset: String(offset) },
			},
		},
		{
			enabled: !!selectedTable,
			staleTime: 0,
			gcTime: 0,
		},
	);

	const handleTableSelect = (tableName: string) => {
		onSelectTable(tableName);
		setOffset(0);
	};

	const tables = tablesData?.tables || [];
	const data = tableData?.data || [];
	const columns = tableData?.columns || [];
	const total = tableData?.total || 0;

	return (
		<div className="grid grid-cols-1 gap-4 md:grid-cols-4">
			{/* Table List */}
			<Card className="md:col-span-1">
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-base">Tables</CardTitle>
					<Button
						variant="ghost"
						size="icon"
						onClick={() => refetchTables()}
						className="h-8 w-8"
					>
						<RefreshCw className="h-4 w-4" />
					</Button>
				</CardHeader>
				<CardContent>
					{tablesLoading ? (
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
					<CardTitle>
						{selectedTable ? selectedTable : "Select a Table"}
					</CardTitle>
					{selectedTable && (
						<CardDescription>{total} total rows</CardDescription>
					)}
				</CardHeader>
				<CardContent>
					{!selectedTable ? (
						<p className="py-8 text-center text-muted-foreground">
							Select a table from the list to view its data
						</p>
					) : dataLoading ? (
						<p className="py-8 text-center text-muted-foreground">Loading...</p>
					) : data.length === 0 ? (
						<p className="py-8 text-center text-muted-foreground">
							No data in this table
						</p>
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
										{data.map((row, idx) => (
											<TableRow key={idx}>
												{columns.map((col) => (
													<TableCell key={col} className="font-mono text-sm">
														{formatCellValue(row[col as keyof typeof row])}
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
									Showing {offset + 1} - {Math.min(offset + limit, total)} of{" "}
									{total}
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
	);
}
