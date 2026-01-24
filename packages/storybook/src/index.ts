// UI Primitives
export { Badge, badgeVariants, Tag } from "./components/ui/badge";

export { Time } from "./components/time";
export type { TimeProps } from "./components/time";

export { Button, buttonVariants, TabButton } from "./components/ui/button";

export { Input } from "./components/ui/input";
export type { InputProps } from "./components/ui/input";

export {
	GlassContainer,
	Card,
	CardHeader,
	CardFooter,
	CardTitle,
	CardAction,
	CardDescription,
	CardContent,
} from "./components/ui/card";

export { IconContainer } from "./components/ui/icon-container";

export { ModelCard } from "./components/ui/model-card";
export type { ModelCardProps, Capability } from "./components/ui/model-card";

export { ScrollArea, ScrollBar } from "./components/ui/scroll-area";

export {
	Table,
	TableHeader,
	TableBody,
	TableFooter,
	TableHead,
	TableRow,
	TableCell,
} from "./components/ui/table";

export { Skeleton } from "./components/ui/skeleton";

export { Dropdown } from "./components/ui/dropdown";
export type {
	DropdownProps,
	DropdownItem,
	DropdownSeparator,
	DropdownLabel,
	DropdownActionItem,
	DropdownOption,
} from "./components/ui/dropdown";

// SQL Results (SqlCodeMirror is in separate entry point to avoid bundling CodeMirror in all consumers)
export { SqlResultsTable } from "./components/sql-results-table";
export type {
	SqlResultsTableProps,
	SqlResultsMeta,
	ColumnDefinition,
	ColumnType,
} from "./components/sql-results-table";

// Logs Viewer
export {
	LogsViewer,
	// Pre-built summary fields
	httpStatusField,
	httpMethodField,
	buildCommandField,
	requestUrlField,
} from "./components/logs-viewer";
export type {
	LogsViewerProps,
	LogEntry,
	LogLevel,
	UnifiedLogMessage,
	HttpLogData,
	SummaryField,
} from "./components/logs-viewer";

// Utils
export { cn, formatLogTime } from "./lib/utils";
