import { z } from "zod";
/** Pure shared wire leaf. No control/registration/ledger import: cold storage and crypto initialization must not cycle. */
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const rootBootTargetSchema = z
	.object({
		organizationId: id,
		projectId: id,
		allocationId: id,
		attemptId: id,
		epoch: revision,
		bootId: id,
		physicalSandboxId: id,
		assignedScopeHash: hash,
		platformControllerSha256: hash,
		rootBootId: id,
		controllerInstanceId: id,
		originalExecutionExpiresAt: time,
	})
	.strict();
export const rootProcessSchema = z
	.object({
		pid: z.number().int().min(1).max(4194304),
		startTicks: z.string().regex(/^[0-9]{1,64}$/),
	})
	.strict();
export const rootTransportContextSchema = z
	.object({
		protocol: z.literal("ploy-root-transport:v1"),
		purpose: z.literal("root-control-read"),
		target: rootBootTargetSchema,
		rootProcess: rootProcessSchema,
		registration: z
			.object({
				controllerRegistrationId: id,
				registrationRevision: revision,
				backendDeploymentId: id,
			})
			.strict(),
		recipientPublicKeySha256: hash,
		provisionId: id,
		operatorOrigin: z
			.string()
			.max(2048)
			.refine((value) => {
				try {
					const url = new URL(value);
					return (
						url.protocol === "https:" &&
						url.origin === value &&
						!url.username &&
						!url.password &&
						!url.search &&
						!url.hash &&
						url.pathname === "/"
					);
				} catch {
					return false;
				}
			}),
	})
	.strict();
