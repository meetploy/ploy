// UI Primitives
export { Badge, badgeVariants, Tag } from "./components/ui/badge";

export { Button, buttonVariants } from "./components/ui/button";

export {
	Card,
	cardVariants,
	CardHeader,
	CardFooter,
	CardTitle,
	CardAction,
	CardDescription,
	CardContent,
} from "./components/ui/card";

export { ScrollArea, ScrollBar } from "./components/ui/scroll-area";

// Glass Components (from Magic Patterns)
export {
	GlassContainer,
	GlassCard,
	GlassCardHeader,
	GlassCardTitle,
	GlassCardDescription,
	GlassCardContent,
	GlassCardFooter,
	GlassTag,
	GlassButton,
	GlassIconContainer,
	GlassModelCard,
} from "./components/glass";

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

// SQL Results (SqlCodeMirror is in separate entry point to avoid bundling CodeMirror in all consumers)
export { SqlResultsTable } from "./components/sql-results-table";
export type {
	SqlResultsTableProps,
	SqlResultsMeta,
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
