"use client";

import { CreditCard, Check } from "lucide-react";

import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { useDashboardContext } from "@/lib/dashboard-context";

const PRO_FEATURES = [
	"Custom domains",
	"Unlimited deployments",
	"Priority support",
	"Advanced analytics",
	"Team collaboration",
];

export default function BillingPage() {
	const { selectedOrganization } = useDashboardContext();

	const isPro = selectedOrganization?.plan === "pro";
	const isFree = selectedOrganization?.plan === "free";

	const handleCheckout = () => {
		// TODO: Implement Stripe checkout
		console.log("Redirect to Stripe checkout");
	};

	const handleManageSubscription = () => {
		// TODO: Implement Stripe customer portal
		console.log("Redirect to Stripe customer portal");
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 p-4 pt-6 md:p-8">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">Billing</h1>
						<p className="text-sm text-muted-foreground mt-1">
							Manage your subscription and billing
						</p>
					</div>
				</div>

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
										{selectedOrganization?.plan || "Free"}
									</p>
								</div>
								{isPro && (
									<Button
										onClick={handleManageSubscription}
										variant="outline"
										className="w-full"
									>
										Manage Subscription
									</Button>
								)}
							</div>
						</CardContent>
					</Card>

					{isFree && (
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
										<p className="text-3xl font-bold">$10</p>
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
									<Button onClick={handleCheckout} className="w-full">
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
