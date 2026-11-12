import { ANNUAL_DISCOUNT_PERCENT, PRICING_PLANS } from "@/lib/pricing";
import { canonical, SITE_NAME } from "@/lib/seo";

export const dynamic = "force-static";

/**
 * Machine-readable pricing for AI agents evaluating Ploy on a buyer's behalf.
 * Generated from the same data the pricing page renders, so the two cannot drift.
 */
export function GET() {
	const plans = PRICING_PLANS.map((plan) => {
		const price =
			plan.price.monthly === plan.price.annual
				? plan.price.monthly
				: `${plan.price.monthly}/month, ${plan.price.annual}/year (${String(ANNUAL_DISCOUNT_PERCENT)}% off annually)`;

		return [
			`## ${plan.name}`,
			"",
			`- Price: ${price}`,
			`- Best for: ${plan.description}`,
			`- Includes: ${plan.features.join("; ")}`,
		].join("\n");
	}).join("\n\n");

	const body = `# Pricing — ${SITE_NAME}

${SITE_NAME} is a deployment platform for AI agents. Self-hosting is free and
open source under AGPLv3; the managed cloud is billed per organization.

All prices are in USD. Last generated from the live pricing configuration.

${plans}

## Notes

- Self-hosting has no licence fee and no usage limits; you supply the infrastructure.
- Pro billed annually costs $100/year, a ${String(ANNUAL_DISCOUNT_PERCENT)}% saving over monthly.
- Enterprise pricing is quoted per organization: contact sales@meetploy.com.
- Full pricing page: ${canonical("/#pricing")}
`;

	return new Response(body, {
		headers: {
			"content-type": "text/markdown; charset=utf-8",
			"cache-control": "public, max-age=3600",
			// Duplicates the homepage pricing section: readable by agents, kept
			// out of search indexes.
			"x-robots-tag": "noindex",
		},
	});
}
