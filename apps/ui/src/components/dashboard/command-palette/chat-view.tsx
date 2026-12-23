"use client";

import { ArrowLeft, Bot, Loader2, Send, Sparkles, X } from "lucide-react";
import Markdown, { RuleType } from "markdown-to-jsx";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import {
	AIToolCallsCollapsible,
	AIToolResultRenderer,
	StreamingToolCall,
} from "@/components/dashboard/ai-components";

import { Button, cn, Input, ScrollArea } from "@meetploy/storybook";

import type { ChatMessage, ToolCallResult } from "./use-ai-chat";
import type { MarkdownToJSX } from "markdown-to-jsx";
import type { AnchorHTMLAttributes, FormEvent, ReactNode } from "react";

function ChatLink({
	href,
	children,
	onNavigate,
	...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & {
	children?: ReactNode;
	onNavigate: () => void;
}) {
	const className = "text-primary underline hover:no-underline";
	if (href?.startsWith("/")) {
		return (
			<Link href={href} className={className} onClick={onNavigate} {...props}>
				{children}
			</Link>
		);
	}
	return (
		<a
			href={href}
			className={className}
			target="_blank"
			rel="noopener noreferrer"
			{...props}
		>
			{children}
		</a>
	);
}

function ChatCode({
	className,
	children,
}: {
	className?: string;
	children?: ReactNode;
}) {
	return <code className={className}>{children}</code>;
}

function markdownOptions(onNavigate: () => void): MarkdownToJSX.Options {
	return {
		disableParsingRawHTML: true,
		renderRule(next, node, renderChildren, state) {
			if (node.type === RuleType.blockQuote && node.alert) {
				return (
					<blockquote key={state.key}>
						<p className="font-semibold">{node.alert}</p>
						{renderChildren(node.children, state)}
					</blockquote>
				);
			}
			return next();
		},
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
				component: ChatCode,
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
			a: { component: ChatLink, props: { onNavigate } },
		},
	};
}

interface ChatViewProps {
	messages: ChatMessage[];
	isLoading: boolean;
	streamingToolCalls: ToolCallResult[];
	canChat: boolean;
	onSend: (text: string) => void;
	onBack: () => void;
	onClear: () => void;
	onNavigate: () => void;
}

export function ChatView({
	messages,
	isLoading,
	streamingToolCalls,
	canChat,
	onSend,
	onBack,
	onClear,
	onNavigate,
}: ChatViewProps) {
	const [draft, setDraft] = useState("");
	const messagesEndRef = useRef<HTMLDivElement | null>(null);
	const formRef = useRef<HTMLFormElement | null>(null);

	useEffect(() => {
		messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
	}, [messages, isLoading, streamingToolCalls]);

	useEffect(() => {
		if (!isLoading) {
			formRef.current?.querySelector("input")?.focus();
		}
	}, [isLoading]);

	const handleSubmit = (event: FormEvent) => {
		event.preventDefault();
		if (!draft.trim() || isLoading || !canChat) {
			return;
		}
		onSend(draft);
		setDraft("");
	};

	return (
		<>
			<div className="flex items-center gap-3 border-b border-border p-3">
				<Button
					variant="ghost"
					size="icon"
					onClick={onBack}
					className="h-8 w-8"
					aria-label="Back to search"
				>
					<ArrowLeft className="h-4 w-4" />
				</Button>
				<div className="flex items-center gap-2">
					<Sparkles className="h-4 w-4 text-primary" />
					<span className="text-sm font-semibold">Ask AI</span>
				</div>
				{messages.length > 0 && (
					<Button
						variant="ghost"
						size="sm"
						onClick={onClear}
						className="ml-auto text-xs text-muted-foreground"
					>
						<X className="mr-1 h-3 w-3" />
						Clear
					</Button>
				)}
			</div>

			<ScrollArea className="min-h-[240px] flex-1 overflow-hidden px-4">
				{messages.length === 0 && !isLoading ? (
					<div className="flex h-full flex-col items-center justify-center py-10 text-center">
						<Bot className="mb-4 h-10 w-10 text-muted-foreground" />
						<p className="max-w-xs text-sm text-muted-foreground">
							Ask about deployments, logs, analytics, databases, queues, or
							workflows. I can look things up by name and link you there.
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
									<div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-primary/10">
										<Bot className="h-4 w-4 text-primary" />
									</div>
								)}
								<div
									className={cn(
										"max-w-[85%] rounded-lg px-4 py-2 text-sm",
										message.role === "user"
											? "bg-primary text-primary-foreground"
											: "bg-muted",
									)}
								>
									{message.role === "assistant" ? (
										<>
											{message.toolCalls && message.toolCalls.length > 0 && (
												<AIToolCallsCollapsible
													toolCalls={message.toolCalls}
													defaultOpen={false}
												/>
											)}
											{message.toolCalls?.map((toolCall, i) => (
												<AIToolResultRenderer
													key={`${toolCall.name}-${i}`}
													toolCall={toolCall}
												/>
											))}
											<Markdown options={markdownOptions(onNavigate)}>
												{message.content}
											</Markdown>
										</>
									) : (
										<div className="whitespace-pre-wrap">{message.content}</div>
									)}
								</div>
							</div>
						))}
						{isLoading && (
							<div className="flex gap-3">
								<div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-primary/10">
									<Bot className="h-4 w-4 text-primary" />
								</div>
								<div className="max-w-[85%] rounded-lg bg-muted px-4 py-2">
									{streamingToolCalls.length > 0 ? (
										<>
											<StreamingToolCall toolCalls={streamingToolCalls} />
											<div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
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

			<div className="flex-shrink-0 border-t border-border p-3">
				<form ref={formRef} onSubmit={handleSubmit}>
					<Input
						value={draft}
						onChange={(event) => {
							setDraft(event.target.value);
						}}
						placeholder={
							canChat
								? "Ask a follow-up question..."
								: "Select an organization first"
						}
						disabled={isLoading || !canChat}
						leftIcon={Sparkles}
						autoFocus
						rightContent={
							<Button
								type="submit"
								disabled={!draft.trim() || isLoading || !canChat}
								size="icon"
								variant="ghost"
								className="h-7 w-7"
								aria-label="Send"
							>
								{isLoading ? (
									<Loader2 className="h-4 w-4 animate-spin" />
								) : (
									<Send className="h-4 w-4" />
								)}
							</Button>
						}
					/>
				</form>
			</div>
		</>
	);
}
