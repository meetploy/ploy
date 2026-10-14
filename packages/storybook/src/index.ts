// UI Primitives
export { Badge, badgeVariants, Tag } from "./components/ui/badge";

export { Time } from "./components/time";
export type { TimeProps } from "./components/time";

export { Duration, formatDurationShort } from "./components/duration";
export type { DurationProps } from "./components/duration";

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

// Dialog
export {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogOverlay,
	DialogPortal,
	DialogTitle,
	DialogTrigger,
} from "./components/ui/dialog";

// Alert Dialog
export {
	AlertDialog,
	AlertDialogPortal,
	AlertDialogOverlay,
	AlertDialogTrigger,
	AlertDialogContent,
	AlertDialogHeader,
	AlertDialogFooter,
	AlertDialogTitle,
	AlertDialogDescription,
	AlertDialogAction,
	AlertDialogCancel,
} from "./components/ui/alert-dialog";

// Select
export {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectScrollDownButton,
	SelectScrollUpButton,
	SelectSeparator,
	SelectTrigger,
	SelectValue,
} from "./components/ui/select";

// Tooltip
export {
	Tooltip,
	TooltipTrigger,
	TooltipContent,
	TooltipProvider,
} from "./components/ui/tooltip";

// Checkbox
export { Checkbox } from "./components/ui/checkbox";

// Radio Group
export { RadioGroup, RadioGroupItem } from "./components/ui/radio-group";

// Switch
export { Switch } from "./components/ui/switch";

// Tabs
export { Tabs, TabsList, TabsTrigger, TabsContent } from "./components/ui/tabs";

// Progress
export { Progress } from "./components/ui/progress";

// Separator
export { Separator } from "./components/ui/separator";

// Label
export { Label } from "./components/ui/label";

// Textarea
export { Textarea } from "./components/ui/textarea";

// Accordion
export {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
} from "./components/ui/accordion";

// Sheet
export {
	Sheet,
	SheetTrigger,
	SheetClose,
	SheetContent,
	SheetHeader,
	SheetFooter,
	SheetTitle,
	SheetDescription,
} from "./components/ui/sheet";

// Collapsible
export {
	Collapsible,
	CollapsibleTrigger,
	CollapsibleContent,
} from "./components/ui/collapsible";

// Navigation Menu
export {
	NavigationMenu,
	NavigationMenuList,
	NavigationMenuItem,
	NavigationMenuContent,
	NavigationMenuTrigger,
	NavigationMenuLink,
	NavigationMenuIndicator,
	NavigationMenuPositioner,
	navigationMenuTriggerStyle,
} from "./components/ui/navigation-menu";

// Popover
export {
	Popover,
	PopoverTrigger,
	PopoverContent,
	PopoverHeader,
	PopoverTitle,
	PopoverDescription,
} from "./components/ui/popover";

// Spinner
export { Spinner } from "./components/ui/spinner";

// Avatar
export { Avatar, AvatarImage, AvatarFallback } from "./components/ui/avatar";

// Dropdown Menu
export {
	DropdownMenu,
	DropdownMenuTrigger,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuCheckboxItem,
	DropdownMenuRadioItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuGroup,
	DropdownMenuPortal,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuRadioGroup,
} from "./components/ui/dropdown-menu";

// Alert
export {
	Alert,
	AlertTitle,
	AlertDescription,
	alertVariants,
} from "./components/ui/alert";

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
	makeTraceIdField,
} from "./components/logs-viewer";
export type {
	LogsViewerProps,
	LogEntry,
	LogLevel,
	UnifiedLogMessage,
	HttpLogData,
	SummaryField,
} from "./components/logs-viewer";

export { prettyPrintEmbeddedJson } from "./components/json-aware-text";

// Utils
export { cn, formatBytes, formatLogTime, formatDuration } from "./lib/utils";
