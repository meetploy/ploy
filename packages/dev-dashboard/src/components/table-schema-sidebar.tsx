import { useQuery } from "@tanstack/react-query";
import {
	ChevronDown,
	ChevronRight,
	Columns3,
	Key,
	RefreshCw,
	Table as TableIcon,
} from "lucide-react";
import { useState } from "react";

import { fetchSchema, type Column, type TableSchema } from "@/lib/api";

import {
	Button,
	cn,
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
	ScrollArea,
} from "@meetploy/storybook";

interface TableSchemaSidebarProps {
	bindingName: string;
	onInsertText?: (text: string) => void;
}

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

export function TableSchemaSidebar({
	bindingName,
	onInsertText,
}: TableSchemaSidebarProps) {
	const { data, isLoading, refetch } = useQuery({
		queryKey: ["schema", bindingName],
		queryFn: () => fetchSchema(bindingName),
		staleTime: 30000,
	});

	const allTables = data?.tables || [];
	// Filter out internal litestream tables
	const tables = allTables.filter(
		(table) => !table.name.startsWith("_litestream_"),
	);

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
