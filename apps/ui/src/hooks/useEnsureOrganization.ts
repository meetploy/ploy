"use client";

import { toast } from "@/components/ui/use-toast";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

/**
 * The organization new projects go into: the selected one, else the user's
 * first, else a freshly created default organization.
 */
export function useEnsureOrganization() {
	const api = useApi();
	const { selectedOrganization } = useDashboardContext();
	const { data: organizationsData } = api.useQuery("get", "/orgs", {});
	const fallbackOrganization = organizationsData?.organizations?.[0] ?? null;
	const currentOrganization = selectedOrganization ?? fallbackOrganization;
	const createOrgMutation = api.useMutation("post", "/orgs");

	const ensureOrganization = async (): Promise<{ id: string } | null> => {
		if (currentOrganization) {
			return currentOrganization;
		}
		try {
			const result = await createOrgMutation.mutateAsync({
				body: { name: "Default Organization" },
			});
			toast({
				title: "Organization created",
				description: "A default organization has been created for you.",
			});
			return result.organization;
		} catch (error) {
			toast({
				title: "Failed to create organization",
				description:
					error instanceof Error ? error.message : "Unknown error occurred",
				variant: "destructive",
			});
			return null;
		}
	};

	return {
		currentOrganization,
		ensureOrganization,
		isCreatingOrganization: createOrgMutation.isPending,
	};
}
