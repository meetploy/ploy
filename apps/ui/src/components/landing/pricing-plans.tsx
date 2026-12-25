"use client";

import { Check } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef } from "react";

import { useUser } from "@/hooks/useUser";
import { useAnalytics } from "@/lib/analytics";
import { useApi } from "@/lib/fetch-client";
import { PRICING_PLANS, TRIAL_TERMS } from "@/lib/pricing";
import { pricingCta } from "@/lib/pricing-cta";

import { Button, GlassContainer, Tag } from "@meetploy/storybook";

export function PricingPlans() {
	const { user } = useUser();
	const api = useApi();
	const { data: organizationsData } = api.useQuery(
		"get",
		"/orgs",
		{},
		{ enabled: !!user, staleTime: 5 * 60 * 1000 },
	);
	const { capture } = useAnalytics();
	const sectionRef = useRef<HTMLElement | null>(null);
	const hasTrackedView = useRef(false);
	const viewer = {
		signedIn: !!user,
		organizationId: organizationsData?.organizations[0]?.id,
	};

	// Fire `pricing_viewed` once, when the section actually enters the viewport.
	useEffect(() => {
		const section = sectionRef.current;
		if (!section) {
			return;
		}

		const observer = new IntersectionObserver(
			(entries) => {
				const isVisible = entries.some((entry) => entry.isIntersecting);
				if (!isVisible || hasTrackedView.current) {
					return;
				}
				hasTrackedView.current = true;
				capture("pricing_viewed", {
					source: window.location.pathname,
					billing_cycle: "monthly",
				});
				observer.disconnect();
			},
			{ threshold: 0.3 },
		);

		observer.observe(section);
		return () => {
			observer.disconnect();
		};
	}, [capture]);

	return (
		<section
			ref={sectionRef}
			className="py-24 px-4 sm:px-6 lg:px-8 max-w-7xl mx-auto border-t border-border"
			id="pricing"
		>
			<div className="text-center mb-16">
				<div className="flex justify-center mb-6">
					<Tag variant="default">Pricing</Tag>
				</div>
				<h2 className="text-4xl md:text-5xl font-bold mb-6 tracking-tight">
					Run one agent or ten thousand
				</h2>
				<p className="text-lg text-muted-foreground max-w-2xl mx-auto leading-relaxed">
					Try our cloud free for 7 days, or self-host the whole platform at no
					cost. {TRIAL_TERMS}
				</p>
			</div>

			<div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 items-start">
				{PRICING_PLANS.map((plan) => {
					const cta = pricingCta(plan.name, viewer);
					const handleClick = () => {
						capture("plan_selected", {
							plan_name: plan.name,
							billing_cycle: "monthly",
							cta_text: cta.label,
							is_authenticated: viewer.signedIn,
						});
						if (plan.name === "Self-Host") {
							capture("outbound_link_clicked", {
								destination: "docs",
								link_url: cta.href,
								link_text: cta.label,
								location: "pricing",
							});
						}
						if (plan.name === "Enterprise") {
							capture("cta_clicked", {
								cta_id: "book_a_call",
								cta_text: cta.label,
								location: "pricing",
								destination: cta.href,
							});
						}
					};

					return (
						<GlassContainer
							key={plan.name}
							rounded="2xl"
							shadow="lg"
							className={`p-6 h-full flex flex-col relative transition-shadow ${
								plan.popular
									? "ring-2 ring-foreground"
									: "hover:ring-foreground/25"
							}`}
						>
							{plan.popular && (
								<div className="absolute -top-3 right-6 bg-foreground text-background text-[0.625rem] font-semibold uppercase tracking-widest px-3 py-1">
									Free 7-day trial
								</div>
							)}

							<div className="mb-8">
								<h3 className="text-lg font-semibold mb-2">{plan.name}</h3>
								<p className="text-sm text-muted-foreground mb-6 min-h-10">
									{plan.description}
								</p>

								<div className="flex items-baseline gap-1">
									<span className="text-4xl font-bold">{plan.price}</span>
									{plan.perMonth && (
										<span className="text-sm text-muted-foreground">
											/month
										</span>
									)}
								</div>
							</div>

							<div className="flex-grow mb-8">
								<ul className="space-y-3">
									{plan.features.map((feature) => (
										<li
											key={feature}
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
								render={<Link href={cta.href} onClick={handleClick} />}
							>
								{cta.label}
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
