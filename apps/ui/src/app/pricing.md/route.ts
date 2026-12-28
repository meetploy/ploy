import {
	markdownFaq,
	markdownResponse,
	markdownTable,
} from "@/lib/markdown-mirror";
import {
	ANNUAL_DISCOUNT_PERCENT,
	PLAN_LIMIT_COLUMNS,
	PLAN_LIMITS,
	PRICING_PLANS,
	pricingFaq,
} from "@/lib/pricing";
import { canonical, SITE_ENTITY, SITE_NAME } from "@/lib/seo";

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

${SITE_ENTITY} Self-hosting is free and open source under AGPLv3; the managed
cloud is billed per organization.

All prices are in USD. Last generated from the live pricing configuration.

${plans}

## Limits by plan

${markdownTable(PLAN_LIMIT_COLUMNS, PLAN_LIMITS)}

CPU time counts only the time your code is running; waiting on I/O is free.
Self-hosted installs have none of these limits.

## Notes

- Self-hosting has no licence fee and no usage limits; you supply the infrastructure.
- Pro billed annually costs $100/year, a ${String(ANNUAL_DISCOUNT_PERCENT)}% saving over monthly.
- Enterprise pricing is quoted per organization: contact sales@meetploy.com.
- Full pricing page: ${canonical("/pricing")}

${markdownFaq(pricingFaq)}
`;

	return markdownResponse(body, canonical("/pricing"));
}
