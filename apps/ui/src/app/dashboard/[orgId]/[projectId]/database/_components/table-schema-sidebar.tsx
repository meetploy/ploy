"use client";

import { ChevronDown, ChevronRight, RefreshCw, Table2 } from "lucide-react";
import { useState } from "react";

import { useApi } from "@/lib/fetch-client";

import {
	cn,
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
	GlassContainer,
	ScrollArea,
} from "@meetploy/storybook";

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

interface BaseProps {
	onInsertText?: (text: string) => void;
	onSelectTable?: (tableName: string) => void;
	selectedTable?: string | null;
	/** When true, clicking a table both selects and expands it, collapsing others */
	singleExpandMode?: boolean;
}

interface ProjectTableSchemaSidebarProps extends BaseProps {
	mode: "project";
	projectId: string;
	bindingName: string;
}

interface OrgTableSchemaSidebarProps extends BaseProps {
	mode: "org";
	orgId: string;
	databaseId: string;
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
		<div
			onClick={() => onInsertText?.(column.name)}
			className="text-xs dark:text-gray-500 text-gray-500 py-1 px-2 rounded dark:hover:bg-white/[0.04] hover:bg-black/[0.04] cursor-pointer flex justify-between"
			title={`Click to insert "${column.name}"`}
		>
			<span>{column.name}</span>
			<span className="dark:text-gray-600 text-gray-400">{column.type}</span>
		</div>
	);
}

function TableItem({
	table,
	onInsertText,
	onSelectTable,
	isSelected = false,
	isExpanded,
	onToggleExpand,
	singleExpandMode = false,
}: {
	table: TableSchema;
	onInsertText?: (text: string) => void;
	onSelectTable?: (tableName: string) => void;
	isSelected?: boolean;
	isExpanded?: boolean;
	onToggleExpand?: (tableName: string) => void;
	singleExpandMode?: boolean;
}) {
	const [localIsOpen, setLocalIsOpen] = useState(false);

	// Use controlled state if provided, otherwise use local state
	const isOpen = isExpanded !== undefined ? isExpanded : localIsOpen;
	const setIsOpen = (open: boolean) => {
		if (onToggleExpand) {
			if (open) {
				onToggleExpand(table.name);
			} else if (!singleExpandMode) {
				// Allow closing in non-single-expand mode
				onToggleExpand("");
			}
		} else {
			setLocalIsOpen(open);
		}
	};

	// If we have onSelectTable, use selection mode; otherwise use insert mode
	const isSelectionMode = !!onSelectTable;

	// Chevron toggles the column list only, independent of row selection.
	const handleChevronClick = (e: React.MouseEvent) => {
		e.preventDefault();
		e.stopPropagation();
		if (onToggleExpand) {
			onToggleExpand(isOpen ? "" : table.name);
		} else {
			setLocalIsOpen(!isOpen);
		}
	};

	const chevronIcon = isOpen ? (
		<ChevronDown size={14} />
	) : (
		<ChevronRight size={14} />
	);

	const columnList = (
		<CollapsibleContent>
			<div className="pl-9 pr-2 pb-2 space-y-1">
				{table.columns.map((column) => (
					<ColumnItem
						key={column.name}
						column={column}
						onInsertText={onInsertText}
					/>
				))}
			</div>
		</CollapsibleContent>
	);

	const colsBadge = (
		<span className="text-xs dark:text-gray-600 text-gray-400 flex-shrink-0">
			{table.columns.length} cols
		</span>
	);

	// Selection mode (table browser): clicking the row opens the table view;
	// only the chevron toggles the column list.
	if (isSelectionMode) {
		return (
			<Collapsible open={isOpen} onOpenChange={setIsOpen}>
				<div
					onClick={() => onSelectTable?.(table.name)}
					className={cn(
						"w-full flex items-center justify-between px-3 py-2 rounded-lg transition-colors cursor-pointer",
						isSelected
							? "dark:bg-white/[0.08] bg-black/[0.06]"
							: "dark:hover:bg-white/[0.04] hover:bg-black/[0.04]",
					)}
					title={`Select "${table.name}"`}
				>
					<div className="flex items-center gap-2 overflow-hidden min-w-0">
						<button
							type="button"
							onClick={handleChevronClick}
							className="flex-shrink-0 flex items-center justify-center rounded p-0.5 dark:text-gray-500 text-gray-400 dark:hover:bg-white/[0.08] hover:bg-black/[0.06]"
							title={isOpen ? "Collapse columns" : "Expand columns"}
						>
							{chevronIcon}
						</button>
						<Table2 size={14} className="text-blue-500 flex-shrink-0" />
						<span
							className={cn(
								"text-sm truncate font-medium min-w-0",
								isSelected
									? "dark:text-white text-gray-900"
									: "dark:text-gray-300 text-gray-700",
							)}
						>
							{table.name}
						</span>
					</div>
					{colsBadge}
				</div>
				{columnList}
			</Collapsible>
		);
	}

	// Insert mode (SQL editor): the whole row toggles the column list and the
	// table name inserts text into the editor.
	const handleTableNameClick = (e: React.MouseEvent) => {
		e.stopPropagation();
		onInsertText?.(table.name);
	};

	return (
		<Collapsible open={isOpen} onOpenChange={setIsOpen}>
			<CollapsibleTrigger
				className={cn(
					"w-full flex items-center justify-between px-3 py-2 rounded-lg transition-colors group",
					isSelected
						? "dark:bg-white/[0.08] bg-black/[0.06]"
						: "dark:hover:bg-white/[0.04] hover:bg-black/[0.04]",
				)}
			>
				<div className="flex items-center gap-2 overflow-hidden min-w-0">
					<span className="dark:text-gray-500 text-gray-400 flex-shrink-0">
						{chevronIcon}
					</span>
					<Table2 size={14} className="text-blue-500 flex-shrink-0" />
					<span
						className="text-sm truncate font-medium min-w-0 dark:text-gray-300 text-gray-700"
						onClick={handleTableNameClick}
						title={`Click to insert "${table.name}"`}
					>
						{table.name}
					</span>
				</div>
				{colsBadge}
			</CollapsibleTrigger>
			{columnList}
		</Collapsible>
	);
}

export function TableSchemaSidebar(props: TableSchemaSidebarProps) {
	const { onInsertText, onSelectTable, selectedTable, singleExpandMode } =
		props;
	const api = useApi();
	const isSelectionMode = !!onSelectTable;

	// Track which table is expanded (for single expand mode)
	const [expandedTable, setExpandedTable] = useState<string | null>(
		selectedTable ?? null,
	);

	// Keep expanded table in sync with selected table in single expand mode
	const handleToggleExpand = (tableName: string) => {
		setExpandedTable(tableName || null);
	};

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
		(schemaQuery.data?.tables as TableSchema[] | undefined) ?? [];
	// Filter out internal litestream tables
	const tables = allTables.filter(
		(table) => !table.name.startsWith("_litestream_"),
	);
	const isLoading = schemaQuery.isLoading;
	const refetch = schemaQuery.refetch;

	return (
		<GlassContainer className="h-full flex flex-col" rounded="2xl" shadow="lg">
			<div className="flex items-center justify-between p-4 border-b dark:border-white/[0.08] border-gray-200">
				<h2 className="text-sm font-semibold dark:text-white text-gray-900">
					Tables
				</h2>
				<button
					onClick={() => refetch()}
					disabled={isLoading}
					className="w-7 h-7 flex items-center justify-center rounded-lg dark:hover:bg-white/[0.08] hover:bg-black/[0.06] transition-colors disabled:opacity-50"
					title="Refresh tables"
				>
					<RefreshCw
						className={cn(
							"w-4 h-4 dark:text-gray-400 text-gray-500",
							isLoading && "animate-spin",
						)}
					/>
				</button>
			</div>

			<ScrollArea className="flex-1 overflow-y-auto p-2 space-y-0.5">
				{isLoading ? (
					<p className="px-2 py-4 text-center text-sm dark:text-gray-500 text-gray-500">
						Loading schema...
					</p>
				) : tables.length === 0 ? (
					<p className="px-2 py-4 text-center text-sm dark:text-gray-500 text-gray-500">
						No tables found
					</p>
				) : (
					<div className="space-y-0.5">
						{tables.map((table) => (
							<TableItem
								key={table.name}
								table={table}
								onInsertText={onInsertText}
								onSelectTable={onSelectTable}
								isSelected={selectedTable === table.name}
								isExpanded={
									singleExpandMode ? expandedTable === table.name : undefined
								}
								onToggleExpand={
									singleExpandMode ? handleToggleExpand : undefined
								}
								singleExpandMode={singleExpandMode}
							/>
						))}
					</div>
				)}
			</ScrollArea>

			<div className="p-3 border-t dark:border-white/[0.08] border-gray-200 dark:bg-white/[0.02] bg-black/[0.02]">
				<p className="text-xs dark:text-gray-600 text-gray-500 text-center">
					{isSelectionMode
						? "Click a table to view its data"
						: "Click table/column names to insert"}
				</p>
			</div>
		</GlassContainer>
	);
}
