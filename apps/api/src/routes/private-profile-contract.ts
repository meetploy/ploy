import { z } from "@hono/zod-openapi";

export const privateResourceId = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const bounded = z
	.string()
	.min(1)
	.max(2048)
	.refine((value) =>
		Array.from(value).every(
			(c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127,
		),
	);
export const privateProfileFileSchema = z
	.object({
		name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
		contentBase64: z
			.string()
			.max(87384)
			.refine((value) => {
				const bytes = Buffer.from(value, "base64");
				return (
					bytes.length > 0 &&
					bytes.length <= 65536 &&
					bytes.toString("base64") === value
				);
			}),
	})
	.strict();
export const privateProfileProvisionSchema = z
	.object({
		organizationId: privateResourceId,
		ownerId: privateResourceId,
		ownerIssuer: bounded,
		ownerSubject: bounded,
		tenantId: privateResourceId,
		connectionId: privateResourceId,
		family: privateResourceId,
		provider: privateResourceId,
		providerIssuer: bounded,
		providerAccountHash: hash,
		version: positive,
		expiresAt: positive,
		files: z.array(privateProfileFileSchema).min(1).max(16),
	})
	.strict()
	.superRefine((value, ctx) => {
		const names = value.files.map((file) => file.name);
		const bytes = value.files.reduce(
			(n, file) => n + Buffer.from(file.contentBase64, "base64").length,
			0,
		);
		if (new Set(names).size !== names.length || bytes > 65536) {
			ctx.addIssue({ code: "custom", message: "PROFILE_INVALID" });
		}
	});
export const privateProfileLeaseSchema = z
	.object({
		organizationId: privateResourceId,
		leaseId: privateResourceId,
		taskId: privateResourceId,
		attemptId: privateResourceId,
		epoch: positive,
		leaseEpoch: positive,
		sandboxId: privateResourceId,
		expiresAt: positive,
	})
	.strict();
export const privateProfileLaunchSchema = z
	.object({
		organizationId: privateResourceId,
		confirmation: privateResourceId,
		sandboxConfirmation: privateResourceId,
	})
	.strict();
export const privateProfileRevokeSchema = z
	.object({
		organizationId: privateResourceId,
		ownerId: privateResourceId,
		version: positive,
		confirmation: privateResourceId,
	})
	.strict();
export const privateProfileMetaSchema = z.object({
	profileId: privateResourceId,
	organizationId: privateResourceId,
	projectId: privateResourceId,
	ownerId: privateResourceId,
	ownerIssuer: bounded,
	ownerSubject: bounded,
	tenantId: privateResourceId,
	connectionId: privateResourceId,
	family: privateResourceId,
	provider: privateResourceId,
	providerIssuer: bounded,
	providerAccountHash: hash,
	version: positive,
	generation: positive,
	expiresAt: positive,
	createdAt: positive,
	revokedAt: positive.nullable(),
	files: z.array(z.object({ name: z.string(), readonly: z.literal(true) })),
});
export const privateProfileProtectionSchema = z.object({
	sourceKind: z.literal("root-owned-file"),
	agentUid: z.literal(10001),
	agentGid: z.literal(10001),
	clearedGroups: z.literal(true),
	noNewPrivs: z.literal(true),
	effectiveCapabilitiesEmpty: z.literal(true),
	writableStateSeparated: z.literal(true),
	agentReadAllowed: z.literal(true),
	agentWriteDenied: z.literal(true),
	agentUnlinkDenied: z.literal(true),
	agentRenameDenied: z.literal(true),
	agentChmodDenied: z.literal(true),
	fileUid: z.literal(0),
	fileGid: z.literal(10001),
	fileMode: z.literal("0440"),
	fileLinks: z.literal(1),
	fileSymlink: z.literal(false),
	parentUid: z.literal(0),
	parentGid: z.literal(10001),
	parentMode: z.literal("0550"),
	ancestorsRootProtected: z.literal(true),
});
const stopFields = {
	leaseId: privateResourceId,
	sandboxId: privateResourceId,
	scopeHash: hash,
	stopped: z.literal(true),
	descendantsStopped: z.literal(true),
	profileRemoved: z.literal(true),
	fenceInstalled: z.literal(true),
};
export const privateProfileStopSchema = z.discriminatedUnion("protectionKind", [
	z.object({
		...stopFields,
		protectionKind: z.literal("root-owned-file"),
		mountDetached: z.never().optional(),
	}),
	z.object({
		...stopFields,
		protectionKind: z.literal("not-installed"),
		mountDetached: z.never().optional(),
	}),
	z.object({
		...stopFields,
		protectionKind: z.literal("readonly-mount"),
		mountDetached: z.literal(true),
	}),
]);
export const privateProfileLeaseMetaSchema = z.object({
	leaseId: privateResourceId,
	profileId: privateResourceId,
	projectId: privateResourceId,
	organizationId: privateResourceId,
	ownerId: privateResourceId,
	connectionId: privateResourceId,
	family: privateResourceId,
	provider: privateResourceId,
	version: positive,
	generation: positive,
	taskId: privateResourceId,
	attemptId: privateResourceId,
	epoch: positive,
	leaseEpoch: positive,
	sandboxId: privateResourceId,
	scopeHash: hash,
	hardNotAfter: positive,
	status: z.enum([
		"reserved",
		"provisioning",
		"ready",
		"stopping",
		"stopped",
		"revoked",
		"expired",
		"failed",
	]),
	protectionKind: z.literal("root-owned-file").optional(),
	protection: privateProfileProtectionSchema.optional(),
	sourceHash: hash.optional(),
	stopReceipt: privateProfileStopSchema.optional(),
});
export const privateProfileRevocationSchema = z.object({
	ownerId: privateResourceId,
	connectionId: privateResourceId,
	version: positive,
	fenceInstalled: z.literal(true),
	receipts: z.array(privateProfileStopSchema),
});
export const privateProfileErrorCodes = [
	"PROFILE_INVALID",
	"PROFILE_EXPIRED",
	"PROFILE_REVOKED",
	"PROFILE_NOT_FOUND",
	"PROFILE_AUTHENTICATION_FAILED",
	"LEASE_INVALID",
	"LEASE_EXPIRED",
	"LEASE_REVOKED",
	"LEASE_NOT_FOUND",
	"CONNECTION_BUSY",
	"PROTECTION_UNAVAILABLE",
	"REVOCATION_INCOMPLETE",
	"PRIVATE_PROFILE_OPERATION_UNCERTAIN",
] as const;
export type PrivateProfileProvisionInput = z.infer<
	typeof privateProfileProvisionSchema
>;
export type PrivateProfileLeaseInput = z.infer<
	typeof privateProfileLeaseSchema
>;
export type PrivateProfileLaunchInput = z.infer<
	typeof privateProfileLaunchSchema
>;
export type PrivateProfileRevokeInput = z.infer<
	typeof privateProfileRevokeSchema
>;
