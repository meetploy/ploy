"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@meetploy/storybook";

type Plan = "free" | "pro" | "enterprise";

const PLAN_LABELS: Record<Plan, string> = {
	free: "Free",
	pro: "Pro",
	enterprise: "Enterprise",
};

export function OrganizationPlanClient({
	organizationId,
	plan,
}: {
	organizationId: string;
	plan: string;
}) {
	const api = useApi();
	const router = useRouter();
	const [selected, setSelected] = useState(plan);

	const updatePlan = api.useMutation(
		"patch",
		"/admin/organizations/{organizationId}/plan",
		{
			onSuccess: (result) => {
				toast.success(`Plan set to ${result.organization.plan}`);
				router.refresh();
			},
			onError: () => {
				toast.error("Could not update the plan");
			},
		},
	);

	const changed = selected !== plan;

	return (
		<Card>
			<CardHeader>
				<CardTitle>Plan</CardTitle>
				<CardDescription>
					Overrides the billed plan for this organization. Setting Pro or
					Enterprise unlocks every paid feature immediately, without a Stripe
					subscription.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<div className="flex flex-wrap items-center gap-3">
					<Select
						value={selected}
						onValueChange={setSelected}
						disabled={updatePlan.isPending}
					>
						<SelectTrigger className="w-[200px]" aria-label="Plan">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{Object.entries(PLAN_LABELS).map(([value, label]) => (
								<SelectItem key={value} value={value}>
									{label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>

					<Button
						disabled={!changed || updatePlan.isPending}
						onClick={() => {
							updatePlan.mutate({
								params: { path: { organizationId } },
								body: { plan: selected as Plan },
							});
						}}
					>
						{updatePlan.isPending ? (
							<Loader2 className="h-4 w-4 animate-spin" />
						) : null}
						Save plan
					</Button>

					{changed ? (
						<p className="text-muted-foreground text-sm">
							Currently on {PLAN_LABELS[plan as Plan] ?? plan}.
						</p>
					) : null}
				</div>
			</CardContent>
		</Card>
	);
}
