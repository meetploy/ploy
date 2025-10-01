import { useQueryClient } from "@tanstack/react-query";

import { toast } from "@/lib/components/use-toast";
import { useApi } from "@/lib/fetch-client";

export interface Chat {
	id: string;
	title: string;
	model: string;
	status: "active" | "archived" | "deleted";
	createdAt: string;
	updatedAt: string;
	messageCount: number;
}

export interface ChatMessage {
	id: string;
	role: "user" | "assistant" | "system";
	content: string | null;
	images: string | null; // JSON string from API
	sequence: number;
	createdAt: string;
}

export function useChats() {
	const api = useApi();

	return (api.useQuery as any)("get", "/chats");
}

export function useChat(chatId: string) {
	const api = useApi();

	return (api.useQuery as any)(
		"get",
		"/chats/{id}",
		{
			params: {
				path: { id: chatId },
			},
		},
		{
			enabled: !!chatId,
		},
	);
}

export function useCreateChat() {
	const queryClient = useQueryClient();
	const api = useApi();

	return (api.useMutation as any)("post", "/chats", {
		onSuccess: () => {
			const queryKey = (api.queryOptions as any)("get", "/chats").queryKey;
			queryClient.invalidateQueries({ queryKey });
			toast({ title: "Chat created successfully" });
		},
		onError: (error: { message: string }) => {
			toast({ title: error.message, variant: "destructive" });
		},
	});
}

export function useUpdateChat() {
	const queryClient = useQueryClient();
	const api = useApi();

	return (api.useMutation as any)("patch", "/chats/{id}", {
		onSuccess: () => {
			const queryKey = (api.queryOptions as any)("get", "/chats").queryKey;
			queryClient.invalidateQueries({ queryKey });
			toast({ title: "Chat updated successfully" });
		},
		onError: (error: { message: string }) => {
			toast({ title: error.message, variant: "destructive" });
		},
	});
}

export function useDeleteChat() {
	const queryClient = useQueryClient();
	const api = useApi();

	return (api.useMutation as any)("delete", "/chats/{id}", {
		onSuccess: () => {
			const queryKey = (api.queryOptions as any)("get", "/chats").queryKey;
			queryClient.invalidateQueries({ queryKey });
			toast({ title: "Chat deleted successfully" });
		},
		onError: (error: { message: string }) => {
			toast({ title: error.message, variant: "destructive" });
		},
	});
}

export function useAddMessage() {
	const queryClient = useQueryClient();
	const api = useApi();

	return (api.useMutation as any)("post", "/chats/{id}/messages", {
		onSuccess: () => {
			const queryKey = (api.queryOptions as any)("get", "/chats").queryKey;
			queryClient.invalidateQueries({ queryKey });
		},
		onError: (error: { message: string }) => {
			toast({ title: error.message, variant: "destructive" });
		},
	});
}
