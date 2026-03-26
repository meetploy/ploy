"use client";

import {
	ArrowLeft,
	ArrowRight,
	BarChart3,
	Bot,
	ChevronRight,
	CornerDownLeft,
	Database,
	GitBranchPlus,
	GitCommit,
	ListChecks,
	Loader2,
	Search,
	Send,
	Sparkles,
	X,
} from "lucide-react";
import Markdown from "markdown-to-jsx";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useDashboardNavigation } from "@/hooks/useDashboardNavigation";
import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";

import {
	Button,
	cn,
	Dialog,
	DialogOverlay,
	DialogPortal,
	GlassContainer,
	Input,
	ScrollArea,
} from "@meetploy/storybook";

import {
	AIToolCallsCollapsible,
	AIToolResultRenderer,
	StreamingToolCall,
} from "./ai-components";

import type { LucideIcon } from "lucide-react";

// Compact markdown options for chat messages
const chatMarkdownOptions = {
	overrides: {
		h1: { props: { className: "text-base font-bold mt-2 mb-1" } },
		h2: { props: { className: "text-sm font-semibold mt-2 mb-1" } },
		h3: { props: { className: "text-sm font-medium mt-1 mb-1" } },
		p: { props: { className: "mb-2 last:mb-0" } },
		ul: { props: { className: "list-disc list-inside space-y-1 mb-2" } },
		ol: { props: { className: "list-decimal list-inside space-y-1 mb-2" } },
		li: { props: { className: "text-sm" } },
		strong: { props: { className: "font-semibold" } },
		code: {
			props: {
				className: "bg-background/50 px-1 py-0.5 rounded text-xs font-mono",
			},
		},
		pre: {
			props: {
				className:
					"bg-background/50 p-2 rounded text-xs font-mono overflow-x-auto my-2",
			},
		},
		a: { props: { className: "text-primary underline hover:no-underline" } },
	},
};

interface ToolCallResult {
	name: string;
	arguments: Record<string, unknown>;
	result?: unknown;
	round?: number;
}

interface Message {
	role: "user" | "assistant";
	content: string;
	toolCalls?: ToolCallResult[];
}

// Quick Actions configuration
const QUICK_ACTIONS: {
	href: string;
	label: string;
	sublabel: string;
	icon: LucideIcon;
}[] = [
	{
		href: "overview",
		label: "Projects",
		sublabel: "View all projects",
		icon: BarChart3,
	},
	{
		href: "deployments",
		label: "Deployments",
		sublabel: "View deployment history",
		icon: GitCommit,
	},
	{
		href: "databases",
		label: "Database",
		sublabel: "Manage connections",
		icon: Database,
	},
	{
		href: "queues",
		label: "Queues",
		sublabel: "View job queues",
		icon: ListChecks,
	},
	{
		href: "workflows",
		label: "Workflows",
		sublabel: "Edit active flows",
		icon: GitBranchPlus,
	},
	{
		href: "analytics",
		label: "Analytics",
		sublabel: "Organization overview",
		icon: BarChart3,
	},
];

// AI query suggestions
const AI_SUGGESTIONS = [
	"Show my recent deployments",
	"Any failed deployments?",
	"Check for errors in logs",
	"Show analytics for today",
];

// Helper function to check if query matches action (partial word match)
function matchesQuery(
	action: { label: string; sublabel: string },
	query: string,
): boolean {
	if (!query.trim()) {
		return true;
	}
	const q = query.toLowerCase();
	const labelWords = action.label.toLowerCase().split(/\s+/);
	const sublabelWords = action.sublabel.toLowerCase().split(/\s+/);
	const allWords = [...labelWords, ...sublabelWords];
	return allWords.some((word) => word.startsWith(q) || word.includes(q));
}

// SearchItem component for Quick Actions
function SearchItem({
	icon: Icon,
	label,
	sublabel,
	onClick,
	active,
}: {
	icon: LucideIcon;
	label: string;
	sublabel?: string;
	onClick?: () => void;
	active?: boolean;
}) {
	return (
		<button
			onClick={onClick}
			className={cn(
				"group w-full flex items-center gap-3 p-3 text-left rounded-xl border transition-colors",
				active
					? "bg-accent border-border"
					: "border-transparent hover:bg-accent",
			)}
		>
			<div
				className={cn(
					"flex items-center justify-center w-8 h-8 rounded-lg",
					active ? "bg-primary/10" : "bg-muted",
				)}
			>
				<Icon
					className={cn(
						"w-4 h-4 transition-colors",
						active
							? "text-primary"
							: "text-muted-foreground group-hover:text-foreground",
					)}
				/>
			</div>
			<div className="flex-1 min-w-0">
				<span className="font-medium text-sm text-foreground">{label}</span>
				{sublabel && (
					<span className="text-xs text-muted-foreground block truncate">
						{sublabel}
					</span>
				)}
			</div>
			<ChevronRight
				className={cn(
					"w-4 h-4 text-muted-foreground transition-opacity",
					active ? "opacity-100" : "opacity-0 group-hover:opacity-100",
				)}
			/>
		</button>
	);
}

// QueryBadge component for AI suggestions
function QueryBadge({
	label,
	onClick,
}: {
	label: string;
	onClick: () => void;
}) {
	return (
		<button
			onClick={onClick}
			className="px-3 py-2 flex items-center gap-2 rounded-lg border border-border hover:bg-accent hover:scale-[1.02] active:scale-[0.98] transition-all"
		>
			<Sparkles className="w-3.5 h-3.5 text-blue-500" />
			<span className="text-xs font-medium text-foreground">{label}</span>
		</button>
	);
}

// KeyboardHints component for footer
function KeyboardHints() {
	return (
		<div className="flex items-center gap-4 px-4 py-3 border-t border-border text-xs text-muted-foreground">
			<span className="flex items-center gap-1.5">
				<kbd className="px-1.5 py-0.5 rounded border border-border bg-muted font-mono text-[10px]">
					<CornerDownLeft className="w-3 h-3" />
				</kbd>
				<span className="font-medium">Select</span>
			</span>
			<span className="flex items-center gap-1.5">
				<kbd className="px-1.5 py-0.5 rounded border border-border bg-muted font-mono text-[10px]">
					<ArrowRight className="w-3 h-3" />
				</kbd>
				<span className="font-medium">Navigate</span>
			</span>
		</div>
	);
}

// PaletteView - the command palette initial view
function PaletteView({
	query,
	setQuery,
	onSubmit,
	onSelectSuggestion,
	onNavigate,
	selectedIndex,
	onKeyDown,
	filteredActions,
}: {
	query: string;
	setQuery: (query: string) => void;
	onSubmit: (e: React.FormEvent) => void;
	onSelectSuggestion: (suggestion: string) => void;
	onNavigate: (href: string) => void;
	selectedIndex: number;
	onKeyDown: (e: React.KeyboardEvent) => void;
	filteredActions: typeof QUICK_ACTIONS;
}) {
	const inputRef = useRef<HTMLInputElement>(null);

	// Focus input when component mounts
	useEffect(() => {
		inputRef.current?.focus();
	}, []);

	return (
		<>
			{/* Search Header */}
			<div className="p-4 border-b border-border">
				<form onSubmit={onSubmit} className="flex items-center gap-3 px-2">
					<Search className="w-5 h-5 text-muted-foreground flex-shrink-0" />
					<input
						ref={inputRef}
						type="text"
						placeholder="Search or ask AI..."
						value={query}
						onChange={(e) => {
							setQuery(e.target.value);
						}}
						onKeyDown={onKeyDown}
						className="flex-1 bg-transparent border-none outline-none text-lg text-foreground placeholder-muted-foreground h-10"
						autoFocus
					/>
					<kbd className="hidden sm:flex h-5 select-none items-center gap-1 rounded border border-border bg-muted px-1.5 font-mono text-[10px] font-medium text-muted-foreground">
						ESC
					</kbd>
				</form>
			</div>

			{/* Scrollable Content */}
			<div className="flex-1 overflow-y-auto p-4 space-y-6">
				{/* Quick Actions - filtered based on query */}
				{filteredActions.length > 0 && (
					<section>
						<h3 className="px-3 mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
							{query.trim() ? "Matching Actions" : "Quick Actions"}
						</h3>
						<div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
							{filteredActions.map((action, index) => (
								<SearchItem
									key={action.href}
									icon={action.icon}
									label={action.label}
									sublabel={action.sublabel}
									onClick={() => {
										onNavigate(action.href);
									}}
									active={index === selectedIndex}
								/>
							))}
						</div>
					</section>
				)}

				{/* AI Suggestions - show when no query or no matching actions */}
				<section>
					<div className="flex items-center justify-between px-3 mb-3">
						<h3 className="text-xs font-semibold uppercase tracking-wider text-blue-600 dark:text-blue-400">
							Ask AI
						</h3>
						<span className="text-[10px] px-1.5 py-0.5 rounded-full bg-blue-50 dark:bg-blue-900/20 text-blue-600 dark:text-blue-400 border border-blue-100 dark:border-blue-800/30">
							Beta
						</span>
					</div>
					{query.trim() && filteredActions.length === 0 ? (
						<p className="px-3 text-sm text-muted-foreground">
							Press{" "}
							<kbd className="px-1.5 py-0.5 rounded border border-border bg-muted font-mono text-[10px]">
								Enter
							</kbd>{" "}
							to ask AI: &ldquo;{query}&rdquo;
						</p>
					) : (
						<div className="flex flex-wrap gap-2 px-1">
							{AI_SUGGESTIONS.map((suggestion) => (
								<QueryBadge
									key={suggestion}
									label={suggestion}
									onClick={() => {
										onSelectSuggestion(suggestion);
									}}
								/>
							))}
						</div>
					)}
				</section>
			</div>

			{/* Footer */}
			<KeyboardHints />
		</>
	);
}

// ChatView - the chat interface view
function ChatView({
	messages,
	isLoading,
	streamingToolCalls,
	query,
	setQuery,
	onSubmit,
	onBack,
	onClear,
	selectedOrganization,
	messagesEndRef,
}: {
	messages: Message[];
	isLoading: boolean;
	streamingToolCalls: ToolCallResult[];
	query: string;
	setQuery: (query: string) => void;
	onSubmit: (e: React.FormEvent) => void;
	onBack: () => void;
	onClear: () => void;
	selectedOrganization: { id: string } | null;
	messagesEndRef: React.RefObject<HTMLDivElement | null>;
}) {
	return (
		<>
			{/* Chat Header */}
			<div className="p-4 border-b border-border flex items-center gap-3">
				<Button
					variant="ghost"
					size="icon"
					onClick={onBack}
					className="h-8 w-8"
				>
					<ArrowLeft className="h-4 w-4" />
				</Button>
				<div className="flex items-center gap-2">
					<Sparkles className="h-5 w-5 text-primary" />
					<span className="font-semibold">AI Assistant</span>
				</div>
			</div>

			{/* Messages area */}
			<ScrollArea className="flex-1 px-6 overflow-hidden">
				{messages.length === 0 && !isLoading ? (
					<div className="flex flex-col items-center justify-center h-full py-8 text-center">
						<Bot className="h-12 w-12 text-muted-foreground mb-4" />
						<p className="text-muted-foreground text-sm max-w-xs">
							I can help you understand your deployments, analyze logs,
							troubleshoot issues, and get insights about your projects.
						</p>
					</div>
				) : (
					<div className="space-y-4 py-4">
						{messages.map((message, index) => (
							<div
								key={`${message.role}-${index}`}
								className={cn(
									"flex gap-3",
									message.role === "user" ? "justify-end" : "justify-start",
								)}
							>
								{message.role === "assistant" && (
									<div className="flex-shrink-0 w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center">
										<Bot className="h-4 w-4 text-primary" />
									</div>
								)}
								<div
									className={cn(
										"rounded-lg px-4 py-2 max-w-[85%] text-sm",
										message.role === "user"
											? "bg-primary text-primary-foreground"
											: "bg-muted",
									)}
								>
									{message.role === "assistant" ? (
										<>
											{/* Show tool calls first (grouped by round) */}
											{message.toolCalls && message.toolCalls.length > 0 && (
												<AIToolCallsCollapsible
													toolCalls={message.toolCalls}
													defaultOpen={false}
												/>
											)}
											{/* Rich tool result renderers for specific tools */}
											{message.toolCalls?.map((tc, i) => (
												<AIToolResultRenderer
													key={`${tc.name}-${i}`}
													toolCall={tc}
												/>
											))}
											{/* Then the response text */}
											<Markdown options={chatMarkdownOptions}>
												{message.content}
											</Markdown>
										</>
									) : (
										<div className="whitespace-pre-wrap">{message.content}</div>
									)}
								</div>
							</div>
						))}
						{/* Show streaming tool calls as they arrive */}
						{isLoading && (
							<div className="flex gap-3">
								<div className="flex-shrink-0 w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center">
									<Bot className="h-4 w-4 text-primary" />
								</div>
								<div className="bg-muted rounded-lg px-4 py-2 max-w-[85%]">
									{streamingToolCalls.length > 0 ? (
										<>
											<StreamingToolCall toolCalls={streamingToolCalls} />
											<div className="flex items-center gap-2 mt-2 text-xs text-muted-foreground">
												<Loader2 className="h-3 w-3 animate-spin" />
												<span>Processing...</span>
											</div>
										</>
									) : (
										<div className="flex items-center gap-2 text-sm text-muted-foreground">
											<Loader2 className="h-4 w-4 animate-spin" />
											<span>Thinking...</span>
										</div>
									)}
								</div>
							</div>
						)}
						<div ref={messagesEndRef} />
					</div>
				)}
			</ScrollArea>

			{/* Input area */}
			<div className="border-t border-border p-4 flex-shrink-0">
				{messages.length > 0 && (
					<div className="flex justify-end mb-2">
						<Button
							variant="ghost"
							size="sm"
							onClick={onClear}
							className="text-xs text-muted-foreground"
						>
							<X className="h-3 w-3 mr-1" />
							Clear conversation
						</Button>
					</div>
				)}
				<form onSubmit={onSubmit} className="flex gap-2 items-end">
					<div className="flex-1">
						<Input
							value={query}
							onChange={(e) => {
								setQuery(e.target.value);
							}}
							placeholder={
								selectedOrganization
									? "Ask about your deployments, logs, analytics..."
									: "Select an organization first"
							}
							disabled={isLoading || !selectedOrganization}
							leftIcon={Sparkles}
							rightContent={
								<Button
									type="submit"
									disabled={!query.trim() || isLoading || !selectedOrganization}
									size="icon"
									variant="ghost"
									className="h-7 w-7"
								>
									{isLoading ? (
										<Loader2 className="h-4 w-4 animate-spin" />
									) : (
										<Send className="h-4 w-4" />
									)}
								</Button>
							}
						/>
					</div>
				</form>
				{!selectedOrganization && (
					<p className="text-xs text-muted-foreground mt-2">
						Please select an organization to use the AI assistant.
					</p>
				)}
			</div>
		</>
	);
}

export function AISearchBar() {
	const config = useAppConfig();
	const router = useRouter();
	const { selectedOrganization } = useDashboardContext();
	const { orgId } = useDashboardNavigation();
	const [isOpen, setIsOpen] = useState(false);
	const [view, setView] = useState<"palette" | "chat">("palette");
	const [query, setQuery] = useState("");
	const [messages, setMessages] = useState<Message[]>([]);
	const [isLoading, setIsLoading] = useState(false);
	const [selectedIndex, setSelectedIndex] = useState(0);
	// Streaming state: tool calls that arrive before the final response
	const [streamingToolCalls, setStreamingToolCalls] = useState<
		ToolCallResult[]
	>([]);
	const messagesEndRef = useRef<HTMLDivElement | null>(null);
	const abortControllerRef = useRef<AbortController | null>(null);

	// Filter quick actions based on query
	const filteredActions = useMemo(() => {
		if (!query.trim()) {
			return QUICK_ACTIONS;
		}
		return QUICK_ACTIONS.filter((action) => matchesQuery(action, query));
	}, [query]);

	// Reset selected index when filtered actions change
	useEffect(() => {
		setSelectedIndex(0);
	}, [filteredActions.length]);

	// Keyboard shortcut to open search
	useEffect(() => {
		const handleKeyDown = (e: KeyboardEvent) => {
			// Cmd/Ctrl + K to open search
			if ((e.metaKey || e.ctrlKey) && e.key === "k") {
				e.preventDefault();
				setIsOpen(true);
			}
			// Escape to close
			if (e.key === "Escape" && isOpen) {
				setIsOpen(false);
			}
		};

		document.addEventListener("keydown", handleKeyDown);
		return () => {
			document.removeEventListener("keydown", handleKeyDown);
		};
	}, [isOpen]);

	// Reset view when dialog closes
	useEffect(() => {
		if (!isOpen) {
			// Keep conversation but reset to palette view
			setView("palette");
			setQuery("");
			setSelectedIndex(0);
		}
	}, [isOpen]);

	// Handle keyboard navigation in palette view
	const handlePaletteKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			if (filteredActions.length === 0) {
				return;
			}

			if (e.key === "ArrowDown") {
				e.preventDefault();
				setSelectedIndex((prev) =>
					prev < filteredActions.length - 1 ? prev + 1 : 0,
				);
			} else if (e.key === "ArrowUp") {
				e.preventDefault();
				setSelectedIndex((prev) =>
					prev > 0 ? prev - 1 : filteredActions.length - 1,
				);
			}
		},
		[filteredActions.length],
	);

	// Scroll to bottom when new messages or streaming tool calls arrive
	useEffect(() => {
		messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
	}, [messages, isLoading, streamingToolCalls]);

	const handleSubmit = useCallback(
		async (e: React.FormEvent) => {
			e.preventDefault();

			// If in palette view with filtered actions and a valid selection, navigate to the action
			if (
				view === "palette" &&
				query.trim() &&
				filteredActions.length > 0 &&
				selectedIndex < filteredActions.length
			) {
				const selectedAction = filteredActions[selectedIndex];
				if (orgId && selectedAction) {
					router.push(`/dashboard/${orgId}/${selectedAction.href}`);
					setIsOpen(false);
					return;
				}
			}

			if (!query.trim() || !selectedOrganization || isLoading) {
				return;
			}

			// Switch to chat view if in palette
			if (view === "palette") {
				setView("chat");
			}

			const userMessage: Message = { role: "user", content: query.trim() };
			setMessages((prev) => [...prev, userMessage]);
			setQuery("");
			setIsLoading(true);
			setStreamingToolCalls([]);

			// Create abort controller for this request
			abortControllerRef.current = new AbortController();

			try {
				const response = await fetch(`${config.apiUrl}/agent/chat/stream`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					credentials: "include",
					body: JSON.stringify({
						message: userMessage.content,
						organizationId: selectedOrganization.id,
						conversationHistory: messages,
					}),
					signal: abortControllerRef.current.signal,
				});

				if (!response.ok) {
					throw new Error(`HTTP error: ${response.status}`);
				}

				const reader = response.body?.getReader();
				if (!reader) {
					throw new Error("No response body");
				}

				const decoder = new TextDecoder();
				let buffer = "";
				const collectedToolCalls: ToolCallResult[] = [];
				let finalResponse = "";

				while (true) {
					const { done, value } = await reader.read();
					if (done) {
						break;
					}

					buffer += decoder.decode(value, { stream: true });

					// Parse SSE events from buffer
					const lines = buffer.split("\n");
					buffer = lines.pop() ?? ""; // Keep incomplete line in buffer

					for (const line of lines) {
						if (line.startsWith("event: ")) {
							const eventType = line.slice(7).trim();
							// Find the next data line
							const dataLineIndex = lines.indexOf(line) + 1;
							if (dataLineIndex < lines.length) {
								const dataLine = lines[dataLineIndex];
								if (dataLine.startsWith("data: ")) {
									const data = dataLine.slice(6);
									try {
										const parsed = JSON.parse(data);

										if (eventType === "tool_call") {
											collectedToolCalls.push(parsed);
											setStreamingToolCalls([...collectedToolCalls]);
										} else if (eventType === "response") {
											finalResponse = parsed.response;
										} else if (eventType === "error") {
											throw new Error(parsed.error);
										}
									} catch {
										// Ignore parse errors for incomplete data
									}
								}
							}
						} else if (line.startsWith("data: ")) {
							// Handle data without explicit event type
							const data = line.slice(6);
							try {
								const parsed = JSON.parse(data);
								if (parsed.response) {
									finalResponse = parsed.response;
								}
							} catch {
								// Ignore parse errors
							}
						}
					}
				}

				// Process any remaining data in buffer
				if (buffer.trim()) {
					const lines = buffer.split("\n");
					for (const line of lines) {
						if (line.startsWith("data: ")) {
							const data = line.slice(6);
							try {
								const parsed = JSON.parse(data);
								if (parsed.response) {
									finalResponse = parsed.response;
								}
							} catch {
								// Ignore
							}
						}
					}
				}

				// Create the final assistant message
				const assistantMessage: Message = {
					role: "assistant",
					content: finalResponse || "I could not generate a response.",
					toolCalls:
						collectedToolCalls.length > 0 ? collectedToolCalls : undefined,
				};
				setMessages((prev) => [...prev, assistantMessage]);
				setStreamingToolCalls([]);
			} catch (error: unknown) {
				if (error instanceof Error && error.name === "AbortError") {
					// Request was aborted, don't show error
					return;
				}
				const errorMessage: Message = {
					role: "assistant",
					content: `Sorry, I encountered an error: ${error instanceof Error ? error.message : "Unknown error"}`,
				};
				setMessages((prev) => [...prev, errorMessage]);
				setStreamingToolCalls([]);
			} finally {
				setIsLoading(false);
				abortControllerRef.current = null;
			}
		},
		[
			query,
			selectedOrganization,
			isLoading,
			messages,
			config.apiUrl,
			view,
			filteredActions,
			selectedIndex,
			orgId,
			router,
		],
	);

	const handleSelectSuggestion = useCallback(
		(suggestion: string) => {
			setQuery(suggestion);
			setView("chat");
			// Auto-submit after a brief delay to show the transition
			setTimeout(() => {
				const form = document.createElement("form");
				const event = new Event("submit", { bubbles: true, cancelable: true });
				form.dispatchEvent(event);
				// Trigger submit via state
				if (selectedOrganization && !isLoading) {
					const userMessage: Message = { role: "user", content: suggestion };
					setMessages((prev) => [...prev, userMessage]);
					setQuery("");
					setIsLoading(true);
					setStreamingToolCalls([]);

					// Create abort controller for this request
					abortControllerRef.current = new AbortController();

					fetch(`${config.apiUrl}/agent/chat/stream`, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
						},
						credentials: "include",
						body: JSON.stringify({
							message: suggestion,
							organizationId: selectedOrganization.id,
							conversationHistory: messages,
						}),
						signal: abortControllerRef.current.signal,
					})
						.then(async (response) => {
							if (!response.ok) {
								throw new Error(`HTTP error: ${response.status}`);
							}

							const reader = response.body?.getReader();
							if (!reader) {
								throw new Error("No response body");
							}

							const decoder = new TextDecoder();
							let buffer = "";
							const collectedToolCalls: ToolCallResult[] = [];
							let finalResponse = "";

							while (true) {
								const { done, value } = await reader.read();
								if (done) {
									break;
								}

								buffer += decoder.decode(value, { stream: true });

								// Parse SSE events from buffer
								const lines = buffer.split("\n");
								buffer = lines.pop() ?? "";

								for (const line of lines) {
									if (line.startsWith("event: ")) {
										const eventType = line.slice(7).trim();
										const dataLineIndex = lines.indexOf(line) + 1;
										if (dataLineIndex < lines.length) {
											const dataLine = lines[dataLineIndex];
											if (dataLine.startsWith("data: ")) {
												const data = dataLine.slice(6);
												try {
													const parsed = JSON.parse(data);

													if (eventType === "tool_call") {
														collectedToolCalls.push(parsed);
														setStreamingToolCalls([...collectedToolCalls]);
													} else if (eventType === "response") {
														finalResponse = parsed.response;
													} else if (eventType === "error") {
														throw new Error(parsed.error);
													}
												} catch {
													// Ignore parse errors
												}
											}
										}
									} else if (line.startsWith("data: ")) {
										const data = line.slice(6);
										try {
											const parsed = JSON.parse(data);
											if (parsed.response) {
												finalResponse = parsed.response;
											}
										} catch {
											// Ignore parse errors
										}
									}
								}
							}

							// Process any remaining data in buffer
							if (buffer.trim()) {
								const lines = buffer.split("\n");
								for (const line of lines) {
									if (line.startsWith("data: ")) {
										const data = line.slice(6);
										try {
											const parsed = JSON.parse(data);
											if (parsed.response) {
												finalResponse = parsed.response;
											}
										} catch {
											// Ignore
										}
									}
								}
							}

							const assistantMessage: Message = {
								role: "assistant",
								content: finalResponse || "I could not generate a response.",
								toolCalls:
									collectedToolCalls.length > 0
										? collectedToolCalls
										: undefined,
							};
							setMessages((prev) => [...prev, assistantMessage]);
							setStreamingToolCalls([]);
						})
						.catch((error) => {
							if (error instanceof Error && error.name === "AbortError") {
								return;
							}
							const errorMessage: Message = {
								role: "assistant",
								content: `Sorry, I encountered an error: ${error instanceof Error ? error.message : "Unknown error"}`,
							};
							setMessages((prev) => [...prev, errorMessage]);
							setStreamingToolCalls([]);
						})
						.finally(() => {
							setIsLoading(false);
							abortControllerRef.current = null;
						});
				}
			}, 100);
		},
		[selectedOrganization, isLoading, messages, config.apiUrl],
	);

	const handleNavigate = useCallback(
		(href: string) => {
			if (orgId) {
				router.push(`/dashboard/${orgId}/${href}`);
				setIsOpen(false);
			}
		},
		[orgId, router],
	);

	const clearConversation = () => {
		// Abort any pending request
		if (abortControllerRef.current) {
			abortControllerRef.current.abort();
		}
		setMessages([]);
		setQuery("");
		setStreamingToolCalls([]);
		setIsLoading(false);
	};

	const handleBack = () => {
		setView("palette");
		setQuery("");
	};

	return (
		<>
			{/* Search trigger */}
			<div
				className="w-full max-w-[280px]"
				onClick={() => {
					setIsOpen(true);
				}}
			>
				<Input
					readOnly
					placeholder="Ask AI anything..."
					leftIcon={Search}
					inputSize="sm"
					className="cursor-pointer"
					rightContent={
						<kbd className="hidden sm:flex h-5 select-none items-center gap-1 rounded border dark:border-white/[0.08] border-gray-200 dark:bg-white/[0.04] bg-gray-50 px-1.5 font-mono text-[10px] font-medium dark:text-gray-400 text-gray-500">
							<span className="text-xs">⌘</span>K
						</kbd>
					}
				/>
			</div>

			{/* AI Command Palette Dialog */}
			<Dialog open={isOpen} onOpenChange={setIsOpen}>
				<DialogPortal>
					<DialogOverlay className="bg-black/60 backdrop-blur-sm" />
					<div className="fixed left-[50%] top-[50%] translate-x-[-50%] translate-y-[-50%] z-50 w-[90vw] max-w-[640px]">
						<GlassContainer
							rounded="2xl"
							shadow="lg"
							className="flex flex-col max-h-[85vh]"
						>
							{view === "palette" ? (
								<PaletteView
									query={query}
									setQuery={setQuery}
									onSubmit={handleSubmit}
									onSelectSuggestion={handleSelectSuggestion}
									onNavigate={handleNavigate}
									selectedIndex={selectedIndex}
									onKeyDown={handlePaletteKeyDown}
									filteredActions={filteredActions}
								/>
							) : (
								<ChatView
									messages={messages}
									isLoading={isLoading}
									streamingToolCalls={streamingToolCalls}
									query={query}
									setQuery={setQuery}
									onSubmit={handleSubmit}
									onBack={handleBack}
									onClear={clearConversation}
									selectedOrganization={selectedOrganization}
									messagesEndRef={messagesEndRef}
								/>
							)}
						</GlassContainer>
					</div>
				</DialogPortal>
			</Dialog>
		</>
	);
}
