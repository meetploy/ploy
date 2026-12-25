import {
	markdownFaq,
	markdownResponse,
	markdownTable,
} from "@/lib/markdown-mirror";
import {
	AI_USAGE_TERMS,
	PLAN_LIMIT_COLUMNS,
	PLAN_LIMITS,
	PRICING_PLANS,
	pricingFaq,
	TRIAL_TERMS,
} from "@/lib/pricing";
import { canonical, SITE_ENTITY, SITE_NAME } from "@/lib/seo";

export const dynamic = "force-static";

/**
 * Machine-readable pricing for AI agents evaluating Ploy on a buyer's behalf.
 * Generated from the same data the pricing page renders, so the two cannot drift.
 */
export function GET() {
	const plans = PRICING_PLANS.map((plan) => {
		const price = plan.perMonth ? `${plan.price}/month` : plan.price;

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
- ${TRIAL_TERMS}
- ${AI_USAGE_TERMS}
- Pro is billed monthly, per organization, not per member.
- Enterprise pricing is quoted per organization: contact sales@meetploy.com.
- Full pricing page: ${canonical("/pricing")}

${markdownFaq(pricingFaq)}
`;

	return markdownResponse(body, canonical("/pricing"));
}
