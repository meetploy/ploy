"use client";

import { Check, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useEffect } from "react";

import { useUser } from "@/hooks/useUser";
import { Button } from "@/lib/components/button";
import { Label } from "@/lib/components/label";
import { Switch } from "@/lib/components/switch";
import { useToast } from "@/lib/components/use-toast";

import { GlassContainer, Tag } from "@meetploy/storybook";

interface SubscriptionStatus {
	plan: "free" | "pro";
	subscriptionId: string | null;
	planExpiresAt: string | null;
	subscriptionCancelled: boolean;
}

export function PricingPlans() {
	const { user } = useUser();
	const { toast } = useToast();
	const router = useRouter();
	const [billingCycle, setBillingCycle] = useState<"monthly" | "annual">(
		"monthly",
	);
	const [loading, setLoading] = useState<string | null>(null);
	const [subscriptionStatus, setSubscriptionStatus] =
		useState<SubscriptionStatus | null>(null);

	// Fetch subscription status for authenticated users
	useEffect(() => {
		if (user) {
			fetchSubscriptionStatus();
		}
	}, [user]);

	const fetchSubscriptionStatus = async () => {
		try {
			const response = await fetch("/api/subscriptions/status", {
				credentials: "include",
			});
			if (response.ok) {
				const status = await response.json();
				setSubscriptionStatus(status);
			}
		} catch (error) {
			console.error("Failed to fetch subscription status:", error);
		}
	};

	const handleCreateProSubscription = async () => {
		if (!user) {
			router.push("/signup?nextUrl=/pricing?plan=pro");
			return;
		}

		setLoading("pro");

		try {
			const response = await fetch(
				"/api/subscriptions/create-pro-subscription",
				{
					method: "POST",
					credentials: "include",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						billingCycle: billingCycle === "annual" ? "yearly" : "monthly",
					}),
				},
			);

			if (!response.ok) {
				const error = await response.text();
				throw new Error(error);
			}

			const { checkoutUrl } = await response.json();

			// Redirect to Stripe Checkout
			window.location.href = checkoutUrl;
		} catch (error: unknown) {
			toast({
				title: "Subscription failed",
				description:
					error instanceof Error
						? error.message
						: "Failed to create checkout session. Please try again.",
				variant: "destructive",
			});
			setLoading(null);
		}
	};

	const handleCancelSubscription = async () => {
		if (!subscriptionStatus?.subscriptionId) {
			return;
		}

		setLoading("cancel");
		try {
			const response = await fetch(
				"/api/subscriptions/cancel-pro-subscription",
				{
					method: "POST",
					credentials: "include",
				},
			);

			if (!response.ok) {
				const error = await response.text();
				throw new Error(error);
			}

			toast({
				title: "Subscription cancelled",
				description:
					"Your subscription will remain active until the end of the billing period.",
			});
			await fetchSubscriptionStatus();
		} catch (error: unknown) {
			toast({
				title: "Cancellation failed",
				description:
					error instanceof Error
						? error.message
						: "Failed to cancel subscription. Please try again.",
				variant: "destructive",
			});
		} finally {
			setLoading(null);
		}
	};

	const handleResumeSubscription = async () => {
		if (!subscriptionStatus?.subscriptionId) {
			return;
		}

		setLoading("resume");
		try {
			const response = await fetch(
				"/api/subscriptions/resume-pro-subscription",
				{
					method: "POST",
					credentials: "include",
				},
			);

			if (!response.ok) {
				const error = await response.text();
				throw new Error(error);
			}

			toast({
				title: "Subscription resumed",
				description: "Your Pro subscription has been reactivated.",
			});
			await fetchSubscriptionStatus();
		} catch (error: unknown) {
			toast({
				title: "Resume failed",
				description:
					error instanceof Error
						? error.message
						: "Failed to resume subscription. Please try again.",
				variant: "destructive",
			});
		} finally {
			setLoading(null);
		}
	};

	const handlePlanSelection = (planName: string) => {
		switch (planName) {
			case "Self-Host":
				router.push("https://docs.meetploy.com");
				return;
			case "Enterprise":
				router.push("mailto:contact@meetploy.com");
				return;
			case "Pro":
				handleCreateProSubscription();
				return;
		}

		if (!user) {
			router.push("/signup");
		} else {
			router.push("/dashboard");
		}
	};

	const plans = [
		{
			name: "Self-Host",
			description: "Host on your own infrastructure",
			price: {
				monthly: "Free",
				annual: "Free",
			},
			features: [
				"100% free forever",
				"Full control over your data",
				"Host on your infrastructure",
				"No usage limits",
				"Community support",
				"Regular updates",
			],
			cta: "View Docs",
			popular: false,
			disabled: false,
		},
		{
			name: "Free",
			description: "Perfect for trying out the platform",
			price: {
				monthly: "$0",
				annual: "$0",
			},
			features: [
				"Up to 3 repositories",
				"1 concurrent deployment",
				"Basic usage limits",
				"Standard bandwidth",
				"3-day data retention",
				"Community support",
			],
			cta: user ? "Current Plan" : "Get Started",
			popular: false,
			disabled: subscriptionStatus?.plan === "free",
		},
		{
			name: "Pro",
			description: "For professionals and growing teams",
			price: {
				monthly: "$10",
				annual: "$100",
			},
			features: [
				"Unlimited repositories",
				"Higher concurrency limits",
				"Custom domains",
				"Advanced analytics",
				"90-day data retention",
				"Priority support",
			],
			cta:
				subscriptionStatus?.plan === "pro"
					? subscriptionStatus.subscriptionCancelled
						? "Resume"
						: "Cancel"
					: "Upgrade to Pro",
			popular: true,
			disabled: false,
		},
		{
			name: "Enterprise",
			description: "For large organizations with custom needs",
			price: {
				monthly: "Custom",
				annual: "Custom",
			},
			features: [
				"Everything in Pro",
				"Advanced security features",
				"Custom integrations",
				"On-boarding assistance",
				"Unlimited data retention",
				"24/7 premium support",
			],
			cta: "Contact Sales",
			popular: false,
			disabled: false,
		},
	];

	const discount = 20;

	return (
		<section
			className="py-24 px-4 sm:px-6 lg:px-8 max-w-7xl mx-auto border-t border-border"
			id="pricing"
		>
			<div className="text-center mb-12">
				<div className="flex justify-center mb-6">
					<Tag variant="default">Pricing</Tag>
				</div>
				<h2 className="text-4xl md:text-5xl font-bold mb-6 tracking-tight">
					Start for free, Scale with no fees
				</h2>
				<p className="text-lg text-muted-foreground max-w-2xl mx-auto leading-relaxed mb-8">
					Choose the plan that works best for your needs, with no hidden fees or
					surprises. Start with a free 7-day trial on Pro plans.
				</p>

				<div className="flex items-center justify-center gap-4 mb-12">
					<Label
						htmlFor="billing-toggle"
						className={
							billingCycle === "monthly"
								? "font-medium"
								: "text-muted-foreground"
						}
					>
						Monthly
					</Label>
					<Switch
						id="billing-toggle"
						checked={billingCycle === "annual"}
						onCheckedChange={(checked: boolean) =>
							setBillingCycle(checked ? "annual" : "monthly")
						}
					/>
					<div className="flex items-center gap-2">
						<Label
							htmlFor="billing-toggle"
							className={
								billingCycle === "annual"
									? "font-medium"
									: "text-muted-foreground"
							}
						>
							Annual
						</Label>
						<Tag variant="success">Save {discount}%</Tag>
					</div>
				</div>
			</div>

			<div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 items-start">
				{plans.map((plan, index) => {
					const isCurrentPlan =
						subscriptionStatus?.plan === plan.name.toLowerCase();
					const isLoading =
						loading === plan.name.toLowerCase() ||
						(plan.name === "Pro" &&
							(loading === "cancel" || loading === "resume"));

					return (
						<GlassContainer
							key={index}
							rounded="2xl"
							shadow="lg"
							className={`p-6 h-full flex flex-col relative ${
								plan.popular
									? "border-foreground/30 ring-1 ring-foreground/10"
									: "hover:border-gray-300 dark:hover:border-white/[0.15]"
							} ${isCurrentPlan ? "ring-2 ring-primary" : ""}`}
						>
							{plan.popular && (
								<div className="absolute -top-3 right-6 bg-foreground text-background text-xs font-bold px-3 py-1 rounded-full shadow-lg">
									Free 7-day trial
								</div>
							)}
							{isCurrentPlan && (
								<div className="absolute -top-3 left-6">
									<Tag variant="blue">Current Plan</Tag>
								</div>
							)}

							<div className="mb-8">
								<h3 className="text-lg font-semibold mb-2">{plan.name}</h3>
								<p className="text-sm text-muted-foreground mb-6 h-10">
									{plan.description}
								</p>

								<div className="flex items-baseline gap-1">
									<span className="text-4xl font-bold">
										{plan.price[billingCycle]}
									</span>
									{plan.price[billingCycle] !== "Custom" &&
										plan.price[billingCycle] !== "Free" &&
										plan.price[billingCycle] !== "$0" && (
											<span className="text-sm text-muted-foreground">
												/{billingCycle === "monthly" ? "month" : "year"}
											</span>
										)}
								</div>
								{subscriptionStatus?.subscriptionCancelled &&
									plan.name === "Pro" && (
										<Tag variant="warning" className="mt-2">
											Cancelled - Active until{" "}
											{subscriptionStatus.planExpiresAt
												? new Date(
														subscriptionStatus.planExpiresAt,
													).toLocaleDateString()
												: "end of billing period"}
										</Tag>
									)}
							</div>

							<div className="flex-grow mb-8">
								<ul className="space-y-3">
									{plan.features.map((feature, i) => (
										<li
											key={i}
											className="flex items-start gap-3 text-sm text-muted-foreground"
										>
											<Check className="w-4 h-4 text-green-500 mt-0.5 flex-shrink-0" />
											<span>{feature}</span>
										</li>
									))}
								</ul>
							</div>

							<Button
								className={`w-full ${plan.popular ? "bg-foreground text-background hover:bg-foreground/90" : ""}`}
								variant={plan.popular ? "default" : "outline"}
								disabled={plan.disabled || isLoading}
								onClick={() => {
									if (
										plan.name === "Pro" &&
										subscriptionStatus?.plan === "pro"
									) {
										if (subscriptionStatus.subscriptionCancelled) {
											handleResumeSubscription();
										} else {
											handleCancelSubscription();
										}
									} else {
										handlePlanSelection(plan.name);
									}
								}}
							>
								{isLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
								{plan.cta}
							</Button>
						</GlassContainer>
					);
				})}
			</div>

			<div className="mt-16 text-center">
				<p className="text-sm text-muted-foreground">
					All plans include access to our API, docs, and community support.
					<br />
					Need a custom solution?{" "}
					<a
						href="mailto:contact@meetploy.com"
						className="text-foreground hover:underline"
					>
						Contact our sales team
					</a>
					.
				</p>
			</div>
		</section>
	);
}
