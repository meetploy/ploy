"use client";

import {
	ChevronDown,
	ChevronRight,
	Columns3,
	Key,
	RefreshCw,
	Table as TableIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "@/lib/components/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/lib/components/collapsible";
import { ScrollArea } from "@/lib/components/scroll-area";
import { useApi } from "@/lib/fetch-client";
import { cn } from "@/lib/utils";

interface Column {
	name: string;
	type: string;
	notNull: boolean;
	primaryKey: boolean;
}

interface TableSchema {
	name: string;
	columns: Column[];
}

interface ProjectTableSchemaSidebarProps {
	mode: "project";
	projectId: string;
	bindingName: string;
	onInsertText?: (text: string) => void;
}

interface OrgTableSchemaSidebarProps {
	mode: "org";
	orgId: string;
	databaseId: string;
	onInsertText?: (text: string) => void;
}

type TableSchemaSidebarProps =
	| ProjectTableSchemaSidebarProps
	| OrgTableSchemaSidebarProps;

function ColumnItem({
	column,
	onInsertText,
}: {
	column: Column;
	onInsertText?: (text: string) => void;
}) {
	return (
		<button
			onClick={() => onInsertText?.(column.name)}
			className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-muted"
			title={`Click to insert "${column.name}"`}
		>
			{column.primaryKey ? (
				<Key className="h-3 w-3 shrink-0 text-yellow-500" />
			) : (
				<Columns3 className="h-3 w-3 shrink-0 text-muted-foreground" />
			)}
			<span className="truncate font-mono">{column.name}</span>
			<span className="ml-auto truncate text-muted-foreground">
				{column.type}
				{column.notNull && !column.primaryKey && " NOT NULL"}
			</span>
		</button>
	);
}

function TableItem({
	table,
	onInsertText,
}: {
	table: TableSchema;
	onInsertText?: (text: string) => void;
}) {
	const [isOpen, setIsOpen] = useState(false);

	return (
		<Collapsible open={isOpen} onOpenChange={setIsOpen}>
			<CollapsibleTrigger className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted">
				{isOpen ? (
					<ChevronDown className="h-4 w-4 shrink-0" />
				) : (
					<ChevronRight className="h-4 w-4 shrink-0" />
				)}
				<TableIcon className="h-4 w-4 shrink-0 text-blue-500" />
				<span
					className="truncate font-medium cursor-pointer"
					onClick={(e) => {
						e.stopPropagation();
						onInsertText?.(table.name);
					}}
					title={`Click to insert "${table.name}"`}
				>
					{table.name}
				</span>
				<span className="ml-auto text-xs text-muted-foreground">
					{table.columns.length} cols
				</span>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<div className="ml-4 border-l pl-2">
					{table.columns.map((column) => (
						<ColumnItem
							key={column.name}
							column={column}
							onInsertText={onInsertText}
						/>
					))}
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

export function TableSchemaSidebar(props: TableSchemaSidebarProps) {
	const { onInsertText } = props;
	const api = useApi();

	// Project-level query
	const projectSchemaQuery = api.useQuery(
		"get",
		"/projects/{id}/db/{bindingName}/schema",
		{
			params: {
				path: {
					id: props.mode === "project" ? props.projectId : "",
					bindingName: props.mode === "project" ? props.bindingName : "",
				},
			},
		},
		{
			enabled: props.mode === "project",
			staleTime: 30000,
		},
	);

	// Org-level query
	const orgSchemaQuery = api.useQuery(
		"get",
		"/orgs/org/{orgId}/db/{databaseId}/schema",
		{
			params: {
				path: {
					orgId: props.mode === "org" ? props.orgId : "",
					databaseId: props.mode === "org" ? props.databaseId : "",
				},
			},
		},
		{
			enabled: props.mode === "org",
			staleTime: 30000,
		},
	);

	const schemaQuery =
		props.mode === "project" ? projectSchemaQuery : orgSchemaQuery;

	const allTables =
		(schemaQuery.data?.tables as TableSchema[] | undefined) || [];
	// Filter out internal litestream tables
	const tables = allTables.filter(
		(table) => !table.name.startsWith("_litestream_"),
	);
	const isLoading = schemaQuery.isLoading;
	const refetch = schemaQuery.refetch;

	return (
		<div className="flex h-full flex-col border-l bg-card">
			<div className="flex items-center justify-between border-b px-3 py-2">
				<h3 className="text-sm font-semibold">Tables</h3>
				<Button
					variant="ghost"
					size="icon"
					className="h-7 w-7"
					onClick={() => refetch()}
					disabled={isLoading}
				>
					<RefreshCw className={cn("h-4 w-4", isLoading && "animate-spin")} />
				</Button>
			</div>
			<ScrollArea className="flex-1">
				<div className="p-2">
					{isLoading ? (
						<p className="px-2 py-4 text-center text-sm text-muted-foreground">
							Loading schema...
						</p>
					) : tables.length === 0 ? (
						<p className="px-2 py-4 text-center text-sm text-muted-foreground">
							No tables found
						</p>
					) : (
						<div className="space-y-0.5">
							{tables.map((table) => (
								<TableItem
									key={table.name}
									table={table}
									onInsertText={onInsertText}
								/>
							))}
						</div>
					)}
				</div>
			</ScrollArea>
			<div className="border-t px-3 py-2 text-xs text-muted-foreground">
				Click table/column names to insert
			</div>
		</div>
	);
}
