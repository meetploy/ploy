import type { z } from "zod";
import type { TrustedExecutionIssuer } from "@meetploy/sandbox-core";
import type { ResourceOwnerCertification } from "@meetploy/sandbox-core/resource-owner";
import type { RequestSignerPublicContext } from "@meetploy/sandbox-core/request-signer-bindings";
export interface RootScope {
	organizationId: string;
	projectId: string;
	issuerId: string;
	trustedBackendOwnerId: string;
	backendPrincipalId: string;
	backendDeploymentId: string;
	certifiedResourceOwnerScopeHash: string;
}
export interface PublicKeyIdentity {
	issuerId: string;
	issuerRevision: number;
	keyId: string;
	keyRevision: number;
	registryRevision: number;
	role:
		| "platform-request"
		| "controller-evidence"
		| "operator-policy"
		| "backend-response";
	backendDeploymentId: string;
	organizationId: string;
	projectId: string;
	delegationHash: string;
	status: "active" | "revoked";
	publicKeySha256: string;
}
export interface SourcePublicContext {
	observedAt: number;
	currentHead: string;
	policyRevision: number;
	scope: Omit<RootScope, "certifiedResourceOwnerScopeHash">;
	backendOrigin: string;
	issuerRevision: number;
	keyRevision: number;
	delegationHash: string;
	status: "active";
	keys: PublicKeyIdentity[];
	configuredBackendSigner: {
		keyId: string;
		keyRevision: number;
		publicKeySha256: string;
	};
}
export interface NativeSnapshot {
	observedAt: number;
	provider: "boat";
	status: "ready";
	organizationId: string;
	projectId: string;
	templateName: string;
	templateSnapshotId: string;
	platformControllerSha256: string;
}
export interface RootLiveReaders {
	assertRootCurrentScope(
		scope: RootScope & {
			operation: "enroll" | "pin-registration";
			descriptorHash: string;
		},
	): Promise<void>;
	readSourceContext(scope: RootScope): Promise<SourcePublicContext>;
	readResourceOwnerCertification(
		scope: RootScope,
	): Promise<ResourceOwnerCertification>;
	readKeystorePublicContext(
		scope: RootScope,
	): Promise<RequestSignerPublicContext>;
	readNativeSnapshot?(scope: RootScope): Promise<NativeSnapshot>;
}
export interface PgClient {
	query(
		sql: string | { text: string; values?: unknown[]; query_timeout?: number },
		values?: unknown[],
	): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}
export type RegistrationPin = {
	provider: "boat";
	image: string;
	platformControllerSha256: string;
};
export type OperatorDescriptor =
	| {
			operation: "enroll";
			issuer: TrustedExecutionIssuer;
			registration?: never;
	  }
	| {
			operation: "pin-registration";
			issuer: TrustedExecutionIssuer;
			registration: RegistrationPin;
	  };
export interface OperatorResult {
	operation: string;
	mode: string;
	changed: boolean;
	existingExact: boolean;
	organizationId: string;
	projectId: string;
	issuerId: string;
	sourceHead: string;
	descriptorHash: string;
}
export const descriptorSchema: z.ZodType<OperatorDescriptor>;
export function publicKeySha256(pem: string): string;
export function operateEnrollment(options: {
	client: PgClient;
	descriptor: OperatorDescriptor;
	root: RootLiveReaders;
	mode?: "preview" | "apply";
}): Promise<OperatorResult>;
