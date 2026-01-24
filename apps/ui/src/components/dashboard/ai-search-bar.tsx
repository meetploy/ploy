"use client";

import { Bot, Loader2, Search, Send, Sparkles, X } from "lucide-react";
import Markdown from "markdown-to-jsx";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/lib/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/lib/components/dialog";
import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";
import { cn } from "@/lib/utils";

import { Input, ScrollArea } from "@meetploy/storybook";

import {
	AIToolCallsCollapsible,
	AIToolResultRenderer,
	StreamingToolCall,
} from "./ai-components";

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

export function AISearchBar() {
	const config = useAppConfig();
	const { selectedOrganization } = useDashboardContext();
	const [isOpen, setIsOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [messages, setMessages] = useState<Message[]>([]);
	const [isLoading, setIsLoading] = useState(false);
	// Streaming state: tool calls that arrive before the final response
	const [streamingToolCalls, setStreamingToolCalls] = useState<
		ToolCallResult[]
	>([]);
	const messagesEndRef = useRef<HTMLDivElement>(null);
	const abortControllerRef = useRef<AbortController | null>(null);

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
		return () => document.removeEventListener("keydown", handleKeyDown);
	}, [isOpen]);

	// Scroll to bottom when new messages or streaming tool calls arrive
	useEffect(() => {
		messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
	}, [messages, isLoading, streamingToolCalls]);

	const handleSubmit = useCallback(
		async (e: React.FormEvent) => {
			e.preventDefault();
			if (!query.trim() || !selectedOrganization || isLoading) {
				return;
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
					buffer = lines.pop() || ""; // Keep incomplete line in buffer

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
			} catch (error) {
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
		[query, selectedOrganization, isLoading, messages, config.apiUrl],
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

	return (
		<>
			{/* Search trigger - styled like storybook Input */}
			<button
				onClick={() => setIsOpen(true)}
				className={cn(
					"relative flex items-center w-full max-w-[280px] h-9 overflow-hidden",
					"border backdrop-blur-xl rounded-lg cursor-pointer",
					"dark:shadow-[0_4px_16px_rgba(0,0,0,0.3)] shadow-[0_1px_4px_rgba(0,0,0,0.04)]",
					"dark:bg-[#1a1a1a] bg-white",
					"dark:border-white/[0.08] border-gray-200",
					"transition-all duration-200",
					"hover:dark:border-white/[0.15] hover:border-gray-300",
				)}
			>
				{/* Gradient overlay */}
				<div className="absolute inset-0 pointer-events-none z-0">
					<div
						className="absolute inset-0 dark:opacity-0 opacity-100"
						style={{
							background:
								"radial-gradient(circle at top left, rgba(0, 0, 0, 0.06) 0%, transparent 50%)",
						}}
					/>
					<div
						className="absolute inset-0 opacity-0 dark:opacity-100"
						style={{
							background:
								"radial-gradient(circle at top left, rgba(255, 255, 255, 0.08) 0%, transparent 50%)",
						}}
					/>
				</div>

				{/* Left icon */}
				<div className="relative z-10 pl-3">
					<Search className="w-4 h-4 dark:text-gray-400 text-gray-600" />
				</div>

				{/* Placeholder text */}
				<span className="relative z-10 flex-1 text-left px-2 text-sm dark:text-gray-500 text-gray-400">
					<span className="hidden lg:inline">Ask AI anything...</span>
					<span className="inline lg:hidden">Search...</span>
				</span>

				{/* Keyboard shortcut */}
				<div className="relative z-10 pr-3 hidden sm:flex">
					<kbd className="flex h-5 select-none items-center gap-1 rounded border dark:border-white/[0.08] border-gray-200 dark:bg-white/[0.04] bg-gray-50 px-1.5 font-mono text-[10px] font-medium dark:text-gray-400 text-gray-500">
						<span className="text-xs">⌘</span>K
					</kbd>
				</div>
			</button>

			{/* AI Chat Dialog */}
			<Dialog open={isOpen} onOpenChange={setIsOpen}>
				<DialogContent className="sm:max-w-[600px] lg:max-w-[800px] xl:max-w-[900px] h-[80vh] max-h-[800px] flex flex-col p-0">
					<DialogHeader className="px-6 pt-6 pb-2 flex-shrink-0">
						<DialogTitle className="flex items-center gap-2">
							<Sparkles className="h-5 w-5 text-primary" />
							AI Assistant
						</DialogTitle>
						<DialogDescription>
							Ask questions about your projects, deployments, logs, and
							analytics.
						</DialogDescription>
					</DialogHeader>

					{/* Messages area */}
					<ScrollArea className="flex-1 px-6 overflow-hidden">
						{messages.length === 0 && !isLoading ? (
							<div className="flex flex-col items-center justify-center h-full py-8 text-center">
								<Bot className="h-12 w-12 text-muted-foreground mb-4" />
								<p className="text-muted-foreground text-sm max-w-xs">
									I can help you understand your deployments, analyze logs,
									troubleshoot issues, and get insights about your projects.
								</p>
								<div className="mt-4 flex flex-wrap gap-2 justify-center">
									{[
										"Show my recent deployments",
										"Any failed deployments?",
										"Check for errors in logs",
										"Show analytics for today",
									].map((suggestion) => (
										<button
											key={suggestion}
											onClick={() => setQuery(suggestion)}
											className="text-xs px-3 py-1.5 rounded-full border hover:bg-accent transition-colors"
										>
											{suggestion}
										</button>
									))}
								</div>
							</div>
						) : (
							<div className="space-y-4 py-4">
								{messages.map((message, index) => (
									<div
										key={index}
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
													{message.toolCalls &&
														message.toolCalls.length > 0 && (
															<AIToolCallsCollapsible
																toolCalls={message.toolCalls}
																defaultOpen={false}
															/>
														)}
													{/* Rich tool result renderers for specific tools */}
													{message.toolCalls?.map((tc, i) => (
														<AIToolResultRenderer key={i} toolCall={tc} />
													))}
													{/* Then the response text */}
													<Markdown options={chatMarkdownOptions}>
														{message.content}
													</Markdown>
												</>
											) : (
												<div className="whitespace-pre-wrap">
													{message.content}
												</div>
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
					<div className="border-t p-4 flex-shrink-0">
						{messages.length > 0 && (
							<div className="flex justify-end mb-2">
								<Button
									variant="ghost"
									size="sm"
									onClick={clearConversation}
									className="text-xs text-muted-foreground"
								>
									<X className="h-3 w-3 mr-1" />
									Clear conversation
								</Button>
							</div>
						)}
						<form onSubmit={handleSubmit} className="flex gap-2 items-end">
							<div className="flex-1">
								<Input
									value={query}
									onChange={(e) => setQuery(e.target.value)}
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
											disabled={
												!query.trim() || isLoading || !selectedOrganization
											}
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
				</DialogContent>
			</Dialog>
		</>
	);
}
