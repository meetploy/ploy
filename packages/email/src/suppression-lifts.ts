import type { EmailSuppressionReason, tables } from "@meetploy/db";

type LiftRow = typeof tables.emailSuppressionLift.$inferSelect;

export interface LiftActor {
	userId: string;
	/** Authenticated with an API token instead of a browser session. */
	viaToken: boolean;
}

export interface SuppressionLift extends LiftRow {
	projectName: string | null;
	userEmail: string | null;
}

/** An `email_suppression` row as Ploy's admins see it. */
export interface AdminBlock {
	id: string;
	email: string;
	organizationId: string | null;
	organizationName: string | null;
	reason: EmailSuppressionReason;
	detail: string | null;
	createdAt: Date;
	bounces: number;
}

async function notImplemented(): Promise<never> {
	throw new Error("Lifting email blocks is not implemented yet");
}

export const liftOwnBlock: (
	organizationId: string,
	address: string,
	actor: LiftActor,
) => Promise<SuppressionLift> = notImplemented;

export const liftBlockAsAdmin: (
	address: string,
	organizationId: string | null,
	actor: LiftActor,
) => Promise<SuppressionLift> = notImplemented;

export const findBlocksAsAdmin: (
	address: string,
) => Promise<{ blocks: AdminBlock[]; lifts: SuppressionLift[] }> =
	notImplemented;

export const listSuppressionLifts: (
	organizationId: string,
	options?: { limit?: number; offset?: number; projectId?: string },
) => Promise<{ total: number; lifts: SuppressionLift[] }> = notImplemented;
