"use client";

import { Bot, Loader2, Search, Send, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/lib/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/lib/components/dialog";
import { Input } from "@/lib/components/input";
import { ScrollArea } from "@/lib/components/scroll-area";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useFetchClient } from "@/lib/fetch-client";
import { cn } from "@/lib/utils";

interface Message {
	role: "user" | "assistant";
	content: string;
}

export function AISearchBar() {
	const { selectedOrganization } = useDashboardContext();
	const fetchClient = useFetchClient();
	const [isOpen, setIsOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [messages, setMessages] = useState<Message[]>([]);
	const [isLoading, setIsLoading] = useState(false);
	const messagesEndRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);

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

	// Focus input when dialog opens
	useEffect(() => {
		if (isOpen && inputRef.current) {
			setTimeout(() => inputRef.current?.focus(), 0);
		}
	}, [isOpen]);

	// Scroll to bottom when new messages arrive
	useEffect(() => {
		messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
	}, [messages, isLoading]);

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

			try {
				const response = await fetchClient.POST("/agent/chat", {
					body: {
						message: userMessage.content,
						organizationId: selectedOrganization.id,
						conversationHistory: messages,
					},
				});

				if (!response.data) {
					throw new Error("Failed to get response");
				}

				const assistantMessage: Message = {
					role: "assistant",
					content: response.data.response || "I could not generate a response.",
				};
				setMessages((prev) => [...prev, assistantMessage]);
			} catch (error) {
				const errorMessage: Message = {
					role: "assistant",
					content: `Sorry, I encountered an error: ${error instanceof Error ? error.message : "Unknown error"}`,
				};
				setMessages((prev) => [...prev, errorMessage]);
			} finally {
				setIsLoading(false);
			}
		},
		[query, selectedOrganization, isLoading, messages, fetchClient],
	);

	const clearConversation = () => {
		setMessages([]);
		setQuery("");
	};

	return (
		<>
			{/* Search trigger button */}
			<Button
				variant="outline"
				onClick={() => setIsOpen(true)}
				className="relative h-9 w-full max-w-[280px] justify-start gap-2 text-sm text-muted-foreground sm:pr-12"
			>
				<Search className="h-4 w-4" />
				<span className="hidden lg:inline-flex">Ask AI anything...</span>
				<span className="inline-flex lg:hidden">Search...</span>
				<kbd className="pointer-events-none absolute right-1.5 top-1.5 hidden h-6 select-none items-center gap-1 rounded border bg-muted px-1.5 font-mono text-[10px] font-medium opacity-100 sm:flex">
					<span className="text-xs">⌘</span>K
				</kbd>
			</Button>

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
						{messages.length === 0 ? (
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
												"rounded-lg px-4 py-2 max-w-[80%] text-sm",
												message.role === "user"
													? "bg-primary text-primary-foreground"
													: "bg-muted",
											)}
										>
											<div className="whitespace-pre-wrap">
												{message.content}
											</div>
										</div>
									</div>
								))}
								{isLoading && (
									<div className="flex gap-3">
										<div className="flex-shrink-0 w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center">
											<Bot className="h-4 w-4 text-primary" />
										</div>
										<div className="bg-muted rounded-lg px-4 py-2">
											<Loader2 className="h-4 w-4 animate-spin" />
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
						<form onSubmit={handleSubmit} className="flex gap-2">
							<Input
								ref={inputRef}
								value={query}
								onChange={(e) => setQuery(e.target.value)}
								placeholder={
									selectedOrganization
										? "Ask about your deployments, logs, analytics..."
										: "Select an organization first"
								}
								disabled={isLoading || !selectedOrganization}
								className="flex-1"
							/>
							<Button
								type="submit"
								disabled={!query.trim() || isLoading || !selectedOrganization}
								size="icon"
							>
								{isLoading ? (
									<Loader2 className="h-4 w-4 animate-spin" />
								) : (
									<Send className="h-4 w-4" />
								)}
							</Button>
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
