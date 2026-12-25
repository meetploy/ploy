export const SELF_HOST_DOCS_URL = "https://docs.meetploy.com/self-host";

export interface PricingCta {
	label: string;
	href: string;
	external?: boolean;
}

interface Viewer {
	signedIn: boolean;
	/** Organization whose billing settings the Pro button opens. */
	organizationId?: string;
}

/**
 * Where each plan's button leads. Visitors sign up, which starts the Pro trial;
 * signed-in people manage the plan in their organization's billing settings.
 */
export function pricingCta(planName: string, viewer: Viewer): PricingCta {
	if (planName === "Self-Host") {
		return {
			label: "Read the self-host guide",
			href: SELF_HOST_DOCS_URL,
			external: true,
		};
	}
	if (planName === "Enterprise") {
		return { label: "Book a call", href: "/enterprise" };
	}
	if (!viewer.signedIn) {
		return {
			label: planName === "Pro" ? "Start 7-day trial" : "Sign up",
			href: "/signup",
		};
	}
	if (planName === "Pro") {
		return {
			label: "Open billing settings",
			href: viewer.organizationId
				? `/dashboard/${viewer.organizationId}/settings/billing`
				: "/dashboard",
		};
	}
	return { label: "Open dashboard", href: "/dashboard" };
}
