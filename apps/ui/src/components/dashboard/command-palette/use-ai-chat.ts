"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface ToolCallResult {
	name: string;
	arguments: Record<string, unknown>;
	result?: unknown;
	round?: number;
}

export interface ChatMessage {
	role: "user" | "assistant";
	content: string;
	toolCalls?: ToolCallResult[];
}

interface UseAiChatOptions {
	apiUrl: string;
	organizationId: string | null;
	projectId?: string | null;
	currentPath?: string | null;
}

interface SseEvent {
	event: string;
	data: string;
}

/**
 * Splits a buffered SSE stream into complete events. Returns the parsed events
 * and whatever trailing partial event must be kept for the next chunk.
 */
function parseSseChunk(buffer: string): { events: SseEvent[]; rest: string } {
	const events: SseEvent[] = [];
	const blocks = buffer.split(/\n\n/);
	const rest = blocks.pop() ?? "";
	for (const block of blocks) {
		let event = "message";
		const data: string[] = [];
		for (const line of block.split("\n")) {
			if (line.startsWith("event:")) {
				event = line.slice(6).trim();
			} else if (line.startsWith("data:")) {
				data.push(line.slice(5).trimStart());
			}
		}
		if (data.length > 0) {
			events.push({ event, data: data.join("\n") });
		}
	}
	return { events, rest };
}

/** The reason the API gives, such as when to ask again. */
export async function responseErrorMessage(
	response: Response,
): Promise<string> {
	const body = (await response.json().catch(() => null)) as {
		message?: unknown;
	} | null;
	return typeof body?.message === "string"
		? body.message
		: `HTTP error: ${response.status}`;
}

export function useAiChat({
	apiUrl,
	organizationId,
	projectId,
	currentPath,
}: UseAiChatOptions) {
	const [messages, setMessages] = useState<ChatMessage[]>([]);
	const [isLoading, setIsLoading] = useState(false);
	const [streamingToolCalls, setStreamingToolCalls] = useState<
		ToolCallResult[]
	>([]);
	const abortRef = useRef<AbortController | null>(null);
	const messagesRef = useRef<ChatMessage[]>([]);
	messagesRef.current = messages;

	useEffect(() => {
		return () => {
			abortRef.current?.abort();
		};
	}, []);

	const sendMessage = useCallback(
		async (text: string) => {
			const content = text.trim();
			if (!content || !organizationId || abortRef.current) {
				return;
			}

			const history = messagesRef.current.map(({ role, content }) => ({
				role,
				content,
			}));
			setMessages((prev) => [...prev, { role: "user", content }]);
			setIsLoading(true);
			setStreamingToolCalls([]);

			const controller = new AbortController();
			abortRef.current = controller;

			const collectedToolCalls: ToolCallResult[] = [];
			let finalResponse = "";

			try {
				const response = await fetch(`${apiUrl}/agent/chat/stream`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					credentials: "include",
					body: JSON.stringify({
						message: content,
						organizationId,
						projectId: projectId ?? undefined,
						currentPath: currentPath ?? undefined,
						conversationHistory: history,
					}),
					signal: controller.signal,
				});

				if (!response.ok) {
					throw new Error(await responseErrorMessage(response));
				}
				const reader = response.body?.getReader();
				if (!reader) {
					throw new Error("No response body");
				}

				const decoder = new TextDecoder();
				let buffer = "";
				const handleEvent = ({ event, data }: SseEvent) => {
					let parsed: unknown;
					try {
						parsed = JSON.parse(data);
					} catch {
						return;
					}
					if (typeof parsed !== "object" || parsed === null) {
						return;
					}
					const payload = parsed as Record<string, unknown>;
					if (event === "tool_call") {
						collectedToolCalls.push(payload as unknown as ToolCallResult);
						setStreamingToolCalls([...collectedToolCalls]);
					} else if (event === "error") {
						throw new Error(
							typeof payload.error === "string"
								? payload.error
								: "Failed to process request",
						);
					} else if (typeof payload.response === "string") {
						finalResponse = payload.response;
					}
				};

				while (true) {
					const { done, value } = await reader.read();
					if (done) {
						break;
					}
					buffer += decoder.decode(value, { stream: true });
					const { events, rest } = parseSseChunk(buffer);
					buffer = rest;
					events.forEach(handleEvent);
				}
				buffer += decoder.decode();
				if (buffer.trim()) {
					parseSseChunk(`${buffer}\n\n`).events.forEach(handleEvent);
				}

				setMessages((prev) => [
					...prev,
					{
						role: "assistant",
						content: finalResponse || "I could not generate a response.",
						toolCalls:
							collectedToolCalls.length > 0 ? collectedToolCalls : undefined,
					},
				]);
			} catch (error: unknown) {
				if (error instanceof Error && error.name === "AbortError") {
					return;
				}
				setMessages((prev) => [
					...prev,
					{
						role: "assistant",
						content: `Sorry, I encountered an error: ${error instanceof Error ? error.message : "Unknown error"}`,
					},
				]);
			} finally {
				setStreamingToolCalls([]);
				setIsLoading(false);
				abortRef.current = null;
			}
		},
		[apiUrl, organizationId, projectId, currentPath],
	);

	const clear = useCallback(() => {
		abortRef.current?.abort();
		abortRef.current = null;
		setMessages([]);
		setStreamingToolCalls([]);
		setIsLoading(false);
	}, []);

	return { messages, isLoading, streamingToolCalls, sendMessage, clear };
}
