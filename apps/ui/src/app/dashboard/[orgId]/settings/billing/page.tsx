"use client";

import { CreditCard, Check, Loader2 } from "lucide-react";

import { toast } from "@/components/ui/use-toast";
import { useCheckoutReturn } from "@/hooks/useCheckoutReturn";
import { useAnalytics } from "@/lib/analytics";
import { formatTrialEnd, PRO_FEATURES, PRO_MONTHLY_PRICE } from "@/lib/billing";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { canManageOrganization } from "@meetploy/shared";
import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

function subscriptionNote(
	status: string | null | undefined,
	trialEndsAt: string | null | undefined,
): string | null {
	switch (status) {
		case "trialing":
			return trialEndsAt
				? `Free trial until ${formatTrialEnd(trialEndsAt)}. Your card is charged ${PRO_MONTHLY_PRICE} per month after that unless you cancel.`
				: "Free trial";
		case "past_due":
			return "Your last payment failed. Update your card to keep Pro.";
		case "unpaid":
		case "canceled":
		case "incomplete_expired":
			return "Your subscription has ended.";
		default:
			return null;
	}
}

export default function BillingPage() {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();
	const { capture } = useAnalytics();

	const orgId = selectedOrganization?.id ?? "";
	const { data: billingData } = api.useQuery(
		"get",
		"/billing/{orgId}",
		{ params: { path: { orgId } } },
		{ enabled: !!orgId },
	);
	const billing = billingData?.billing;
	const plan = billing?.plan ?? selectedOrganization?.plan;
	const isPro = plan === "pro";
	const isFree = plan === "free";
	const note = subscriptionNote(
		billing?.subscriptionStatus,
		billing?.trialEndsAt,
	);

	useCheckoutReturn(selectedOrganization?.id, () => {
		toast({ title: "Your organization is now on Pro" });
	});
	const canManageBilling = canManageOrganization(
		selectedOrganization?.userRole,
	);

	const checkoutMutation = api.useMutation("post", "/billing/{orgId}/checkout");
	const portalMutation = api.useMutation("post", "/billing/{orgId}/portal");

	const handleCheckout = async () => {
		if (!selectedOrganization?.id) {
			return;
		}

		const baseUrl = window.location.origin;
		const currentPath = window.location.pathname;
		const successUrl = `${baseUrl}${currentPath}?success=true`;
		const cancelUrl = `${baseUrl}${currentPath}?canceled=true`;

		capture("checkout_started", {
			plan: "pro",
			billing_cycle: "monthly",
			location: "billing_settings",
		});

		try {
			const data = await checkoutMutation.mutateAsync({
				params: {
					path: {
						orgId: selectedOrganization.id,
					},
				},
				body: {
					successUrl,
					cancelUrl,
				},
			});

			if (data?.url) {
				window.location.href = data.url;
			}
		} catch (error) {
			capture("checkout_failed", {
				plan: "pro",
				error_type:
					error instanceof Error ? error.message : "unknown_checkout_error",
			});
			console.error("Failed to create checkout session:", error);
		}
	};

	const handleManageSubscription = async () => {
		if (!selectedOrganization?.id) {
			return;
		}

		const baseUrl = window.location.origin;
		const currentPath = window.location.pathname;
		const returnUrl = `${baseUrl}${currentPath}`;

		capture("billing_portal_opened", {
			plan: selectedOrganization.plan ?? "free",
		});

		try {
			const data = await portalMutation.mutateAsync({
				params: {
					path: {
						orgId: selectedOrganization.id,
					},
				},
				body: {
					returnUrl,
				},
			});

			if (data?.url) {
				window.location.href = data.url;
			}
		} catch (error) {
			console.error("Failed to create portal session:", error);
		}
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">Billing</h1>
						<p className="text-sm text-muted-foreground mt-1">
							Manage your subscription and billing
						</p>
					</div>
				</div>
				{!canManageBilling && (
					<p className="text-muted-foreground text-sm">
						Only organization owners and admins can change billing.
					</p>
				)}

				<div className="grid gap-6 md:grid-cols-2">
					<Card>
						<CardHeader>
							<div className="flex items-center justify-between">
								<div>
									<CardTitle>Current Plan</CardTitle>
									<CardDescription className="mt-1">
										Your current subscription status
									</CardDescription>
								</div>
								<div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
									<CreditCard className="h-6 w-6 text-primary" />
								</div>
							</div>
						</CardHeader>
						<CardContent>
							<div className="space-y-4">
								<div>
									<p className="text-sm text-muted-foreground">Plan</p>
									<p className="text-2xl font-bold capitalize mt-1">
										{plan ?? "Free"}
									</p>
									{note && (
										<p className="text-sm text-muted-foreground mt-2">{note}</p>
									)}
								</div>
								{isPro && canManageBilling && (
									<Button
										onClick={() => void handleManageSubscription()}
										variant="outline"
										className="w-full"
										disabled={portalMutation.isPending}
									>
										{portalMutation.isPending && (
											<Loader2 className="mr-2 h-4 w-4 animate-spin" />
										)}
										Manage Subscription
									</Button>
								)}
							</div>
						</CardContent>
					</Card>

					{isFree && canManageBilling && (
						<Card className="border-primary/50">
							<CardHeader>
								<CardTitle>Upgrade to Pro</CardTitle>
								<CardDescription className="mt-1">
									Unlock advanced features for your organization
								</CardDescription>
							</CardHeader>
							<CardContent>
								<div className="space-y-4">
									<div>
										<p className="text-3xl font-bold">{PRO_MONTHLY_PRICE}</p>
										<p className="text-sm text-muted-foreground">per month</p>
									</div>
									<ul className="space-y-2">
										{PRO_FEATURES.map((feature) => (
											<li key={feature} className="flex items-center gap-2">
												<Check className="h-4 w-4 text-primary" />
												<span className="text-sm">{feature}</span>
											</li>
										))}
									</ul>
									<Button
										onClick={() => void handleCheckout()}
										className="w-full"
										disabled={checkoutMutation.isPending}
									>
										{checkoutMutation.isPending && (
											<Loader2 className="mr-2 h-4 w-4 animate-spin" />
										)}
										Upgrade to Pro
									</Button>
								</div>
							</CardContent>
						</Card>
					)}
				</div>
			</div>
		</div>
	);
}
