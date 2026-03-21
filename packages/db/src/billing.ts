import { Decimal } from "decimal.js";
import { eq } from "drizzle-orm";

import { db } from "./db.js";
import { organization } from "./schema.js";

export async function deductOrganizationCredits(
	organizationId: string,
	amount: number | string,
): Promise<void> {
	const normalizedAmount = new Decimal(amount || 0);

	if (normalizedAmount.lte(0)) {
		return;
	}

	const currentOrganization = await db.query.organization.findFirst({
		where: {
			id: { eq: organizationId },
		},
	});

	if (!currentOrganization) {
		throw new Error(`Organization ${organizationId} not found`);
	}

	const currentCredits = new Decimal(currentOrganization.credits || "0");
	const nextCredits = currentCredits.minus(normalizedAmount);

	await db
		.update(organization)
		.set({
			credits: nextCredits.toString(),
		})
		.where(eq(organization.id, organizationId));
}
