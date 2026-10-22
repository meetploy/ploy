import {
	db,
	eq,
	InvitationStatus,
	tables,
	type OrganizationRole,
} from "@meetploy/db";

interface AcceptableInvitation {
	id: string;
	organizationId: string;
	role: OrganizationRole;
}

/**
 * Adds the user to the invitation's organization, marks the invitation as
 * accepted and completes the user's onboarding in a single transaction.
 */
export async function acceptOrganizationInvitation(
	invitation: AcceptableInvitation,
	userId: string,
	options?: { verifyEmail?: boolean },
): Promise<void> {
	await db.transaction(async (tx) => {
		if (options?.verifyEmail) {
			await tx
				.update(tables.user)
				.set({ emailVerified: true })
				.where(eq(tables.user.id, userId));
		}

		await tx.insert(tables.userOrganization).values({
			userId,
			organizationId: invitation.organizationId,
			role: invitation.role,
		});

		await tx
			.update(tables.organizationInvitation)
			.set({
				status: InvitationStatus.ACCEPTED,
				acceptedAt: new Date(),
				acceptedByUserId: userId,
			})
			.where(eq(tables.organizationInvitation.id, invitation.id));

		await tx
			.update(tables.user)
			.set({ onboardingCompleted: true })
			.where(eq(tables.user.id, userId));
	});
}
