"use client";

import { useQueryClient } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef } from "react";

import { useApi } from "@/lib/fetch-client";

/**
 * Applies the checkout session Stripe redirects back with, so the new plan
 * shows immediately instead of after the webhook arrives.
 */
export function useCheckoutReturn(
	organizationId: string | undefined,
	onConfirmed: () => void,
) {
	const api = useApi();
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const queryClient = useQueryClient();
	const confirm = api.useMutation("post", "/billing/{orgId}/checkout/confirm");
	const started = useRef(false);
	const onConfirmedRef = useRef(onConfirmed);
	onConfirmedRef.current = onConfirmed;

	const sessionId = searchParams.get("session_id");

	useEffect(() => {
		if (!sessionId || !organizationId || started.current) {
			return;
		}
		started.current = true;
		void (async () => {
			try {
				await confirm.mutateAsync({
					params: { path: { orgId: organizationId } },
					body: { sessionId },
				});
				onConfirmedRef.current();
				const params = new URLSearchParams(searchParams);
				params.delete("session_id");
				const query = params.toString();
				router.replace(query ? `${pathname}?${query}` : pathname);
				await Promise.all([
					queryClient.invalidateQueries({
						queryKey: api.queryOptions("get", "/user/me").queryKey,
					}),
					queryClient.invalidateQueries({
						queryKey: api.queryOptions("get", "/billing/{orgId}", {
							params: { path: { orgId: organizationId } },
						}).queryKey,
					}),
					queryClient.invalidateQueries({
						queryKey: api.queryOptions("get", "/orgs").queryKey,
					}),
				]);
			} catch {
				// The global mutation error handler shows the API's message.
			}
		})();
	}, [
		api,
		confirm,
		organizationId,
		pathname,
		queryClient,
		router,
		searchParams,
		sessionId,
	]);

	return {
		confirming: !!sessionId && !confirm.isError,
		canceled: !sessionId && searchParams.get("checkout") === "canceled",
	};
}
