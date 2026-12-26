/* eslint-disable no-unused-vars */

import {
	createCipheriv,
	createDecipheriv,
	createHash,
	hkdfSync,
	randomBytes,
} from "node:crypto";

import { id } from "@steebchen/id";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	customType,
	index,
	integer,
	jsonb,
	pgEnum,
	primaryKey,
	real,
	snakeCase,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
	foreignKey,
} from "drizzle-orm/pg-core";

import {
	ProjectKind,
	BuildLogLevel,
	BuildMachineType,
} from "@meetploy/shared/build-enums";

import { updatedNowSql } from "./anonymous-rows.js";

import type {
	AuthEmailTemplates,
	EmailAlertChannelConfig,
	ErrorAlertChannelType,
	ErrorAlertIgnoreRule,
	ErrorAlertSource,
	ErrorAlertStatus,
	ErrorMechanism,
	RequestAttribution,
	DiagnosticEvent,
	WorkerInvocationKind,
	WorkerJobKind,
	SandboxCreationAttempt,
} from "@meetploy/shared";
import type { SQL } from "drizzle-orm";

export {
	ProjectKind,
	BuildLogLevel,
	BuildMachineType,
	BUILD_MACHINE_SPECS,
} from "@meetploy/shared/build-enums";

export const shortid = () => id();

// Lowercase 20-char hex id used for resources (e.g. Turso cloud databases)
// whose external naming requirements forbid the case-mixed Base62 shortid.
export const lowercaseId = () => randomBytes(10).toString("hex");

// Byte-sortable text column for ids. Uses C collation so that case-mixed
// Base62 ids (from @steebchen/id) sort chronologically regardless of the
// database's default collation.
const cText = customType<{ data: string; driverData: string }>({
	dataType: () => 'text COLLATE "C"',
});

const SECRET_ALGORITHM = "aes-256-gcm";
const SECRET_IV_BYTES = 12;
const SECRET_KEY_BYTES = 32;
const SECRET_TAG_BYTES = 16;
const SECRET_FORMAT_PREFIX = "ploy:v1:";
const DEVELOPMENT_ENCRYPTION_KEY =
	"ploy-development-encryption-key-not-for-production";
const SECRET_HKDF_INFO = "ploy-secret-envelope-kek:v1";

export const secretEncryptionContexts = {
	productAnalyticsPseudonymSecret: "product_analytics_config.pseudonym_secret",
	analyticsPersonDistinctId: "product_analytics_person.distinct_id",
	analyticsPersonEmail: "product_analytics_person.email",
	analyticsPersonOrganization: "product_analytics_person.organization_id",
	repositoryBrokerToken: "repository_broker_lease.token",
	accountAccessToken: "account.access_token",
	accountRefreshToken: "account.refresh_token",
	accountIdToken: "account.id_token",
	environmentVariableValue: "environment_variable.value",
	projectAuthJwtSecret: "project_auth_binding.jwt_secret",
	projectAuthProviderClientSecret: "project_auth_provider.client_secret",
} as const;

export type SecretEncryptionContext =
	(typeof secretEncryptionContexts)[keyof typeof secretEncryptionContexts];

interface SecretCiphertextParts {
	keyId: string;
	wrappedKeyIv: Buffer;
	wrappedKey: Buffer;
	wrappedKeyTag: Buffer;
	valueIv: Buffer;
	value: Buffer;
	valueTag: Buffer;
}

function encodeSecretPart(value: Buffer): string {
	return value.toString("base64url");
}

function decodeSecretPart(value: string): Buffer {
	return Buffer.from(value, "base64url");
}

function getEncryptionKeys(): string[] {
	const configured = process.env.ENCRYPTION_KEY;
	if (!configured?.trim()) {
		if (process.env.NODE_ENV === "production") {
			throw new Error("ENCRYPTION_KEY must be set in production");
		}
		return [DEVELOPMENT_ENCRYPTION_KEY];
	}

	const keys = configured
		.split(",")
		.map((key) => key.trim())
		.filter(Boolean);
	if (keys.length === 0) {
		throw new Error("ENCRYPTION_KEY must contain at least one key");
	}
	for (const key of keys) {
		if (Buffer.byteLength(key, "utf8") < SECRET_KEY_BYTES) {
			throw new Error("Each ENCRYPTION_KEY entry must be at least 32 bytes");
		}
	}

	return keys;
}

function getEncryptionKeyId(key: string): string {
	return createHash("sha256")
		.update(key, "utf8")
		.digest("base64url")
		.slice(0, 12);
}

function getWrappingKey(key: string): Buffer {
	return Buffer.from(
		hkdfSync(
			"sha256",
			Buffer.from(key, "utf8"),
			Buffer.alloc(0),
			Buffer.from(SECRET_HKDF_INFO, "utf8"),
			SECRET_KEY_BYTES,
		),
	);
}

function getSecretAdditionalData(context: SecretEncryptionContext): Buffer {
	return Buffer.from(`ploy-secret|v1|${context}`, "utf8");
}

function encryptSecretPart(
	plaintext: Buffer,
	key: Buffer,
	additionalData: Buffer,
): { iv: Buffer; ciphertext: Buffer; tag: Buffer } {
	const iv = randomBytes(SECRET_IV_BYTES);
	const cipher = createCipheriv(SECRET_ALGORITHM, key, iv);
	cipher.setAAD(additionalData);
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return { iv, ciphertext, tag: cipher.getAuthTag() };
}

function decryptSecretPart(
	ciphertext: Buffer,
	key: Buffer,
	iv: Buffer,
	tag: Buffer,
	additionalData: Buffer,
): Buffer {
	const decipher = createDecipheriv(SECRET_ALGORITHM, key, iv);
	decipher.setAAD(additionalData);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function parseSecretCiphertext(value: string): SecretCiphertextParts {
	const parts = value.split(":");
	if (parts.length !== 9) {
		throw new Error(
			`Malformed encrypted secret: expected 9 parts, received ${String(parts.length)}`,
		);
	}

	const [
		namespace,
		version,
		keyId,
		wrappedKeyIv,
		wrappedKey,
		wrappedKeyTag,
		valueIv,
		ciphertext,
		valueTag,
	] = parts;
	if (`${namespace}:${version}:` !== SECRET_FORMAT_PREFIX) {
		throw new Error("Unsupported encrypted secret version");
	}

	const parsed = {
		keyId,
		wrappedKeyIv: decodeSecretPart(wrappedKeyIv),
		wrappedKey: decodeSecretPart(wrappedKey),
		wrappedKeyTag: decodeSecretPart(wrappedKeyTag),
		valueIv: decodeSecretPart(valueIv),
		value: decodeSecretPart(ciphertext),
		valueTag: decodeSecretPart(valueTag),
	};
	if (
		parsed.wrappedKeyIv.length !== SECRET_IV_BYTES ||
		parsed.valueIv.length !== SECRET_IV_BYTES
	) {
		throw new Error("Encrypted secret contains an invalid IV");
	}
	if (
		parsed.wrappedKeyTag.length !== SECRET_TAG_BYTES ||
		parsed.valueTag.length !== SECRET_TAG_BYTES
	) {
		throw new Error("Encrypted secret contains an invalid authentication tag");
	}

	return parsed;
}

export function validateEncryptionKey(): void {
	getEncryptionKeys();
}

export function isEncryptedSecret(value: string): boolean {
	return value.startsWith(SECRET_FORMAT_PREFIX);
}

export function encryptSecret(
	plaintext: string,
	context: SecretEncryptionContext,
): string {
	const masterKey = getEncryptionKeys()[0];
	const dataKey = randomBytes(SECRET_KEY_BYTES);
	const additionalData = getSecretAdditionalData(context);
	const encryptedValue = encryptSecretPart(
		Buffer.from(plaintext, "utf8"),
		dataKey,
		additionalData,
	);
	const encryptedDataKey = encryptSecretPart(
		dataKey,
		getWrappingKey(masterKey),
		additionalData,
	);

	return [
		SECRET_FORMAT_PREFIX.slice(0, -1),
		getEncryptionKeyId(masterKey),
		encodeSecretPart(encryptedDataKey.iv),
		encodeSecretPart(encryptedDataKey.ciphertext),
		encodeSecretPart(encryptedDataKey.tag),
		encodeSecretPart(encryptedValue.iv),
		encodeSecretPart(encryptedValue.ciphertext),
		encodeSecretPart(encryptedValue.tag),
	].join(":");
}

export function decryptSecret(
	value: string,
	context: SecretEncryptionContext,
): string {
	if (!value.startsWith("ploy:")) {
		return value;
	}
	if (!isEncryptedSecret(value)) {
		throw new Error("Unsupported encrypted secret version");
	}

	const parts = parseSecretCiphertext(value);
	const candidates = getEncryptionKeys().filter(
		(key) => getEncryptionKeyId(key) === parts.keyId,
	);
	if (candidates.length === 0) {
		throw new Error(
			`Encrypted secret key ${parts.keyId} is not in the ENCRYPTION_KEY keyring`,
		);
	}

	const additionalData = getSecretAdditionalData(context);
	for (const candidate of candidates) {
		try {
			const dataKey = decryptSecretPart(
				parts.wrappedKey,
				getWrappingKey(candidate),
				parts.wrappedKeyIv,
				parts.wrappedKeyTag,
				additionalData,
			);
			if (dataKey.length !== SECRET_KEY_BYTES) {
				throw new Error("Encrypted secret contains an invalid data key");
			}
			return decryptSecretPart(
				parts.value,
				dataKey,
				parts.valueIv,
				parts.valueTag,
				additionalData,
			).toString("utf8");
		} catch {
			// A matching key id can theoretically collide. Try every candidate and
			// report one non-sensitive error only after all candidates fail.
		}
	}

	throw new Error("Encrypted secret authentication failed");
}

export function secretNeedsReencryption(value: string): boolean {
	if (!isEncryptedSecret(value)) {
		return true;
	}
	return (
		parseSecretCiphertext(value).keyId !==
		getEncryptionKeyId(getEncryptionKeys()[0])
	);
}

export function reencryptSecret(
	value: string,
	context: SecretEncryptionContext,
): string {
	return encryptSecret(decryptSecret(value, context), context);
}

function encryptedText(context: SecretEncryptionContext) {
	return customType<{ data: string; driverData: string }>({
		dataType: () => "text",
		toDriver: (value) => encryptSecret(value, context),
		fromDriver: (value) => decryptSecret(value, context),
	})();
}

export function enumToPgEnum<T extends Record<string, string>>(
	myEnum: T,
): [T[keyof T], ...T[keyof T][]] {
	const values = Object.values(myEnum) as T[keyof T][];
	return values as [T[keyof T], ...T[keyof T][]];
}

export enum OrganizationStatus {
	ACTIVE = "active",
	INACTIVE = "inactive",
	DELETED = "deleted",
}

export enum OrganizationPlan {
	FREE = "free",
	PRO = "pro",
	ENTERPRISE = "enterprise",
}

export enum ProjectVisibility {
	PUBLIC = "public",
	PRIVATE = "private",
}

/**
 * Which of a project's deployment URLs require signing in with a Ploy account
 * that belongs to the project's organization.
 */
export enum DeploymentProtection {
	NONE = "none",
	/** Branch and commit URLs; the production URL and domains stay public. */
	PREVIEWS = "previews",
	/** Every URL, including production and custom domains. */
	ALL = "all",
}

export enum RequestLogs {
	/** Every request is stored with its details. */
	FULL = "full",
	/** Requests are only counted per hour; nothing about a caller is stored. */
	OFF = "off",
}

export enum DeploymentAccessTokenKind {
	/** Single-use code handed to the deployment host after sign-in. */
	CODE = "code",
	/** Session the deployment host keeps in its access cookie. */
	SESSION = "session",
}

export enum AuthProvider {
	GOOGLE = "google",
	APPLE = "apple",
	GITHUB = "github",
}

export enum ProjectStatus {
	ACTIVE = "active",
	INACTIVE = "inactive",
	DELETED = "deleted",
}

export enum RepositoryStatus {
	ACTIVE = "active",
	ARCHIVED = "archived",
	REMOVED = "removed",
}

export enum RepositoryProvider {
	GITHUB = "github",
	PLOY = "ploy",
}

export enum StorageSyncStatus {
	PENDING = "pending",
	SYNCING = "syncing",
	SYNCED = "synced",
	FAILED = "failed",
}

export enum SourceMigrationKind {
	GITHUB_TO_PLOY = "github_to_ploy",
	PLOY_TO_GITHUB = "ploy_to_github",
	ENABLE_GITHUB_SYNC = "enable_github_sync",
}

export enum SourceMigrationStatus {
	PENDING = "pending",
	RUNNING = "running",
	SUCCESS = "success",
	FAILURE = "failure",
}

export interface StorageUpstream {
	owner: string;
	name: string;
	defaultBranch?: string;
}

export enum DeploymentStatus {
	PENDING = "pending",
	SYNCING = "syncing",
	BUILDING = "building",
	UPLOADING = "uploading",
	SUCCESS = "success",
	FAILURE = "failure",
	TIMEOUT = "timeout",
	CANCELED = "canceled",
}

export enum DeploymentMigrationStatus {
	PENDING = "pending",
	RUNNING = "running",
	SUCCESS = "success",
	FAILURE = "failure",
}

export enum SandboxStatus {
	PROVISIONING = "provisioning",
	RUNNING = "running",
	SLEEPING = "sleeping",
	STOPPED = "stopped",
	DESTROYED = "destroyed",
}

export enum LiveLogLevel {
	LOG = "log",
	WARN = "warn",
	ERROR = "error",
	INFO = "info",
	DEBUG = "debug",
	TRACE = "trace",
}

export enum LiveLogKind {
	STANDARD = "standard",
	AI = "ai",
}

export enum EnvironmentVariableKind {
	SECRET = "secret",
	PLAINTEXT = "plaintext",
}

export enum OrganizationRole {
	OWNER = "owner",
	ADMIN = "admin",
	DEVELOPER = "developer",
	VIEWER = "viewer",
}

export enum InvitationStatus {
	PENDING = "pending",
	ACCEPTED = "accepted",
	EXPIRED = "expired",
	REVOKED = "revoked",
	DECLINED = "declined",
}

export enum MessageStatus {
	PENDING = "pending",
	PROCESSING = "processing",
	ACKNOWLEDGED = "acknowledged",
	FAILED = "failed",
	DEAD_LETTER = "dead_letter",
}

export enum WorkflowExecutionStatus {
	PENDING = "pending",
	RUNNING = "running",
	COMPLETED = "completed",
	FAILED = "failed",
	CANCELLED = "cancelled",
}

export enum WorkflowStepExecutionStatus {
	PENDING = "pending",
	RUNNING = "running",
	COMPLETED = "completed",
	FAILED = "failed",
}

export enum DnsRecordType {
	A = "a",
	AAAA = "aaaa",
	CNAME = "cname",
	TXT = "txt",
	MX = "mx",
	NS = "ns",
	SOA = "soa",
	SRV = "srv",
	CAA = "caa",
}

export enum DomainVerificationStatus {
	PENDING = "pending",
	VERIFIED = "verified",
	FAILED = "failed",
}

export enum DnsManagementMode {
	PLOY_MANAGED = "ploy_managed",
	THIRD_PARTY = "third_party",
}

/** Lifecycle of a hostname's certificate on the Google load balancer edge. */
export enum EdgeCertificateState {
	/** DNS does not point at the edge yet, so no certificate can be issued. */
	WAITING_DNS = "waiting_dns",
	/** DNS points at the edge; Caddy is obtaining the certificate. */
	ISSUING = "issuing",
	/** Caddy's current certificate is served by the load balancer. */
	SYNCED = "synced",
	/** The last issuance or upload attempt failed; see lastError. */
	FAILED = "failed",
}

export enum DnsProvider {
	SELF_HOSTED = "self_hosted",
	GOOGLE_CLOUD_DNS = "google_cloud_dns",
}

export enum DnsSyncStatus {
	PENDING = "pending",
	SYNCED = "synced",
	FAILED = "failed",
}

export enum StorageBackend {
	LIBSQL = "libsql",
}

export enum StorageGroupReplicaRole {
	PRIMARY = "primary",
	REPLICA = "replica",
}

export enum EmailAccessStatus {
	REQUESTED = "requested",
	APPROVED = "approved",
	REJECTED = "rejected",
	SUSPENDED = "suspended",
}

export enum EmailDomainKind {
	PLATFORM = "platform",
	CUSTOM = "custom",
}

export enum EmailDomainStatus {
	PENDING = "pending",
	VERIFIED = "verified",
	FAILED = "failed",
}

// DMARC policy of a custom email domain. AUTO picks reject when its Ploy DNS
// zone shows no mail senders other than Ploy, none otherwise.
export enum EmailDmarcPolicy {
	AUTO = "auto",
	NONE = "none",
	QUARANTINE = "quarantine",
	REJECT = "reject",
}

export enum EmailPurpose {
	AUTH = "auth",
	WORKER = "worker",
}

export enum EmailMessageStatus {
	SENT = "sent",
	DELIVERED = "delivered",
	BOUNCED = "bounced",
	COMPLAINED = "complained",
	REJECTED = "rejected",
	FAILED = "failed",
}

export enum EmailDmarcMessageStatus {
	/** Waiting for the worker to read its aggregate reports. */
	RECEIVED = "received",
	PROCESSED = "processed",
	/** Unreadable, or not a valid aggregate report. */
	FAILED = "failed",
}

export enum EmailInboundStatus {
	/** Waiting for delivery to the project's worker. */
	RECEIVED = "received",
	DELIVERED = "delivered",
	/** The worker called `setReject()`. */
	REJECTED = "rejected",
	FAILED = "failed",
	/** Never delivered: no route, spam, a virus, or too large. */
	DROPPED = "dropped",
	/** A reply to a relayed forward, sent on to the original sender. */
	RELAYED = "relayed",
}

export enum EmailSuppressionReason {
	BOUNCE = "bounce",
	COMPLAINT = "complaint",
	MANUAL = "manual",
}

export const InternalUsageKind = {
	AI_GATEWAY: "ai_gateway",
	AI_SQL: "ai_sql",
	AGENT_CHAT: "agent_chat",
} as const;
export type InternalUsageKind =
	(typeof InternalUsageKind)[keyof typeof InternalUsageKind];

export const organizationStatusEnum = pgEnum(
	"organization_status",
	enumToPgEnum(OrganizationStatus),
);
export const organizationPlanEnum = pgEnum(
	"organization_plan",
	enumToPgEnum(OrganizationPlan),
);
export const projectVisibilityEnum = pgEnum(
	"project_visibility",
	enumToPgEnum(ProjectVisibility),
);
export const authProviderEnum = pgEnum(
	"auth_provider",
	enumToPgEnum(AuthProvider),
);
export const projectStatusEnum = pgEnum(
	"project_status",
	enumToPgEnum(ProjectStatus),
);
export const projectKindEnum = pgEnum(
	"project_kind",
	enumToPgEnum(ProjectKind),
);
export const deploymentProtectionEnum = pgEnum(
	"deployment_protection",
	enumToPgEnum(DeploymentProtection),
);
export const requestLogsEnum = pgEnum(
	"request_logs",
	enumToPgEnum(RequestLogs),
);
export const deploymentAccessTokenKindEnum = pgEnum(
	"deployment_access_token_kind",
	enumToPgEnum(DeploymentAccessTokenKind),
);
export const buildMachineTypeEnum = pgEnum(
	"build_machine_type",
	enumToPgEnum(BuildMachineType),
);
export const repositoryStatusEnum = pgEnum(
	"repository_status",
	enumToPgEnum(RepositoryStatus),
);
export const repositoryProviderEnum = pgEnum(
	"repository_provider",
	enumToPgEnum(RepositoryProvider),
);
export const storageSyncStatusEnum = pgEnum(
	"storage_sync_status",
	enumToPgEnum(StorageSyncStatus),
);
export const sourceMigrationKindEnum = pgEnum(
	"source_migration_kind",
	enumToPgEnum(SourceMigrationKind),
);
export const sourceMigrationStatusEnum = pgEnum(
	"source_migration_status",
	enumToPgEnum(SourceMigrationStatus),
);
export const deploymentStatusEnum = pgEnum(
	"deployment_status",
	enumToPgEnum(DeploymentStatus),
);
export const deploymentMigrationStatusEnum = pgEnum(
	"deployment_migration_status",
	enumToPgEnum(DeploymentMigrationStatus),
);
export const sandboxStatusEnum = pgEnum(
	"sandbox_status",
	enumToPgEnum(SandboxStatus),
);
export const buildLogLevelEnum = pgEnum(
	"build_log_level",
	enumToPgEnum(BuildLogLevel),
);
export const liveLogLevelEnum = pgEnum(
	"live_log_level",
	enumToPgEnum(LiveLogLevel),
);
export const liveLogKindEnum = pgEnum(
	"live_log_kind",
	enumToPgEnum(LiveLogKind),
);
export const environmentVariableKindEnum = pgEnum(
	"environment_variable_kind",
	enumToPgEnum(EnvironmentVariableKind),
);
export const organizationRoleEnum = pgEnum(
	"organization_role",
	enumToPgEnum(OrganizationRole),
);
export const invitationStatusEnum = pgEnum(
	"invitation_status",
	enumToPgEnum(InvitationStatus),
);
export const messageStatusEnum = pgEnum(
	"message_status",
	enumToPgEnum(MessageStatus),
);
export const workflowExecutionStatusEnum = pgEnum(
	"workflow_execution_status",
	enumToPgEnum(WorkflowExecutionStatus),
);
export const workflowStepExecutionStatusEnum = pgEnum(
	"workflow_step_execution_status",
	enumToPgEnum(WorkflowStepExecutionStatus),
);
export const dnsRecordTypeEnum = pgEnum(
	"dns_record_type",
	enumToPgEnum(DnsRecordType),
);
export const domainVerificationStatusEnum = pgEnum(
	"domain_verification_status",
	enumToPgEnum(DomainVerificationStatus),
);
export const dnsManagementModeEnum = pgEnum(
	"dns_management_mode",
	enumToPgEnum(DnsManagementMode),
);
export const edgeCertificateStateEnum = pgEnum(
	"edge_certificate_state",
	enumToPgEnum(EdgeCertificateState),
);
export const dnsProviderEnum = pgEnum(
	"dns_provider",
	enumToPgEnum(DnsProvider),
);
export const dnsSyncStatusEnum = pgEnum(
	"dns_sync_status",
	enumToPgEnum(DnsSyncStatus),
);
export const storageBackendEnum = pgEnum(
	"storage_backend",
	enumToPgEnum(StorageBackend),
);
export const storageGroupReplicaRoleEnum = pgEnum(
	"storage_group_replica_role",
	enumToPgEnum(StorageGroupReplicaRole),
);
export const emailAccessStatusEnum = pgEnum(
	"email_access_status",
	enumToPgEnum(EmailAccessStatus),
);
export const emailDomainKindEnum = pgEnum(
	"email_domain_kind",
	enumToPgEnum(EmailDomainKind),
);
export const emailDomainStatusEnum = pgEnum(
	"email_domain_status",
	enumToPgEnum(EmailDomainStatus),
);
export const emailDmarcPolicyEnum = pgEnum(
	"email_dmarc_policy",
	enumToPgEnum(EmailDmarcPolicy),
);
export const emailPurposeEnum = pgEnum(
	"email_purpose",
	enumToPgEnum(EmailPurpose),
);
export const emailMessageStatusEnum = pgEnum(
	"email_message_status",
	enumToPgEnum(EmailMessageStatus),
);
export const emailDmarcMessageStatusEnum = pgEnum(
	"email_dmarc_message_status",
	enumToPgEnum(EmailDmarcMessageStatus),
);
export const emailInboundStatusEnum = pgEnum(
	"email_inbound_status",
	enumToPgEnum(EmailInboundStatus),
);
export const emailSuppressionReasonEnum = pgEnum(
	"email_suppression_reason",
	enumToPgEnum(EmailSuppressionReason),
);

export const lock = snakeCase.table("lock", {
	id: cText().primaryKey().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	key: text().notNull().unique(),
	// Fencing token identifying the holder. Release and heartbeat both match on
	// it, so a holder whose lock has already expired and been taken over cannot
	// delete the new holder's row.
	owner: text(),
});

export const user = snakeCase.table(
	"user",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text(),
		email: text().notNull().unique(),
		emailVerified: boolean().notNull().default(false),
		image: text(),
		onboardingCompleted: boolean().notNull().default(false),
	},
	(table) => [
		uniqueIndex("user_email_canonical_unique").on(
			sql`lower(btrim(${table.email}))`,
		),
	],
);

export const session = snakeCase.table(
	"session",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		expiresAt: timestamp().notNull().defaultNow(),
		token: text().notNull().unique(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		ipAddress: text(),
		userAgent: text(),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(table) => [index("session_user_id_idx").on(table.userId)],
);

export const account = snakeCase.table(
	"account",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		accountId: text().notNull(),
		providerId: text().notNull(),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		accessToken: encryptedText(secretEncryptionContexts.accountAccessToken),
		refreshToken: encryptedText(secretEncryptionContexts.accountRefreshToken),
		idToken: encryptedText(secretEncryptionContexts.accountIdToken),
		accessTokenExpiresAt: timestamp(),
		refreshTokenExpiresAt: timestamp(),
		scope: text(),
		password: text(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [index("account_user_id_idx").on(table.userId)],
);

export const verification = snakeCase.table("verification", {
	id: cText().primaryKey().$defaultFn(shortid),
	identifier: text().notNull(),
	value: text().notNull(),
	expiresAt: timestamp().notNull().defaultNow(),
	createdAt: timestamp(),
	updatedAt: timestamp().$onUpdate(() => new Date()),
});

export const oauthAuthorizationCode = snakeCase.table(
	"oauth_authorization_code",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		code: text().notNull().unique(),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		clientId: text().notNull(),
		redirectUri: text().notNull(),
		expiresAt: timestamp().notNull(),
		used: boolean().notNull().default(false),
		state: text(),
	},
	(table) => [
		index("oauth_authorization_code_code_idx").on(table.code),
		index("oauth_authorization_code_user_id_idx").on(table.userId),
	],
);

export const organization = snakeCase.table(
	"organization",
	{
		id: cText().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		status: organizationStatusEnum()
			.notNull()
			.default(OrganizationStatus.ACTIVE),
		plan: organizationPlanEnum().notNull().default(OrganizationPlan.FREE),
		credits: text().notNull().default("0"),
		// Worker CPU time billed in the calendar month starting at
		// usagePeriodStart, compared against the plan's monthly allowance.
		usageCpuMs: bigint({ mode: "number" }).notNull().default(0),
		usagePeriodStart: timestamp(),
		// Set while the organization is over its monthly allowance.
		usageLimitedAt: timestamp(),
		// Assigned nameservers for Ploy-managed DNS (Cloudflare-style per-org NS)
		assignedNameservers: text().array(),
		// Build sandbox size; null uses the platform default.
		buildMachineType: buildMachineTypeEnum(),
		// Log and analytics retention in days; null uses the plan default.
		logRetentionDays: integer(),
		stripeCustomerId: text(),
		stripeSubscriptionId: text(),
		// Stripe subscription status: trialing, active, past_due, canceled, ...
		subscriptionStatus: text(),
		trialEndsAt: timestamp(),
		// First time the organization was paid for or redeemed an invite code.
		// When signup requires payment, an organization without it and without
		// a paid plan cannot create anything.
		activatedAt: timestamp(),
	},
	(table) => [
		// The builder scans for soft-deleted organizations once a second.
		index("organization_status_idx").on(table.status),
		index("organization_plan_idx").on(table.plan),
	],
);

export const userOrganization = snakeCase.table(
	"user_organization",
	{
		id: cText().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(
				() =>
					sql`greatest(clock_timestamp() AT TIME ZONE 'UTC', "user_organization"."updated_at" + interval '1 millisecond')`,
			),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		role: organizationRoleEnum().notNull().default(OrganizationRole.OWNER),
	},
	(table) => [
		index("user_organization_user_id_idx").on(table.userId),
		index("user_organization_organization_id_idx").on(table.organizationId),
	],
);

export const project = snakeCase.table(
	"project",
	{
		id: cText().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		repositoryId: cText().references(() => repository.id, {
			onDelete: "cascade",
		}),
		description: text(),
		visibility: projectVisibilityEnum()
			.notNull()
			.default(ProjectVisibility.PUBLIC),
		status: projectStatusEnum().notNull().default(ProjectStatus.ACTIVE),
		kind: projectKindEnum().notNull().default(ProjectKind.STATIC),
		deploymentUrl: text().unique("project_deploymentUrl_unique").notNull(),
		latestDeploymentId: cText(),
		base: text(),
		monorepo: boolean().notNull().default(false),
		baseDirectory: text(),
		installBase: text(),
		outputDirectory: text(),
		buildCommand: text(),
		buildCommandInInstallBase: boolean().notNull().default(false),
		ai: boolean().notNull().default(false),
		logLevel: text("log_level").$type<
			"trace" | "debug" | "info" | "warn" | "error"
		>(),
		// Path of this project's ploy.yaml relative to the repository root
		// (e.g., "apps/api/ploy.yaml"). Null for legacy projects that use the
		// repo-root ploy.yaml plus the project's `base` setting.
		ployConfigPath: text("ploy_config_path"),
		// Regular expression; pushes to a matching branch are not deployed.
		deployIgnoredBranches: text(),
		// Commit message markers that skip a deployment, on top of the
		// built-in [skip deploy], [skip ci] and [skip].
		deploySkipMarkers: text().array().notNull().default([]),
		deploymentProtection: deploymentProtectionEnum()
			.notNull()
			.default(DeploymentProtection.NONE),
		requestLogs: requestLogsEnum().notNull().default(RequestLogs.FULL),
	},
	(table) => [
		index("project_organization_id_idx").on(table.organizationId),
		index("project_repository_id_idx").on(table.repositoryId),
		index("project_deployment_url_idx").on(table.deploymentUrl),
		index("project_latest_deployment_id_idx").on(table.latestDeploymentId),
		// The builder scans for soft-deleted projects once a second.
		index("project_status_idx").on(table.status),
	],
);

/** Every change of a project's request logs setting. Rows are never updated. */
export const projectRequestLogsChange = snakeCase.table(
	"project_request_logs_change",
	{
		id: cText().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		// Null once the account that made the change is deleted.
		userId: cText().references(() => user.id, { onDelete: "set null" }),
		oldValue: requestLogsEnum().notNull(),
		newValue: requestLogsEnum().notNull(),
	},
	(table) => [
		index("project_request_logs_change_project_id_created_at_idx").on(
			table.projectId,
			table.createdAt,
		),
		index("project_request_logs_change_user_id_idx").on(table.userId),
	],
);

/** Where the deletion goes on in a step that takes several runs. */
export interface RequestLogsCleanupPosition {
	/** What the step goes on with, such as a deployment. */
	id: string;
	/** Rows of it up to here are left, newest first. */
	until: string | null;
}

/**
 * Deletes what was stored about the requests of a project before its request
 * logs were turned off. One row per project, started over with each change.
 */
export const projectRequestLogsCleanup = snakeCase.table(
	"project_request_logs_cleanup",
	{
		projectId: cText()
			.primaryKey()
			.references(() => project.id, { onDelete: "cascade" }),
		startedAt: timestamp().notNull(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// Set when request logs are turned on again: what is stored from then on
		// stays.
		before: timestamp(),
		// The step to go on with. Null before the first one.
		step: text(),
		position: jsonb().$type<RequestLogsCleanupPosition>(),
		runAfter: timestamp().notNull(),
		// Rows deleted or cleaned so far.
		rows: bigint({ mode: "number" }).notNull().default(0),
		// Null while it works.
		lastError: text(),
		completedAt: timestamp(),
		// Work from before the change goes on. Its rows are cleaned when it ends.
		waitingWork: boolean().notNull().default(false),
	},
	(table) => [
		index("project_request_logs_cleanup_open_idx")
			.on(table.runAfter)
			.where(sql`${table.completedAt} is null`),
	],
);

/**
 * Rows of queues, workflows, crons, timers and email that the cleanup has to
 * change. Each is deleted here together with the change of the row itself.
 */
export const projectRequestLogsCleanupRow = snakeCase.table(
	"project_request_logs_cleanup_row",
	{
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		kind: text().notNull(),
		id: cText().notNull(),
	},
	(table) => [primaryKey({ columns: [table.projectId, table.kind, table.id] })],
);

export const passkey = snakeCase.table(
	"passkey",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text(),
		publicKey: text().notNull(),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		credentialID: text().notNull(),
		counter: integer().notNull(),
		deviceType: text(),
		backedUp: boolean(),
		transports: text(),
		aaguid: text(),
	},
	(table) => [index("passkey_user_id_idx").on(table.userId)],
);

export const repository = snakeCase.table(
	"repository",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		provider: repositoryProviderEnum()
			.notNull()
			.default(RepositoryProvider.GITHUB),
		githubId: integer().unique("repository_githubId_unique"), // GitHub repository ID (GitHub only)
		name: text().notNull(), // Repository name (e.g., "my-repo")
		fullName: text().notNull(), // Full name (e.g., "owner/my-repo")
		description: text(), // Repository description
		private: boolean().notNull().default(false), // Is repository private
		defaultBranch: text().notNull().default("main"), // Default branch
		language: text(), // Primary language
		stargazersCount: integer().notNull().default(0),
		forksCount: integer().notNull().default(0),
		openIssuesCount: integer().notNull().default(0),
		url: text().notNull(), // Repository URL
		cloneUrl: text().notNull(), // Git clone URL (without credentials)
		sshUrl: text(), // SSH clone URL (GitHub only)
		pushedAt: timestamp(), // Last push time
		// The user who connected or created the repository. Null for a Ploy Git
		// repository whose creator deleted their account.
		userId: cText().references(() => user.id, { onDelete: "cascade" }),
		githubInstallationId: cText().references(() => githubInstallation.id, {
			onDelete: "set null",
		}),
		status: repositoryStatusEnum().notNull().default(RepositoryStatus.ACTIVE),
		syncEnabled: boolean().notNull().default(true),
		lastSyncAt: timestamp(), // Last successful sync
		// Path of an optional ploy-workspace.yaml relative to the repo root
		// (e.g., "ploy-workspace.yaml"). Null means none was found.
		ployWorkspacePath: text("ploy_workspace_path"),
		// Ploy Git repositories belong to an organization; access is granted by
		// organization membership. Null for GitHub repositories.
		organizationId: cText().references(() => organization.id, {
			onDelete: "cascade",
		}),
		// Hosted repository id, "<organizationId>/<slug>". Ploy Git only.
		storageRepoId: text().unique("repository_storage_repo_id_unique"),
		// GitHub repository mirrored by a Ploy Git repository (GitHub sync).
		storageUpstream: jsonb().$type<StorageUpstream>(),
		storageSyncStatus: storageSyncStatusEnum(),
		storageSyncError: text(),
		storageSyncedAt: timestamp(),
	},
	(table) => [
		index("repository_user_id_idx").on(table.userId),
		index("repository_github_id_idx").on(table.githubId),
		index("repository_full_name_idx").on(table.fullName),
		index("repository_github_installation_id_idx").on(
			table.githubInstallationId,
		),
		index("repository_organization_id_idx").on(table.organizationId),
		check(
			"repository_provider_identity",
			sql`(${table.provider} = 'github' AND ${table.githubId} IS NOT NULL) OR (${table.provider} = 'ploy' AND ${table.storageRepoId} IS NOT NULL AND ${table.organizationId} IS NOT NULL)`,
		),
	],
);

export const storageWebhook = snakeCase.table(
	"storage_webhook",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		repositoryId: cText().references(() => repository.id, {
			onDelete: "cascade",
		}),
		eventType: text().notNull(),
		dedupeKey: text().notNull().unique("storage_webhook_dedupe_key_unique"),
		payload: jsonb().notNull(),
		processed: boolean().notNull().default(false),
		processedAt: timestamp(),
		errorMessage: text(),
	},
	(table) => [
		index("storage_webhook_repository_id_idx").on(table.repositoryId),
		index("storage_webhook_created_at_idx").on(table.createdAt),
	],
);

export const sourceMigration = snakeCase.table(
	"source_migration",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		requestedByUserId: cText().references(() => user.id, {
			onDelete: "set null",
		}),
		kind: sourceMigrationKindEnum().notNull(),
		status: sourceMigrationStatusEnum()
			.notNull()
			.default(SourceMigrationStatus.PENDING),
		fromRepositoryId: cText().references(() => repository.id, {
			onDelete: "set null",
		}),
		toRepositoryId: cText().references(() => repository.id, {
			onDelete: "set null",
		}),
		errorMessage: text(),
		startedAt: timestamp(),
		completedAt: timestamp(),
	},
	(table) => [
		index("source_migration_project_id_idx").on(table.projectId),
		index("source_migration_status_created_at_idx").on(
			table.status,
			table.createdAt,
		),
	],
);

/**
 * A `ploy.yaml` file detected in a connected repository that has not yet
 * been turned into a deployable project. Created by the GitHub webhook
 * handler on push when a new ploy.yaml appears, and surfaced in the UI as
 * a "new project detected" banner. Dismissed entries do not re-appear.
 */
export const repositoryPendingProject = snakeCase.table(
	"repository_pending_project",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		repositoryId: cText()
			.notNull()
			.references(() => repository.id, { onDelete: "cascade" }),
		ployConfigPath: text("ploy_config_path").notNull(),
		defaultName: text("default_name").notNull(),
		dismissed: boolean().notNull().default(false),
	},
	(table) => [
		index("repo_pending_project_repository_id_idx").on(table.repositoryId),
		uniqueIndex("repo_pending_project_repo_config_unq").on(
			table.repositoryId,
			table.ployConfigPath,
		),
	],
);

export const deployment = snakeCase.table(
	"deployment",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		commitSha: text().notNull(),
		commitMessage: text(),
		branch: text().notNull().default("main"),
		sanitizedBranch: text().notNull().default("main"),
		prNumber: integer(),
		status: deploymentStatusEnum().notNull().default(DeploymentStatus.PENDING),
		errorMessage: text(),
		filesProcessed: integer().notNull().default(0),
		uploadedFiles: integer().notNull().default(0),
		baseUrl: text(),
		url: text().notNull(),
		startedAt: timestamp(),
		completedAt: timestamp(),
		githubDeploymentId: bigint({ mode: "number" }),
		uploadDirSize: bigint({ mode: "number" }),
		clearCache: boolean().notNull().default(false),
		sourceVerified: boolean().notNull().default(false),
		skewProtection: boolean().notNull().default(true),
		// File Storage get() returns a string body for deployments built before
		// binary support; the migration sets it on every older deployment.
		fsStringBody: boolean().notNull().default(false),
	},
	(table) => [
		index("deployment_project_id_idx").on(table.projectId),
		index("deployment_commit_sha_idx").on(table.commitSha),
		index("deployment_branch_idx").on(table.branch),
		index("deployment_sanitized_branch_idx").on(table.sanitizedBranch),
		index("deployment_pr_number_idx").on(table.prNumber),
		index("deployment_status_created_at_idx").on(table.status, table.createdAt),
		index("deployment_created_at_idx").on(table.createdAt),
		index("deployment_url_idx").on(table.url),
	],
);

export const githubWebhook = snakeCase.table(
	"github_webhook",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		githubId: text().notNull(), // GitHub webhook ID
		repositoryId: cText()
			.notNull()
			.references(() => repository.id, { onDelete: "cascade" }),
		eventType: text().notNull(), // GitHub event type (push, pull_request, etc.)
		action: text(), // Specific action within event type
		deliveryId: text().notNull().unique("github_webhook_deliveryId_unique"), // GitHub delivery ID for deduplication
		signature: text().notNull(), // GitHub webhook signature
		payload: jsonb().notNull(), // Full webhook payload
		processed: boolean().notNull().default(false), // Whether webhook was processed
		processedAt: timestamp(), // When webhook was processed
		errorMessage: text(), // Error message if processing failed
	},
	(table) => [
		index("github_webhook_repository_id_idx").on(table.repositoryId),
		index("github_webhook_event_type_idx").on(table.eventType),
		index("github_webhook_delivery_id_idx").on(table.deliveryId),
		index("github_webhook_processed_idx").on(table.processed),
	],
);

export const installation = snakeCase.table("installation", {
	id: cText().primaryKey().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	uuid: text().notNull().unique(),
	type: text().notNull(), // e.g., "self-host", "cloud"
});

export const githubInstallation = snakeCase.table(
	"github_installation",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		githubInstallationId: integer()
			.notNull()
			.unique("github_installation_githubInstallationId_unique"),
		// Who installed the app; null until that is known.
		userId: cText().references(() => user.id, { onDelete: "cascade" }),
		githubAccountId: text().notNull(),
		githubAccountLogin: text().notNull(),
		appId: integer(),
		appSlug: text(),
		targetType: text(),
		permissions: jsonb(),
		events: jsonb(),
		suspendedAt: timestamp(),
		deleted: boolean().notNull().default(false),
	},
	(table) => [
		index("github_installation_user_id_idx").on(table.userId),
		index("github_installation_github_id_idx").on(table.githubInstallationId),
	],
);

export const deployButtonAttempt = snakeCase.table(
	"deploy_button_attempt",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		expiresAt: timestamp().notNull(),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		repositoryId: cText().references(() => repository.id, {
			onDelete: "set null",
		}),
		projectId: cText().references(() => project.id, {
			onDelete: "set null",
		}),
		deploymentId: cText().references(() => deployment.id, {
			onDelete: "set null",
		}),
		sourceOwner: text().notNull(),
		sourceRepository: text().notNull(),
		sourceRef: text().notNull(),
		ployConfigPath: text().notNull(),
		targetOwner: text().notNull(),
		targetAccountId: integer().notNull(),
		targetRepository: text().notNull(),
		projectName: text().notNull(),
		visibility: projectVisibilityEnum().notNull(),
		environmentKeys: jsonb().$type<string[]>().notNull(),
		environmentDescription: text(),
		environmentLink: text(),
		status: text()
			.$type<
				| "creating_repository"
				| "awaiting_installation"
				| "ready"
				| "deploying"
				| "completed"
				| "failed"
			>()
			.notNull(),
	},
	(table) => [
		index("deploy_button_attempt_user_id_idx").on(table.userId),
		index("deploy_button_attempt_repository_id_idx").on(table.repositoryId),
		index("deploy_button_attempt_expires_at_idx").on(table.expiresAt),
	],
);

export const buildLog = snakeCase.table(
	"build_log",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FK: high-volume log table. Deleting a deployment must not fan out
		// into a cascade over this table, so the id is kept as a plain
		// (possibly dangling) reference and pruned by the retention job.
		deploymentId: cText().notNull(),
		level: buildLogLevelEnum().notNull().default(BuildLogLevel.INFO),
		message: jsonb().notNull(),
		command: text(),
	},
	(table) => [
		// Serves every build log read: one deployment's entries in id order. Ids
		// come from a single builder process, so id order is emission order.
		index("build_log_deployment_id_id_idx").on(table.deploymentId, table.id),
		index("build_log_created_at_idx").on(table.createdAt),
	],
);

// A deployment's database work (Ploy Auth schema and, on the production branch,
// customer migrations) handed from the builder to the isolated migrator. The
// migrator derives everything else from the deployment and reads migration SQL
// from the repository at the deployment's commit, never from build output.
export const deploymentMigration = snakeCase.table(
	"deployment_migration",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		deploymentId: cText()
			.notNull()
			.references(() => deployment.id, { onDelete: "cascade" }),
		status: deploymentMigrationStatusEnum()
			.notNull()
			.default(DeploymentMigrationStatus.PENDING),
		applyMigrations: boolean().notNull(),
		// sha256 per migration file the build produced, keyed by path relative to
		// the migrations directory. Only compared against the repository to warn
		// about files the build generated or changed; never executed.
		artifactChecksums: jsonb().$type<Record<string, string>>(),
		// The migrator's build log lines, in order. The builder relays them into the
		// build log while it waits, so every build_log id for a deployment comes
		// from the one builder process and id order is emission order; ids minted
		// by another pod depend on its clock and could sort before the builder's.
		logs: jsonb()
			.$type<{ level: BuildLogLevel; message: string; command?: string }[]>()
			.notNull()
			.default(sql`'[]'::jsonb`),
		error: text(),
		attempts: integer().notNull().default(0),
		leaseOwner: text(),
		leaseExpiresAt: timestamp(),
		startedAt: timestamp(),
		completedAt: timestamp(),
	},
	(table) => [
		unique("deployment_migration_deployment_unique").on(table.deploymentId),
		index("deployment_migration_status_idx").on(table.status),
	],
);

// Append-only record of every customer migration Ploy applied.
export const databaseMigrationAudit = snakeCase.table(
	"database_migration_audit",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		// Plain references: the audit outlives deployments and databases.
		deploymentId: cText().notNull(),
		databaseId: cText().notNull(),
		bindingName: text().notNull(),
		commitSha: text(),
		filename: text().notNull(),
		checksum: text().notNull(),
		source: text().notNull(),
	},
	(table) => [
		index("database_migration_audit_project_id_idx").on(table.projectId),
		index("database_migration_audit_database_id_idx").on(table.databaseId),
	],
);

export const inviteCode = snakeCase.table(
	"invite_code",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		code: text().notNull().unique(),
		description: text(),
	},
	(table) => [index("invite_code_code_idx").on(table.code)],
);

export const inviteCodeUsage = snakeCase.table(
	"invite_code_usage",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		inviteCodeId: cText()
			.notNull()
			.references(() => inviteCode.id, { onDelete: "cascade" }),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		usedAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		index("invite_code_usage_invite_code_id_idx").on(table.inviteCodeId),
		index("invite_code_usage_user_id_idx").on(table.userId),
	],
);

export const organizationInvitation = snakeCase.table(
	"organization_invitation",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		email: text().notNull(),
		role: organizationRoleEnum().notNull().default(OrganizationRole.DEVELOPER),
		token: text().notNull().unique(),
		invitedById: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		status: invitationStatusEnum().notNull().default(InvitationStatus.PENDING),
		expiresAt: timestamp().notNull(),
		acceptedAt: timestamp(),
		acceptedByUserId: cText().references(() => user.id, {
			onDelete: "set null",
		}),
	},
	(table) => [
		index("organization_invitation_org_id_idx").on(table.organizationId),
		index("organization_invitation_email_idx").on(table.email),
		index("organization_invitation_token_idx").on(table.token),
		index("organization_invitation_status_idx").on(table.status),
	],
);

export const liveLog = snakeCase.table(
	"live_log",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FK: high-volume log table. See build_log.
		deploymentId: cText().notNull(),
		// Empty if the row has a `sequence`.
		requestUrl: text().notNull(),
		level: liveLogLevelEnum().notNull().default(LiveLogLevel.LOG),
		kind: liveLogKindEnum().notNull().default(LiveLogKind.STANDARD),
		message: jsonb().notNull(),
		metadata: jsonb(),
		timestamp: timestamp().notNull().defaultNow(),
		// Ingest watermark: set by the queue processor when the row lands in
		// Postgres. Insert-ordered, unlike `timestamp`/`createdAt`, which are
		// client-supplied and can arrive late. Null if the row has a `sequence`:
		// its errors are counted when it is stored.
		processedAt: timestamp(),
		// Billing watermark. Kept separate from `processedAt` so that "ingested"
		// and "billed" cannot be confused for one another.
		billedAt: timestamp(),
		price: text(),
		traceId: text(),
		// Set only if request logs of the project were off when the row was
		// stored. All its times are the full hour then; this keeps the order.
		sequence: bigint({ mode: "number" }),
	},
	(table) => [
		index("live_log_deployment_id_timestamp_idx").on(
			table.deploymentId,
			table.timestamp,
		),
		// A global created_at index can make retention scan other plans' logs.
		index("live_log_deployment_id_created_at_idx").on(
			table.deploymentId,
			table.createdAt,
		),
		index("live_log_timestamp_idx").on(table.timestamp),
		index("live_log_processed_at_idx").on(table.processedAt),
		index("live_log_billed_at_idx").on(table.billedAt),
		index("live_log_unbilled_created_at_idx")
			.on(table.createdAt)
			.where(sql`${table.billedAt} is null`),
		index("live_log_trace_id_idx").on(table.traceId),
	],
);

// The last `live_log.sequence` of each deployment that has one.
export const liveLogSequence = snakeCase.table("live_log_sequence", {
	// No FK: log retention removes the rows of deleted deployments.
	deploymentId: cText().primaryKey(),
	last: bigint({ mode: "number" }).notNull(),
	// The lowest one. Lines from before request logs were turned off get
	// negative ones, from the newest to the oldest.
	first: bigint({ mode: "number" }).notNull().default(0),
});

export const requestLog = snakeCase.table(
	"request_log",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FK: high-volume log table. See build_log.
		deploymentId: cText().notNull(),
		method: text().notNull(),
		path: text().notNull(),
		url: text().notNull(),
		headers: jsonb().notNull(),
		statusCode: integer(),
		clientIp: text(),
		wallTime: real(),
		cpuTime: real(),
		outcome: text(),
		timestamp: timestamp().notNull().defaultNow(),
		// Ingest watermark: set by the queue processor when the row lands in
		// Postgres. Insert-ordered, unlike `timestamp`/`createdAt`, which are
		// client-supplied and can arrive late. The analytics aggregator uses this
		// to find rows it has not seen yet.
		processedAt: timestamp(),
		// Billing watermark. Kept separate from `processedAt` so that "ingested"
		// and "billed" cannot be confused for one another.
		billedAt: timestamp(),
		// Analytics fields
		responseContentType: text(),
		origin: text(),
		requestSize: integer(),
		responseSize: integer(),
		visitorHash: text(),
		// Bot/browser classification, computed once at ingest from the user-agent
		// header. Precomputed because the aggregate query would otherwise run two
		// non-indexable regexes against the headers jsonb for every row.
		isBrowser: boolean().notNull().default(false),
		traceId: text(),
		requestId: text(),
		// Handler pod that served the request, for per-pod load analysis.
		handlerPod: text(),
		// Deployment that invoked this request through a service binding; null
		// for requests that arrived from outside the platform.
		callerDeploymentId: cText(),
		// Background job that invoked this request (cron, queue, timer); null
		// for client requests and service-binding calls.
		trigger: text().$type<WorkerJobKind>(),
	},
	(table) => [
		index("request_log_deployment_id_timestamp_idx").on(
			table.deploymentId,
			table.timestamp,
		),
		index("request_log_processed_at_idx").on(table.processedAt),
		index("request_log_billed_at_idx").on(table.billedAt),
		index("request_log_unbilled_created_at_idx")
			.on(table.createdAt)
			.where(sql`${table.billedAt} is null`),
		// The request log views order by timestamp across a project's deployments
		// and stop at the first page; without this index they read and sort every
		// matching row (17 s for a busy organization's last day).
		index("request_log_timestamp_deployment_idx").on(
			table.timestamp,
			table.deploymentId,
		),
		index("request_log_trace_id_idx").on(table.traceId),
	],
);

// Separate index for new traffic: avoids building an index on historical request_log rows.
export const requestLogCorrelation = snakeCase.table(
	"request_log_correlation",
	{
		requestId: text().primaryKey(),
		requestLogId: cText().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
);

// Counted requests (docs/request-counters.md). These tables must not tell when
// a single request happened, so they hold full hours only: no created_at, no
// billed_at and no shortid, which contains the time of its creation.
const requestCounts = () => ({
	requests: bigint({ mode: "bigint" }).notNull(),
	cpuTimeNs: bigint({ mode: "bigint" }).notNull(),
	requestBytes: bigint({ mode: "bigint" }).notNull(),
	responseBytes: bigint({ mode: "bigint" }).notNull(),
	informationalResponses: bigint({ mode: "bigint" }).notNull(),
	successResponses: bigint({ mode: "bigint" }).notNull(),
	redirectResponses: bigint({ mode: "bigint" }).notNull(),
	clientErrorResponses: bigint({ mode: "bigint" }).notNull(),
	serverErrorResponses: bigint({ mode: "bigint" }).notNull(),
	otherResponses: bigint({ mode: "bigint" }).notNull(),
	// Failed requests by category; not billed.
	platformDependencyFailures: bigint({ mode: "bigint" }).notNull().default(0n),
	platformRuntimeFailures: bigint({ mode: "bigint" }).notNull().default(0n),
	applicationInputFailures: bigint({ mode: "bigint" }).notNull().default(0n),
	applicationExceptionFailures: bigint({ mode: "bigint" })
		.notNull()
		.default(0n),
	applicationResponseFailures: bigint({ mode: "bigint" }).notNull().default(0n),
	unknownFailures: bigint({ mode: "bigint" }).notNull().default(0n),
});

// What still has to be billed. A row is written once, never added to, and
// deleted in the transaction that bills it.
export const requestCounterBatch = snakeCase.table("request_counter_batch", {
	id: uuid().primaryKey().defaultRandom(),
	// No FKs: the row has to outlive its deployment until it is billed.
	deploymentId: cText().notNull(),
	// Who pays if the deployment is gone by then.
	organizationId: cText().notNull(),
	periodStart: timestamp().notNull(),
	kind: text().$type<WorkerInvocationKind>().notNull(),
	...requestCounts(),
});

// Redis batches that are stored in request_counter_batch but may still exist
// in Redis, so that a repeated one is recognised.
export const requestCounterDrain = snakeCase.table("request_counter_drain", {
	id: text().primaryKey(),
});

// Billed counts, for charts only. Nothing is ever billed from here.
export const requestCounterHourly = snakeCase.table(
	"request_counter_hourly",
	{
		deploymentId: cText()
			.notNull()
			.references(() => deployment.id, { onDelete: "cascade" }),
		periodStart: timestamp().notNull(),
		kind: text().$type<WorkerInvocationKind>().notNull(),
		...requestCounts(),
	},
	(table) => [
		primaryKey({
			columns: [table.deploymentId, table.periodStart, table.kind],
		}),
	],
);

export const requestDiagnostic = snakeCase.table(
	"request_diagnostic",
	{
		requestId: text().primaryKey(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp().notNull().defaultNow(),
		timestamp: timestamp().notNull(),
		organizationId: cText(),
		projectId: cText(),
		deploymentId: cText(),
		statusCode: integer(),
		edgeObserved: boolean().notNull().default(false),
		failed: boolean().notNull().default(false),
		attribution: jsonb().$type<RequestAttribution>().notNull(),
	},
	(table) => [
		index("request_diagnostic_timestamp_idx").on(table.timestamp),
		index("request_diagnostic_project_timestamp_idx").on(
			table.projectId,
			table.timestamp,
		),
		index("request_diagnostic_org_timestamp_idx").on(
			table.organizationId,
			table.timestamp,
		),
	],
);
export const requestDiagnosticEvent = snakeCase.table(
	"request_diagnostic_event",
	{
		id: text().primaryKey(),
		requestId: text().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		event: jsonb().$type<DiagnosticEvent>().notNull(),
	},
	(table) => [
		index("request_diagnostic_event_request_idx").on(table.requestId),
		index("request_diagnostic_event_created_idx").on(table.createdAt),
	],
);
export const diagnosticDeadLetter = snakeCase.table("diagnostic_dead_letter", {
	id: text().primaryKey(),
	createdAt: timestamp().notNull().defaultNow(),
	reason: text().notNull(),
});

export const internalUsageLog = snakeCase.table(
	"internal_usage_log",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FKs: high-volume usage table. Billing filters on organizationId, so
		// that column stays denormalized here rather than being joined in.
		organizationId: cText().notNull(),
		projectId: cText(),
		userId: cText(),
		kind: text().notNull(),
		model: text(),
		inputTokens: integer(),
		outputTokens: integer(),
		price: text(),
		processedAt: timestamp(),
		// Billing watermark. See request_log.billedAt.
		billedAt: timestamp(),
		metadata: jsonb(),
	},
	(table) => [
		index("internal_usage_log_organization_id_idx").on(table.organizationId),
		index("internal_usage_log_processed_at_idx").on(table.processedAt),
		index("internal_usage_log_billed_at_idx").on(table.billedAt),
		index("internal_usage_log_unbilled_created_at_idx")
			.on(table.createdAt)
			.where(sql`${table.billedAt} is null`),
		index("internal_usage_log_kind_idx").on(table.kind),
	],
);

export const customDomain = snakeCase.table(
	"custom_domain",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		domain: text().notNull().unique(),
		// Null for redirect-only domains, which never serve a deployment.
		branch: text(),
		// Absolute http(s) URL. Null means this domain serves `branch`.
		redirectTo: text(),
		verified: boolean().notNull().default(false),
		verifiedAt: timestamp(),
	},
	(table) => [
		index("custom_domain_project_id_idx").on(table.projectId),
		index("custom_domain_domain_idx").on(table.domain),
		// A domain either serves a branch or redirects — never both, never neither.
		check(
			"custom_domain_branch_or_redirect",
			sql`(${table.branch} IS NOT NULL) != (${table.redirectTo} IS NOT NULL)`,
		),
	],
);

// Certificates Caddy issued, mirrored into Google Certificate Manager so the
// Gateway load balancer can serve them. Keyed by hostname without foreign keys:
// GCP resources must still be cleaned up after the owning domain row is gone.
export const edgeCertificate = snakeCase.table(
	"edge_certificate",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		hostname: text().notNull().unique(),
		state: edgeCertificateStateEnum()
			.notNull()
			.default(EdgeCertificateState.WAITING_DNS),
		dnsPointsToEdge: boolean().notNull().default(false),
		dnsCheckedAt: timestamp(),
		nextDnsCheckAt: timestamp(),
		dnsFailures: integer().notNull().default(0),
		lastSweptAt: timestamp(),
		storageKey: text(),
		storageGeneration: text(),
		fingerprintSha256: text(),
		notAfter: timestamp(),
		gcpCertificateName: text(),
		gcpMapEntryName: text(),
		lastSyncedAt: timestamp(),
		lastError: text(),
		removalRequestedAt: timestamp(),
	},
	(table) => [
		index("edge_certificate_next_dns_check_at_idx").on(table.nextDnsCheckAt),
		index("edge_certificate_state_idx").on(table.state),
	],
);

export const githubPrComment = snakeCase.table(
	"github_pr_comment",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		deploymentId: cText()
			.notNull()
			.references(() => deployment.id, { onDelete: "cascade" }),
		repositoryId: cText()
			.notNull()
			.references(() => repository.id, { onDelete: "cascade" }),
		prNumber: integer().notNull(),
		commentId: bigint({ mode: "number" }).notNull(),
		branch: text().notNull(),
		commitSha: text().notNull(),
	},
	(table) => [
		index("github_pr_comment_deployment_id_idx").on(table.deploymentId),
		index("github_pr_comment_repository_id_idx").on(table.repositoryId),
		index("github_pr_comment_pr_number_idx").on(table.prNumber),
		index("github_pr_comment_branch_idx").on(table.branch),
		// One consolidated comment per PR branch. This is what keeps concurrent
		// deployments from posting duplicate comments; previously the only guard
		// was a session-level advisory lock taken on a pooled connection, which
		// could not reliably be released.
		unique("github_pr_comment_repo_pr_branch_unique").on(
			table.repositoryId,
			table.prNumber,
			table.branch,
		),
	],
);

export const environmentVariable = snakeCase.table(
	"environment_variable",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		key: text().notNull(),
		value: encryptedText(
			secretEncryptionContexts.environmentVariableValue,
		).notNull(),
		kind: environmentVariableKindEnum()
			.notNull()
			.default(EnvironmentVariableKind.PLAINTEXT),
	},
	(table) => [index("environment_variable_project_id_idx").on(table.projectId)],
);

export const database = snakeCase.table(
	"database",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		region: text().notNull().default("us-central1"),
		tursoCloudId: text()
			.notNull()
			.unique("database_tursoCloudId_unique")
			.$defaultFn(lowercaseId),
		// Set once a delete starts; placement resolution refuses the database so
		// nothing recreates its storage while it is dropped.
		deletingAt: timestamp(),
	},
	(table) => [
		index("database_organization_id_idx").on(table.organizationId),
		index("database_org_name_idx").on(table.organizationId, table.name),
	],
);

export const storageGroup = snakeCase.table(
	"storage_group",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		backend: storageBackendEnum().notNull(),
		name: text().notNull(),
		region: text().notNull().default("us-central1"),
	},
	(table) => [
		unique("storage_group_name_unique").on(table.name),
		index("storage_group_backend_idx").on(table.backend),
		index("storage_group_region_idx").on(table.region),
	],
);

export const storageGroupReplica = snakeCase.table(
	"storage_group_replica",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		storageGroupId: cText()
			.notNull()
			.references(() => storageGroup.id, { onDelete: "cascade" }),
		role: storageGroupReplicaRoleEnum().notNull(),
		httpUrl: text(),
		adminUrl: text(),
		grpcUrl: text(),
	},
	(table) => [
		index("storage_group_replica_group_id_idx").on(table.storageGroupId),
		index("storage_group_replica_role_idx").on(table.role),
	],
);

export const databasePlacement = snakeCase.table(
	"database_placement",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		databaseId: cText()
			.notNull()
			.references(() => database.id, { onDelete: "cascade" }),
		storageGroupId: cText()
			.notNull()
			.references(() => storageGroup.id, { onDelete: "cascade" }),
		namespace: text().notNull(),
	},
	(table) => [
		unique("database_placement_database_id_unique").on(table.databaseId),
		unique("database_placement_group_namespace_unique").on(
			table.storageGroupId,
			table.namespace,
		),
		index("database_placement_storage_group_id_idx").on(table.storageGroupId),
		index("database_placement_namespace_idx").on(table.namespace),
	],
);

export const projectDatabaseBinding = snakeCase.table(
	"project_database_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		databaseId: cText()
			.notNull()
			.references(() => database.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
	},
	(table) => [
		index("project_database_binding_project_id_idx").on(table.projectId),
		index("project_database_binding_database_id_idx").on(table.databaseId),
		index("project_database_binding_project_binding_idx").on(
			table.projectId,
			table.bindingName,
		),
	],
);

export const dbUsageLog = snakeCase.table(
	"db_usage_log",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FKs: high-volume usage table. Billing and retention both filter on
		// organizationId, so it stays denormalized here.
		organizationId: cText().notNull(),
		databaseId: cText().notNull(),
		rowsRead: integer().notNull().default(0),
		rowsWritten: integer().notNull().default(0),
		price: text(),
		processedAt: timestamp(),
		// Billing watermark. See request_log.billedAt.
		billedAt: timestamp(),
		insightsProcessedAt: timestamp(),
		metadata: jsonb(),
	},
	(table) => [
		// Retention deletes one plan's expired rows by organization and age. A
		// created_at-only scan walks every retained Enterprise row first.
		index("db_usage_log_organization_id_created_at_idx").on(
			table.organizationId,
			table.createdAt,
		),
		index("db_usage_log_billed_at_idx").on(table.billedAt),
		index("db_usage_log_unbilled_created_at_idx")
			.on(table.createdAt)
			.where(sql`${table.billedAt} is null`),
		index("db_usage_log_insights_processed_at_idx").on(
			table.insightsProcessedAt,
		),
	],
);

// Query insights aggregates for analytics dashboard
export const queryInsightsAggregate = snakeCase.table(
	"query_insights_aggregate",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FK: high-volume insights table.
		databaseId: cText().notNull(),
		queryHash: text().notNull(),
		queryText: text().notNull(),
		queryType: text().notNull(),
		periodStart: timestamp().notNull(),
		periodType: text().notNull(),
		totalCalls: integer().notNull().default(0),
		totalDurationMs: real().notNull().default(0),
		avgDurationMs: real().notNull().default(0),
		maxDurationMs: real().notNull().default(0),
		totalRowsRead: integer().notNull().default(0),
		totalRowsWritten: integer().notNull().default(0),
	},
	(table) => [
		index("query_insights_agg_db_idx").on(table.databaseId),
		index("query_insights_agg_period_idx").on(table.periodStart),
		index("query_insights_agg_db_period_type_idx").on(
			table.databaseId,
			table.periodType,
			table.periodStart,
		),
		index("query_insights_agg_db_hash_period_idx").on(
			table.databaseId,
			table.queryHash,
			table.periodType,
			table.periodStart,
		),
	],
);

// Query plan samples for detailed query analysis (rate-limited: 5 samples/min/query)
export const queryPlanSample = snakeCase.table(
	"query_plan_sample",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FK: high-volume insights table.
		databaseId: cText().notNull(),
		queryHash: text().notNull(),
		queryText: text().notNull(),
		queryType: text().notNull(),
		queryPlan: text().notNull(),
		durationMs: real().notNull(),
		rowsRead: integer().notNull().default(0),
		rowsWritten: integer().notNull().default(0),
	},
	(table) => [
		index("query_plan_sample_db_idx").on(table.databaseId),
		index("query_plan_sample_db_hash_idx").on(
			table.databaseId,
			table.queryHash,
		),
		index("query_plan_sample_created_at_idx").on(table.createdAt),
	],
);

// Queue resource (organization-scoped)
export const queue = snakeCase.table(
	"queue",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		maxAttempts: integer().notNull().default(3),
		visibilityTimeoutSeconds: integer().notNull().default(30),
	},
	(table) => [
		index("queue_organization_id_idx").on(table.organizationId),
		index("queue_org_name_idx").on(table.organizationId, table.name),
	],
);

// Workflow resource (organization-scoped)
export const workflow = snakeCase.table(
	"workflow",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		// User-configurable timeout for workflow execution (in seconds).
		// NULL means use the platform default (600s / 10 minutes).
		timeoutS: integer(),
		// User-configurable timeout for each step (in seconds).
		// NULL means use the platform default (120s / 2 minutes).
		stepTimeoutS: integer(),
	},
	(table) => [
		index("workflow_organization_id_idx").on(table.organizationId),
		index("workflow_org_name_idx").on(table.organizationId, table.name),
	],
);

// Project queue binding
export const projectQueueBinding = snakeCase.table(
	"project_queue_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		queueId: cText()
			.notNull()
			.references(() => queue.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
	},
	(table) => [
		index("project_queue_binding_project_id_idx").on(table.projectId),
		index("project_queue_binding_queue_id_idx").on(table.queueId),
		index("project_queue_binding_project_binding_idx").on(
			table.projectId,
			table.bindingName,
		),
	],
);

// Project workflow binding
export const projectWorkflowBinding = snakeCase.table(
	"project_workflow_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		workflowId: cText()
			.notNull()
			.references(() => workflow.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
	},
	(table) => [
		index("project_workflow_binding_project_id_idx").on(table.projectId),
		index("project_workflow_binding_workflow_id_idx").on(table.workflowId),
		index("project_workflow_binding_project_binding_idx").on(
			table.projectId,
			table.bindingName,
		),
	],
);

// Cache resource (organization-scoped)
export const cache = snakeCase.table(
	"cache",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("cache_organization_id_idx").on(table.organizationId),
		index("cache_org_name_idx").on(table.organizationId, table.name),
	],
);

// Project cache binding
export const projectCacheBinding = snakeCase.table(
	"project_cache_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		cacheId: cText()
			.notNull()
			.references(() => cache.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
	},
	(table) => [
		index("project_cache_binding_project_id_idx").on(table.projectId),
		index("project_cache_binding_cache_id_idx").on(table.cacheId),
		index("project_cache_binding_project_binding_idx").on(
			table.projectId,
			table.bindingName,
		),
	],
);

// State resource (organization-scoped) - durable key-value store backed by SQLite
export const state = snakeCase.table(
	"state",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		// Set with the first entry that a project with request logs off lets
		// expire: such entries are deleted, as their end tells when they were set.
		clearExpired: boolean().notNull().default(false),
	},
	(table) => [
		index("state_organization_id_idx").on(table.organizationId),
		index("state_org_name_idx").on(table.organizationId, table.name),
	],
);

// Project state binding
export const projectStateBinding = snakeCase.table(
	"project_state_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		stateId: cText()
			.notNull()
			.references(() => state.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
	},
	(table) => [
		index("project_state_binding_project_id_idx").on(table.projectId),
		index("project_state_binding_state_id_idx").on(table.stateId),
		index("project_state_binding_project_binding_idx").on(
			table.projectId,
			table.bindingName,
		),
	],
);

// Sandbox instance (organization-scoped) - a long-lived container managed by
// apps/sandbox. Created on demand by env.<binding>.get(externalId).
export const sandbox = snakeCase.table(
	"sandbox",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		// User-supplied identifier passed to env.<binding>.get(externalId)
		externalId: text().notNull(),
		status: sandboxStatusEnum().notNull().default(SandboxStatus.PROVISIONING),
		// Runtime container handle (null while stopped/sleeping)
		containerId: text(),
		// Named volume backing the sandbox filesystem; survives stop for resume
		volumeName: text().notNull(),
		image: text().notNull(),
		launchPolicyKey: text(),
		protectedLease: jsonb().$type<Record<string, unknown>>(),
		creationAttempt: jsonb().$type<SandboxCreationAttempt>(),
		// Why a sandbox became destroyed without an explicit destroy (e.g. its
		// provider machine expired); null for explicit destroys and live rows.
		destroyedReason: text(),
		sleepAfterS: integer().notNull().default(600),
		keepAlive: boolean().notNull().default(false),
		lastActiveAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		index("sandbox_organization_id_idx").on(table.organizationId),
		index("sandbox_project_id_idx").on(table.projectId),
		uniqueIndex("sandbox_project_external_idx").on(
			table.projectId,
			table.externalId,
		),
	],
);

// Project sandbox binding - exposes a sandbox namespace as env.<bindingName>
export const projectSandboxBinding = snakeCase.table(
	"project_sandbox_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
	},
	(table) => [
		index("project_sandbox_binding_project_id_idx").on(table.projectId),
		index("project_sandbox_binding_project_binding_idx").on(
			table.projectId,
			table.bindingName,
		),
	],
);

// Project service binding - exposes another project's deployment in the same
// organization as env.<bindingName>. Requests are routed internally by the
// handler; they never leave the private network.
export const projectServiceBinding = snakeCase.table(
	"project_service_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// The project that declared the binding in its ploy.yaml.
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		// The project whose deployment the binding invokes.
		targetProjectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
		// Branch whose latest successful deployment is invoked. Null targets the
		// target project's production (default branch) deployment.
		targetBranch: text(),
	},
	(table) => [
		index("project_service_binding_project_id_idx").on(table.projectId),
		index("project_service_binding_target_project_id_idx").on(
			table.targetProjectId,
		),
		index("project_service_binding_project_binding_idx").on(
			table.projectId,
			table.bindingName,
		),
	],
);

// File storage resource (organization-scoped) - S3/R2-like file storage
export const fileStorage = snakeCase.table(
	"file_storage",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		// Part of every signed URL; incrementing it revokes the storage's URLs.
		signingVersion: integer().notNull().default(0),
	},
	(table) => [
		index("file_storage_organization_id_idx").on(table.organizationId),
		index("file_storage_org_name_idx").on(table.organizationId, table.name),
	],
);

// Project file storage binding
export const projectFileStorageBinding = snakeCase.table(
	"project_file_storage_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		fileStorageId: cText()
			.notNull()
			.references(() => fileStorage.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
		// Largest object this binding accepts, from ploy.yaml; null is the default.
		maxObjectSize: bigint({ mode: "number" }),
	},
	(table) => [
		index("project_file_storage_binding_project_id_idx").on(table.projectId),
		index("project_file_storage_binding_fs_id_idx").on(table.fileStorageId),
		index("project_file_storage_binding_project_binding_idx").on(
			table.projectId,
			table.bindingName,
		),
	],
);

// Project auth binding - stores auth configuration per project for Ploy Auth
export const projectAuthBinding = snakeCase.table(
	"project_auth_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		databaseId: cText()
			.notNull()
			.references(() => database.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
		jwtSecret: encryptedText(
			secretEncryptionContexts.projectAuthJwtSecret,
		).notNull(), // Per-project secret for signing JWTs
		// Existing bindings remain usable; new provisioning explicitly starts false.
		schemaReady: boolean().notNull().default(true),
		previewsEnabled: boolean().notNull().default(true),
		// Auth settings
		// Seconds a native (token transport) access token is valid
		accessTokenExpiry: integer().notNull().default(3600),
		refreshTokenExpiry: integer().notNull().default(2592000), // 30 days in seconds
		allowSignups: boolean().notNull().default(true), // Allow new user registrations
		requireEmailVerification: boolean().notNull().default(true), // Require email verification
		requireName: boolean().notNull().default(false), // Require name during signup
		// Shown to the app's users instead of the project name; null shows that.
		displayName: text(),
		// Accept sign-up addresses like name+tag@example.com.
		allowPlusAddresses: boolean().notNull().default(false),
		// Refuse sign-ups from the platform's blocked registration domains.
		blockDisposableEmails: boolean().notNull().default(true),
		// Refuse sign-ups from client IPs AbuseIPDB scores as abusive.
		blockAbusiveIps: boolean().notNull().default(true),
		// The project's own blocked sign-up domains, subdomains included.
		blockedEmailDomains: text().array().notNull().default([]),
		// Addresses and @domains that skip sign-up screening.
		allowedSignupEmails: text().array().notNull().default([]),
		passwordEnabled: boolean().notNull().default(true),
		passkeyEnabled: boolean().notNull().default(false),
		magicLinkEnabled: boolean().notNull().default(false),
		emailCodeEnabled: boolean().notNull().default(false),
		sessionExpiry: integer().notNull().default(604800),
		// Call the deployment's `auth` hooks on sign-up, sign-in and other events.
		hooksEnabled: boolean().notNull().default(false),
		// Extend a used session once its expiry is this old; 0 never extends.
		sessionUpdateAge: integer().notNull().default(86400),
		// Absolute cap in seconds after sign-in; null allows the platform maximum.
		sessionMaxLifetime: integer(),
		// Seconds /me may serve from a signed cookie; 0 disables the cache.
		sessionCookieCacheMaxAge: integer().notNull().default(0),
		// Parent domain shared by the session cookie; null keeps it host-only.
		cookieDomain: text(),
		// Sender for auth emails; null sends from the org's ploy.email domain.
		emailDomainId: cText().references(() => emailDomain.id, {
			onDelete: "set null",
		}),
		emailFromLocalPart: text().notNull().default("noreply"),
		emailFromName: text(),
		// Per-email wording overrides; rendered as escaped plain text.
		emailTemplates: jsonb().$type<AuthEmailTemplates>(),
	},
	(table) => [
		index("project_auth_binding_project_id_idx").on(table.projectId),
		index("project_auth_binding_database_id_idx").on(table.databaseId),
		unique("project_auth_binding_project_unique").on(table.projectId),
	],
);

// Admin-managed platform-wide settings, one row per setting key. `enabled` is
// the on/off state; `value` carries the setting's payload when it needs one
// (e.g. the blocked registration domains as a JSON array).
export const systemSetting = snakeCase.table("system_setting", {
	id: text().primaryKey(),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	enabled: boolean().notNull(),
	value: text(),
});

// Social sign-in provider credentials for a project's Ploy Auth
export const projectAuthProvider = snakeCase.table(
	"project_auth_provider",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		authBindingId: cText()
			.notNull()
			.references(() => projectAuthBinding.id, { onDelete: "cascade" }),
		provider: authProviderEnum().notNull(),
		enabled: boolean().notNull().default(false),
		clientId: text().notNull(),
		// For Apple this holds the Sign in with Apple private key (.p8)
		clientSecret: encryptedText(
			secretEncryptionContexts.projectAuthProviderClientSecret,
		).notNull(),
		teamId: text(),
		keyId: text(),
		// Requested in addition to the scopes identity needs
		scopes: text().array().notNull().default([]),
		// Native ID tokens: accepted aud values besides clientId (e.g. the iOS
		// bundle ID), Google's accepted azp values, and whether a nonce is required
		audiences: text().array().notNull().default([]),
		authorizedParties: text().array().notNull().default([]),
		requireNonce: boolean().notNull().default(false),
	},
	(table) => [
		unique("project_auth_provider_binding_provider_unique").on(
			table.authBindingId,
			table.provider,
		),
	],
);

// Queue messages
export const queueMessage = snakeCase.table(
	"queue_message",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// No FKs: high-volume message table.
		queueId: cText().notNull(),
		sourceProjectId: cText(),
		sourceDeploymentId: cText(),
		// Host where the message consumer should run (e.g., "my-project.ploy.dev")
		deploymentHost: text(),
		payload: jsonb().notNull(),
		status: messageStatusEnum().notNull().default(MessageStatus.PENDING),
		visibleAt: timestamp().notNull().defaultNow(),
		attempt: integer().notNull().default(0),
		lastError: text(),
		acknowledgedAt: timestamp(),
		deadLetteredAt: timestamp(),
	},
	(table) => [
		index("queue_message_queue_idx").on(table.queueId),
		index("queue_message_status_visible_idx").on(table.status, table.visibleAt),
		// The broker's claim walks the distinct (queue, project) pairs with
		// pending messages and reads each pair's oldest visible ones.
		index("queue_message_claim_idx").on(
			table.status,
			table.queueId,
			table.sourceProjectId,
			table.visibleAt,
		),
	],
);

// Message delivery tracking

export const nativeOauthCode = snakeCase.table(
	"native_oauth_code",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		codeHash: text().notNull().unique(),
		registrationRevision: integer(),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		clientId: text().notNull(),
		redirectUri: text().notNull(),
		codeChallenge: text().notNull(),
		scope: text().notNull(),
		expiresAt: timestamp().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [index("native_oauth_code_user_id_idx").on(table.userId)],
);

export const nativeOauthGrant = snakeCase.table(
	"native_oauth_grant",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		clientId: text().notNull(),
		scope: text().notNull(),
		registrationRevision: integer(),
		expiresAt: timestamp().notNull(),
		revokedAt: timestamp(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [index("native_oauth_grant_user_id_idx").on(table.userId)],
);

export const nativeOauthCredential = snakeCase.table(
	"native_oauth_credential",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		grantId: cText()
			.notNull()
			.references(() => nativeOauthGrant.id, { onDelete: "cascade" }),
		accessHash: text().notNull().unique(),
		refreshHash: text().notNull().unique(),
		accessExpiresAt: timestamp().notNull(),
		usedAt: timestamp(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [index("native_oauth_credential_grant_id_idx").on(table.grantId)],
);

export const nativeOauthClient = snakeCase.table(
	"native_oauth_client",
	{
		clientId: text().primaryKey(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text().notNull(),
		redirectUris: text().array().notNull(),
		scopes: text().array().notNull(),
		revision: integer().notNull().default(1),
		allowPublicLogin: boolean().notNull().default(false),
		deletedAt: timestamp(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("native_oauth_client_organization_id_idx").on(table.organizationId),
	],
);

export const nativeOauthConsent = snakeCase.table(
	"native_oauth_consent",
	{
		tokenHash: text().primaryKey(),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		clientId: text()
			.notNull()
			.references(() => nativeOauthClient.clientId, { onDelete: "cascade" }),
		registrationRevision: integer().notNull(),
		redirectUri: text().notNull(),
		codeChallenge: text().notNull(),
		scope: text().notNull(),
		state: text().notNull(),
		expiresAt: timestamp().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [index("native_oauth_consent_client_id_idx").on(table.clientId)],
);

// Sign-ins to protected deployments. Only the SHA-256 of a token is stored:
// the code travels in a redirect URL and the session in a host-only cookie.
export const deploymentAccessToken = snakeCase.table(
	"deployment_access_token",
	{
		tokenHash: text().primaryKey(),
		kind: deploymentAccessTokenKindEnum().notNull(),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		userId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		host: text().notNull(),
		expiresAt: timestamp().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		index("deployment_access_token_project_id_idx").on(table.projectId),
		index("deployment_access_token_user_id_idx").on(table.userId),
		index("deployment_access_token_expires_at_idx").on(table.expiresAt),
	],
);

export const aiDelegation = snakeCase.table("ai_delegation", {
	id: cText().primaryKey(),
	projectId: cText()
		.notNull()
		.references(() => project.id, { onDelete: "cascade" }),
	deploymentId: cText().references(() => deployment.id, {
		onDelete: "cascade",
	}),
	tenantId: text().notNull(),
	taskId: text().notNull(),
	expiresAt: timestamp({ withTimezone: true }).notNull(),
	revokedAt: timestamp({ withTimezone: true }),
	createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	requestCount: integer().notNull().default(0),
	rateWindowStart: timestamp({ withTimezone: true }),
	rateWindowCount: integer().notNull().default(0),
});

export const sandboxProjectPolicy = snakeCase.table(
	"sandbox_project_policy",
	{
		projectId: cText()
			.primaryKey()
			.references(() => project.id, { onDelete: "cascade" }),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		provider: text().notNull().default("docker"),
		sourceKind: text().notNull().default("docker-image"),
		image: text(),
		templateName: text(),
		templateSnapshotId: text(),
		provenance: jsonb().$type<Record<string, unknown>>(),
		capabilityProfile: text().notNull().default("isolated"),
		revision: integer().notNull().default(1),
		disabledAt: timestamp(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("sandbox_project_policy_organization_idx").on(table.organizationId),
	],
);

export const sandboxRecipeOperation = snakeCase.table(
	"sandbox_recipe_operation",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "restrict" }),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "restrict" }),
		idempotencyKey: text().notNull(),
		recipeHash: text().notNull(),
		sourceDigest: text().notNull(),
		recipe: jsonb().$type<Record<string, unknown>>().notNull(),
		state: jsonb().$type<Record<string, unknown>>().notNull(),
		phase: text().notNull().default("pending"),
		errorCode: text(),
		leaseOwner: text(),
		leaseUntil: timestamp(),
		expiresAt: timestamp().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		unique("sandbox_recipe_operation_idempotency_unique").on(
			table.organizationId,
			table.projectId,
			table.idempotencyKey,
		),
		index("sandbox_recipe_operation_project_idx").on(table.projectId),
	],
);

/**
 * What a recipe operation of a deleted project may still own at the sandbox
 * provider. Written in the transaction that deletes the operation. It has no
 * foreign keys on purpose: it must outlive the project and its organization.
 */
export const sandboxRecipeLeftover = snakeCase.table(
	"sandbox_recipe_leftover",
	{
		operationId: cText().primaryKey(),
		organizationId: cText().notNull(),
		projectId: cText().notNull(),
		/** Provider billing organization the resources were created under. */
		providerOrg: text(),
		templateName: text(),
		templateSnapshotId: text(),
		templateStatus: text().$type<"kept" | "none" | "unverified">().notNull(),
		builderSandboxId: text(),
		builderStatus: text().$type<"none" | "unverified">().notNull(),
		operationCreatedAt: timestamp().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		check(
			"sandbox_recipe_leftover_status_check",
			sql`${table.templateStatus} IN ('kept', 'none', 'unverified') AND ${table.builderStatus} IN ('none', 'unverified')`,
		),
	],
);

/**
 * Progress of removing a deleted project, shared by every builder. It goes
 * away with the project row.
 */
export const projectCleanup = snakeCase.table(
	"project_cleanup",
	{
		projectId: cText()
			.primaryKey()
			.references(() => project.id, { onDelete: "cascade" }),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		attempts: integer().notNull().default(0),
		nextAttemptAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		claimToken: text(),
		waitingSince: timestamp({ withTimezone: true }),
		storageDeletedAt: timestamp({ withTimezone: true }),
		lastReason: text(),
	},
	(table) => [
		index("project_cleanup_next_attempt_idx").on(table.nextAttemptAt),
	],
);

export const privateProfileConnection = snakeCase.table(
	"private_profile_connection",
	{
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		ownerId: text().notNull(),
		connectionId: text().notNull(),
		version: integer().notNull(),
		revokedThroughVersion: integer().notNull().default(0),
		nextProfileGeneration: integer().notNull().default(1),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		primaryKey({
			columns: [table.projectId, table.ownerId, table.connectionId],
		}),
	],
);
export const privateProtectedProfile = snakeCase.table(
	"private_protected_profile",
	{
		id: text().primaryKey(),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		ownerId: text().notNull(),
		connectionId: text().notNull(),
		version: integer().notNull(),
		generation: integer().notNull(),
		binding: jsonb().$type<Record<string, unknown>>().notNull(),
		ciphertext: text().notNull(),
		files: jsonb().$type<string[]>().notNull(),
		expiresAt: timestamp().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		revokedAt: timestamp(),
	},
	(table) => [
		index("private_profile_connection_idx").on(
			table.projectId,
			table.ownerId,
			table.connectionId,
			table.version,
		),
	],
);
export const sandboxExecutionLease = snakeCase.table(
	"sandbox_execution_lease",
	{
		id: text().primaryKey(),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		ownerId: text().notNull(),
		connectionId: text().notNull(),
		version: integer().notNull(),
		sandboxExternalId: text().notNull(),
		active: boolean().notNull().default(true),
		binding: jsonb().$type<Record<string, unknown>>().notNull(),
		expiresAt: timestamp().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		uniqueIndex("sandbox_lease_active_connection_idx")
			.on(table.projectId, table.ownerId, table.connectionId)
			.where(sql`${table.active} = true`),
		index("sandbox_lease_project_idx").on(table.projectId),
	],
);
export const privateProfileProtectionEvidence = snakeCase.table(
	"private_profile_protection_evidence",
	{
		id: text().primaryKey(),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		sourceHash: text().notNull(),
		provider: text().notNull(),
		templateSnapshotId: text().notNull(),
		observations: jsonb().$type<Record<string, unknown>>().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		index("private_profile_evidence_project_idx").on(
			table.projectId,
			table.sourceHash,
		),
	],
);

export const serviceRepositoryBroker = snakeCase.table(
	"service_repository_broker",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: cText()
			.notNull()
			.unique()
			.references(() => project.id, { onDelete: "cascade" }),
		nativeClientId: text().notNull(),
		nativeClientRevision: integer().notNull(),
		issuer: text().notNull(),
		serviceTokenHash: text().notNull(),
		version: integer().notNull().default(1),
		enabled: boolean().notNull().default(false),
		publishEnabled: boolean().notNull().default(false),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp().notNull().defaultNow(),
	},
);
export const repositoryBrokerGrant = snakeCase.table(
	"repository_broker_grant",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		brokerId: cText()
			.notNull()
			.references(() => serviceRepositoryBroker.id, { onDelete: "cascade" }),
		brokerVersion: integer().notNull(),
		ownerUserId: cText()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		clientId: text().notNull(),
		tenantId: text().notNull(),
		repositoryId: cText().references(() => repository.id, {
			onDelete: "cascade",
		}),
		repositorySnapshot: jsonb().$type<{
			githubId: number;
			installationId: string;
			fullName: string;
		}>(),
		providerRepositoryId: text(),
		permissions: text().array().notNull(),
		version: integer().notNull().default(1),
		status: text().notNull().default("pending"),
		consentHash: text(),
		consentExpiresAt: timestamp().notNull(),
		expiresAt: timestamp().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(t) => [
		index("repository_broker_grant_owner_idx").on(t.brokerId, t.ownerUserId),
		uniqueIndex("repository_broker_grant_active_repo_idx")
			.on(t.brokerId, t.ownerUserId, t.tenantId, t.providerRepositoryId)
			.where(sql`${t.status} = 'active'`),
	],
);
export const repositoryBrokerLease = snakeCase.table(
	"repository_broker_lease",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		brokerId: cText().notNull(),
		grantId: cText().notNull(),
		tenantId: text().notNull(),
		ownerUserId: text().notNull(),
		taskId: text().notNull(),
		taskBindingKey: text().unique(),
		operationKey: text().unique(),
		commandId: text(),
		publicationStatus: text(),
		publicationResult: jsonb().$type<{
			number: number;
			url: string;
			headSha: string;
			base: string;
		}>(),
		status: text().notNull().default("pending"),
		scopeHash: text().notNull(),
		operation: text().notNull(),
		commandHash: text(),
		token: encryptedText(secretEncryptionContexts.repositoryBrokerToken),
		expiresAt: timestamp().notNull(),
		credentialExpiresAt: timestamp(),
		credentialExpiryObserved: boolean().notNull().default(false),
		nextCleanupAt: timestamp().notNull().defaultNow(),
		revokedAt: timestamp(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(t) => [
		index("repository_broker_lease_cleanup_idx")
			.on(t.nextCleanupAt, t.expiresAt)
			.where(sql`${t.revokedAt} IS NULL AND ${t.operation} <> 'bind'`),
		index("repository_broker_lease_task_idx").on(
			t.brokerId,
			t.taskId,
			t.commandId,
		),
		index("repository_broker_lease_grant_idx").on(t.grantId),
	],
);

export interface ProductAnalyticsPropertyRule {
	type: "string" | "number" | "boolean";
	required?: boolean;
	redact?: boolean;
}
export interface ProductAnalyticsEventSchema {
	name: string;
	version: number;
	properties: Record<string, ProductAnalyticsPropertyRule>;
}
export const productAnalyticsConfig = snakeCase.table(
	"product_analytics_config",
	{
		projectId: cText()
			.primaryKey()
			.references(() => project.id, { onDelete: "cascade" }),
		enabled: boolean().notNull().default(false),
		authIdentityEnabled: boolean().notNull().default(false),
		identifiedUsersEnabled: boolean().notNull().default(false),
		correlationEnabled: boolean().notNull().default(false),
		allowedOrigins: jsonb().$type<string[]>().notNull().default([]),
		eventSchemas: jsonb()
			.$type<ProductAnalyticsEventSchema[]>()
			.notNull()
			.default([]),
		monthlyEventLimit: integer().notNull().default(10000),
		retentionDays: integer().notNull().default(30),
		pseudonymSecret: encryptedText(
			secretEncryptionContexts.productAnalyticsPseudonymSecret,
		).notNull(),
		updatedAt: timestamp().notNull().defaultNow(),
	},
	(t) => [
		check(
			"product_analytics_config_limits",
			sql`${t.monthlyEventLimit} BETWEEN 1 AND 50000 AND ${t.retentionDays} BETWEEN 1 AND 30`,
		),
	],
);
export const productAnalyticsKey = snakeCase.table(
	"product_analytics_key",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		projectId: cText()
			.notNull()
			.references(() => productAnalyticsConfig.projectId, {
				onDelete: "cascade",
			}),
		kind: text().$type<"browser" | "server">().notNull(),
		name: text().notNull(),
		keyHash: text().notNull().unique(),
		prefix: text().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		revokedAt: timestamp(),
	},
	(t) => [
		index("product_analytics_key_project_idx").on(t.projectId),
		check(
			"product_analytics_key_kind",
			sql`${t.kind} IN ('browser', 'server')`,
		),
	],
);
export const productAnalyticsEvent = snakeCase.table(
	"product_analytics_event",
	{
		projectId: cText()
			.notNull()
			.references(() => productAnalyticsConfig.projectId, {
				onDelete: "cascade",
			}),
		eventId: text().notNull(),
		name: text().notNull(),
		version: integer().notNull(),
		occurredAt: timestamp().notNull(),
		receivedAt: timestamp().notNull().defaultNow(),
		expiresAt: timestamp().notNull(),
		anonymousId: text().notNull(),
		actorId: text(),
		source: text().$type<"browser" | "server">().notNull(),
		properties: jsonb()
			.$type<Record<string, string | number | boolean | null>>()
			.notNull(),
		dimensions: jsonb().$type<Record<string, string>>().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.eventId] }),
		index("product_analytics_event_project_time_idx").on(
			t.projectId,
			t.occurredAt,
		),
		index("product_analytics_event_expiry_idx").on(t.expiresAt),
	],
);
export const productAnalyticsBudget = snakeCase.table(
	"product_analytics_budget",
	{
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		month: text().notNull(),
		events: integer().notNull().default(0),
	},
	(t) => [primaryKey({ columns: [t.projectId, t.month] })],
);

/**
 * IDs an owner deleted, kept until the deleted row would have expired so a
 * client retry of the same event ID is ignored instead of re-ingested.
 * scope is "product". Holds no payload.
 */
export const productAnalyticsDeletedEvent = snakeCase.table(
	"product_analytics_deleted_event",
	{
		projectId: cText()
			.notNull()
			.references(() => productAnalyticsConfig.projectId, {
				onDelete: "cascade",
			}),
		scope: text().notNull(),
		eventId: text().notNull(),
		deletedAt: timestamp().notNull().defaultNow(),
		expiresAt: timestamp().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.scope, t.eventId] }),
		index("product_analytics_deleted_event_expiry_idx").on(t.expiresAt),
	],
);
export interface ProductAnalyticsDeletionFilter {
	eventId?: string;
	sourceId?: string;
	name?: string;
	currency?: string;
	start?: string;
	end?: string;
}
/** Who deleted how many analytics rows with which filter; never the deleted payload. */
export const productAnalyticsDeletion = snakeCase.table(
	"product_analytics_deletion",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		// Plain reference: the audit outlives the member who deleted.
		userId: text().notNull(),
		kind: text().$type<"event" | "revenue">().notNull(),
		filter: jsonb().$type<ProductAnalyticsDeletionFilter>().notNull(),
		deleted: integer().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(t) => [
		index("product_analytics_deletion_project_idx").on(
			t.projectId,
			t.createdAt,
		),
		check(
			"product_analytics_deletion_kind",
			sql`${t.kind} IN ('event', 'revenue')`,
		),
	],
);

/** Profile-free backend execution metadata. No credentials/private keys or custody-profile rows. */
export const trustedBackendIssuer = snakeCase.table(
	"trusted_backend_issuer",
	{
		id: text().primaryKey(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "restrict" }),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "restrict" }),
		trustedBackendOwnerId: text().notNull(),
		backendPrincipalId: text().notNull(),
		backendDeploymentId: text().notNull(),
		issuerRevision: bigint({ mode: "number" }).notNull(),
		keyRevision: bigint({ mode: "number" }).notNull(),
		publicKey: text().notNull(),
		certifiedResourceOwnerScopeHash: text().notNull(),
		status: text().notNull(),
		publicMetadata: jsonb().$type<Record<string, unknown>>().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		unique("trusted_backend_issuer_project_identity_unique").on(
			table.organizationId,
			table.projectId,
			table.id,
		),
		index("trusted_backend_issuer_deployment_idx").on(
			table.projectId,
			table.backendDeploymentId,
		),
		check(
			"trusted_backend_issuer_revisions_check",
			sql`${table.issuerRevision} > 0 AND ${table.issuerRevision} <= 9007199254740991 AND ${table.keyRevision} > 0 AND ${table.keyRevision} <= 9007199254740991`,
		),
		check(
			"trusted_backend_issuer_status_check",
			sql`${table.status} IN ('active', 'revoked')`,
		),
		check(
			"trusted_backend_issuer_metadata_object_check",
			sql`jsonb_typeof(${table.publicMetadata}) = 'object'`,
		),
	],
);

export const executionAllocation = snakeCase.table(
	"execution_allocation",
	{
		id: text().primaryKey(),
		issuerId: text().notNull(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "restrict" }),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "restrict" }),
		trustedBackendOwnerId: text().notNull(),
		taskOwnerId: text().notNull(),
		tenantId: text().notNull(),
		taskId: text().notNull(),
		logicalSandboxId: text().notNull(),
		issuerRevisionAtAdmission: bigint({ mode: "number" }).notNull(),
		issuerKeyRevisionAtAdmission: bigint({ mode: "number" }).notNull(),
		parentContentHash: text().notNull(),
		parentContentRevision: bigint({ mode: "number" }).notNull(),
		binding: jsonb().$type<Record<string, unknown>>().notNull(),
		originalExecutionExpiresAt: timestamp().notNull(),
		currentAttemptId: text(),
		casRevision: bigint({ mode: "number" }).notNull(),
		status: text().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		unique("execution_allocation_scoped_id_unique").on(
			table.id,
			table.organizationId,
			table.projectId,
		),
		foreignKey({
			name: "execution_allocation_issuer_scope_fk",
			columns: [table.issuerId, table.organizationId, table.projectId],
			foreignColumns: [
				trustedBackendIssuer.id,
				trustedBackendIssuer.organizationId,
				trustedBackendIssuer.projectId,
			],
		}).onDelete("restrict"),
		unique("execution_allocation_logical_identity_unique").on(
			table.organizationId,
			table.projectId,
			table.trustedBackendOwnerId,
			table.taskOwnerId,
			table.tenantId,
			table.taskId,
			table.logicalSandboxId,
		),
		index("execution_allocation_issuer_idx").on(table.issuerId),
		check(
			"execution_allocation_revisions_check",
			sql`${table.casRevision} > 0 AND ${table.casRevision} <= 9007199254740991 AND ${table.parentContentRevision} > 0 AND ${table.parentContentRevision} <= 9007199254740991 AND ${table.issuerRevisionAtAdmission} > 0 AND ${table.issuerRevisionAtAdmission} <= 9007199254740991 AND ${table.issuerKeyRevisionAtAdmission} > 0 AND ${table.issuerKeyRevisionAtAdmission} <= 9007199254740991`,
		),
		check(
			"execution_allocation_status_check",
			sql`${table.status} IN ('open', 'held', 'closed')`,
		),
		check(
			"execution_allocation_binding_object_check",
			sql`jsonb_typeof(${table.binding}) = 'object'`,
		),
	],
);

export const executionAttempt = snakeCase.table(
	"execution_attempt",
	{
		id: text().primaryKey(),
		allocationId: text().notNull(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "restrict" }),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "restrict" }),
		sandboxId: cText()
			.notNull()
			.references(() => sandbox.id, { onDelete: "restrict" }),
		physicalSandboxId: text().notNull(),
		epoch: bigint({ mode: "number" }).notNull(),
		bootId: text().notNull(),
		assignedScopeHash: text().notNull(),
		requestHash: text().notNull(),
		idempotencyKey: text().notNull(),
		provider: text().notNull(),
		providerHandle: text(),
		active: boolean().notNull(),
		casRevision: bigint({ mode: "number" }).notNull(),
		status: text().notNull(),
		binding: jsonb().$type<Record<string, unknown>>().notNull(),
		journal: jsonb().$type<Record<string, unknown>>().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		foreignKey({
			name: "execution_attempt_allocation_scope_fk",
			columns: [table.allocationId, table.organizationId, table.projectId],
			foreignColumns: [
				executionAllocation.id,
				executionAllocation.organizationId,
				executionAllocation.projectId,
			],
		}).onDelete("restrict"),
		unique("execution_attempt_allocation_epoch_unique").on(
			table.allocationId,
			table.epoch,
		),
		unique("execution_attempt_physical_namespace_unique").on(
			table.physicalSandboxId,
		),
		unique("execution_attempt_sandbox_unique").on(table.sandboxId),
		unique("execution_attempt_idempotency_unique").on(
			table.allocationId,
			table.idempotencyKey,
		),
		unique("execution_attempt_boot_unique").on(
			table.organizationId,
			table.projectId,
			table.bootId,
		),
		uniqueIndex("execution_attempt_provider_handle_unique")
			.on(table.provider, table.providerHandle)
			.where(sql`${table.providerHandle} IS NOT NULL`),
		uniqueIndex("execution_attempt_active_slot_unique")
			.on(table.allocationId)
			.where(sql`${table.active} = true`),
		check(
			"execution_attempt_revisions_check",
			sql`${table.epoch} > 0 AND ${table.epoch} <= 9007199254740991 AND ${table.casRevision} > 0 AND ${table.casRevision} <= 9007199254740991`,
		),
		check(
			"execution_attempt_status_check",
			sql`${table.status} IN ('reserved', 'allocating', 'controller-ready', 'restoring', 'auth-installed', 'starting', 'ready', 'stopping', 'erasing', 'erased', 'unknown', 'failed')`,
		),
		check(
			"execution_attempt_metadata_object_check",
			sql`jsonb_typeof(${table.binding}) = 'object' AND jsonb_typeof(${table.journal}) = 'object'`,
		),
	],
);

export const queueMessageDelivery = snakeCase.table(
	"queue_message_delivery",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FKs: high-volume delivery-history table.
		messageId: cText().notNull(),
		deploymentId: cText(),
		attempt: integer().notNull(),
		success: boolean(),
		durationMs: integer(),
		errorMessage: text(),
	},
	(table) => [index("queue_message_delivery_message_idx").on(table.messageId)],
);

// Workflow executions
export const workflowExecution = snakeCase.table(
	"workflow_execution",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// No FKs: high-volume execution-history table.
		workflowId: cText().notNull(),
		sourceProjectId: cText(),
		sourceDeploymentId: cText(),
		workflowName: text().notNull(),
		// Host where the workflow should be executed (e.g., "my-project.ploy.dev")
		deploymentHost: text(),
		traceId: text(),
		status: workflowExecutionStatusEnum()
			.notNull()
			.default(WorkflowExecutionStatus.PENDING),
		input: jsonb(),
		output: jsonb(),
		errorMessage: text(),
		startedAt: timestamp(),
		completedAt: timestamp(),
		// A suspended execution waiting on step.sleep() is not dispatched again
		// before this time.
		resumeAt: timestamp(),
		// When the current invocation was dispatched. startedAt is when the
		// execution first ran and bounds its total duration; an execution runs
		// one invocation per step, so stall recovery watches this instead.
		dispatchedAt: timestamp(),
	},
	(table) => [
		index("workflow_execution_workflow_idx").on(table.workflowId),
		index("workflow_execution_status_idx").on(table.status),
		// The broker's timeout sweeps run `status = 'running' AND started_at < …`
		// twice a second, and the claim scan runs `status = 'pending' ORDER BY
		// created_at`. Status alone forces a filter-and-sort over every
		// non-terminal row.
		index("workflow_execution_status_started_at_idx").on(
			table.status,
			table.startedAt,
		),
		index("workflow_execution_status_created_at_idx").on(
			table.status,
			table.createdAt,
		),
	],
);

export const productAnalyticsPerson = snakeCase.table(
	"product_analytics_person",
	{
		id: text().primaryKey(),
		projectId: cText()
			.notNull()
			.references(() => productAnalyticsConfig.projectId, {
				onDelete: "cascade",
			}),
		distinctId: encryptedText(
			secretEncryptionContexts.analyticsPersonDistinctId,
		).notNull(),
		email: encryptedText(secretEncryptionContexts.analyticsPersonEmail),
		organizationId: encryptedText(
			secretEncryptionContexts.analyticsPersonOrganization,
		),
		emailHash: text(),
		organizationHash: text(),
		assertion: text().$type<"browser" | "server">().notNull(),
		firstSeenAt: timestamp().notNull().defaultNow(),
		lastSeenAt: timestamp().notNull(),
		expiresAt: timestamp().notNull(),
	},
	(t) => [
		index("analytics_person_project_email_idx").on(t.projectId, t.emailHash),
		index("analytics_person_project_org_idx").on(
			t.projectId,
			t.organizationHash,
		),
		index("analytics_person_expiry_idx").on(t.expiresAt),
	],
);

// Permanent dispatch/replay claims. Never reclaim an ambiguous send.
export const emailComposeDispatch = snakeCase.table("email_compose_dispatch", {
	id: cText().primaryKey().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	projectId: cText()
		.notNull()
		.references(() => project.id, { onDelete: "cascade" }),
	inboundId: cText()
		.notNull()
		.references(() => emailInbound.id, { onDelete: "cascade" }),
	dedupeKey: text().notNull().unique(),
	status: text()
		.$type<"sending" | "sent" | "failed">()
		.notNull()
		.default("sending"),
	providerMessageId: text(),
});

export const productAnalyticsAlias = snakeCase.table(
	"product_analytics_alias",
	{
		projectId: cText()
			.notNull()
			.references(() => productAnalyticsConfig.projectId, {
				onDelete: "cascade",
			}),
		anonymousHash: text().notNull(),
		personId: text()
			.notNull()
			.references(() => productAnalyticsPerson.id, { onDelete: "cascade" }),
		expiresAt: timestamp().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.anonymousHash] }),
		index("analytics_alias_person_idx").on(t.projectId, t.personId),
	],
);
export const analyticsRequestLink = snakeCase.table(
	"analytics_request_link",
	{
		projectId: cText()
			.notNull()
			.references(() => productAnalyticsConfig.projectId, {
				onDelete: "cascade",
			}),
		requestId: text().notNull(),
		correlationHash: text().notNull(),
		expiresAt: timestamp().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.requestId] }),
		index("analytics_request_context_idx").on(t.projectId, t.correlationHash),
		index("analytics_request_expiry_idx").on(t.expiresAt),
	],
);

export const analyticsWebLink = snakeCase.table(
	"analytics_web_link",
	{
		projectId: cText()
			.notNull()
			.references(() => productAnalyticsConfig.projectId, {
				onDelete: "cascade",
			}),
		eventId: text().notNull(),
		correlationHash: text().notNull(),
		expiresAt: timestamp().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.eventId] }),
		index("analytics_web_context_idx").on(t.projectId, t.correlationHash),
		index("analytics_web_expiry_idx").on(t.expiresAt),
	],
);

// Workflow step execution records
export const workflowStepExecution = snakeCase.table(
	"workflow_step_execution",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FK: high-volume step-history table.
		workflowExecutionId: cText().notNull(),
		stepName: text().notNull(),
		stepIndex: integer().notNull(),
		status: workflowStepExecutionStatusEnum()
			.notNull()
			.default(WorkflowStepExecutionStatus.PENDING),
		output: jsonb(),
		errorMessage: text(),
		durationMs: integer(),
		attempt: integer(),
		maxRetries: integer(),
		idempotencyKey: text()
			.notNull()
			.unique("workflow_step_execution_idempotencyKey_unique"),
	},
	(table) => [
		index("workflow_step_execution_exec_idx").on(table.workflowExecutionId),
		// The step-timeout sweep filters `status = 'running' AND created_at < …`
		// once a second and matches no existing index, so it degrades to a
		// sequential scan of the whole step-history table.
		index("workflow_step_execution_status_created_at_idx").on(
			table.status,
			table.createdAt,
		),
	],
);

// Queue usage logging
export const queueUsageLog = snakeCase.table(
	"queue_usage_log",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FKs: high-volume usage table. organizationId stays denormalized to
		// match the other usage logs, which billing filters on directly.
		organizationId: cText().notNull(),
		queueId: cText().notNull(),
		messageCount: integer().notNull().default(0),
		price: text(),
		processedAt: timestamp(),
		metadata: jsonb(),
	},
	(table) => [
		index("queue_usage_log_organization_id_idx").on(table.organizationId),
		index("queue_usage_log_queue_id_idx").on(table.queueId),
		index("queue_usage_log_processed_at_idx").on(table.processedAt),
		index("queue_usage_log_created_at_idx").on(table.createdAt),
	],
);

// Workflow usage logging
export const workflowUsageLog = snakeCase.table(
	"workflow_usage_log",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FKs: high-volume usage table. See queue_usage_log.
		organizationId: cText().notNull(),
		workflowId: cText().notNull(),
		executionCount: integer().notNull().default(0),
		stepCount: integer().notNull().default(0),
		price: text(),
		processedAt: timestamp(),
		metadata: jsonb(),
	},
	(table) => [
		index("workflow_usage_log_organization_id_idx").on(table.organizationId),
		index("workflow_usage_log_workflow_id_idx").on(table.workflowId),
		index("workflow_usage_log_processed_at_idx").on(table.processedAt),
		index("workflow_usage_log_created_at_idx").on(table.createdAt),
	],
);

// Organization Domain (apex domains at org level for DNS management)
export const organizationDomain = snakeCase.table(
	"organization_domain",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		domain: text().notNull().unique(),
		verificationStatus: domainVerificationStatusEnum()
			.notNull()
			.default(DomainVerificationStatus.PENDING),
		verificationToken: text().notNull(),
		verifiedAt: timestamp(),
		dnsManagementMode: dnsManagementModeEnum()
			.notNull()
			.default(DnsManagementMode.THIRD_PARTY),
		nsVerified: boolean().notNull().default(false),
		nsVerifiedAt: timestamp(),
		// Assigned nameservers (copied from org at domain creation for Ploy-managed DNS)
		assignedNameservers: text().array(),
		// Nameservers the domain was delegated to before switching to Ploy
		previousNameservers: text().array(),
		dnsProvider: dnsProviderEnum().notNull().default(DnsProvider.SELF_HOSTED),
		dnsZoneRef: text(),
		dnsSyncStatus: dnsSyncStatusEnum().notNull().default(DnsSyncStatus.PENDING),
		dnsSyncedAt: timestamp(),
		dnsSyncError: text(),
		dnsRevision: integer().notNull().default(0),
		dnsSyncedRevision: integer().notNull().default(0),
		dnsSyncAttempts: integer().notNull().default(0),
		dnsSyncRetryAt: timestamp(),
		nsCheckedAt: timestamp(),
	},
	(table) => [
		index("organization_domain_org_id_idx").on(table.organizationId),
		index("organization_domain_domain_idx").on(table.domain),
		index("organization_domain_verification_status_idx").on(
			table.verificationStatus,
		),
		index("organization_domain_dns_sync_idx").on(
			table.dnsManagementMode,
			table.dnsSyncStatus,
		),
	],
);

// DNS Record for organization domains
export const dnsRecord = snakeCase.table(
	"dns_record",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationDomainId: cText()
			.notNull()
			.references(() => organizationDomain.id, { onDelete: "cascade" }),
		name: text().notNull(),
		type: dnsRecordTypeEnum().notNull(),
		content: text().notNull(),
		ttl: integer().notNull().default(3600),
		priority: integer(),
		flattenCname: boolean().notNull().default(false),
		ployRouting: boolean().notNull().default(false),
		projectId: cText().references(() => project.id, { onDelete: "set null" }),
		branch: text(),
		proxied: boolean().notNull().default(false),
		// Set when Ploy manages the record for an email domain (DKIM, MAIL FROM);
		// such records are read-only in the DNS editor.
		emailDomainId: cText().references(() => emailDomain.id, {
			onDelete: "cascade",
		}),
	},
	(table) => [
		index("dns_record_org_domain_id_idx").on(table.organizationDomainId),
		index("dns_record_name_type_idx").on(table.name, table.type),
		index("dns_record_ploy_routing_idx").on(table.ployRouting),
	],
);

// Project analytics aggregated hourly
export const projectAnalyticsHourly = snakeCase.table(
	"project_analytics_hourly",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		periodStart: timestamp().notNull(),
		// No FKs: high-volume analytics table. projectId stays denormalized
		// because every analytics read filters on it directly.
		projectId: cText().notNull(),
		deploymentId: cText().notNull(),
		// Core metrics
		totalRequests: integer().notNull().default(0),
		uniqueVisitors: integer().notNull().default(0),
		pageviews: integer().notNull().default(0),
		errors: integer().notNull().default(0),
		requestErrors: integer().notNull().default(0),
		liveLogErrors: integer().notNull().default(0),
		// Bandwidth
		totalRequestSize: bigint({ mode: "number" }).notNull().default(0),
		totalResponseSize: bigint({ mode: "number" }).notNull().default(0),
		// Performance and compute usage, in milliseconds. Sums are stored rather
		// than averages so buckets stay additive under incremental aggregation;
		// readers derive means as sum / timedRequests. `timedRequests` counts the
		// requests that reported timings: the runtime reported 0 for both before
		// it measured them, so dividing by totalRequests would understate them.
		timedRequests: integer().notNull().default(0),
		sumWallTime: real().notNull().default(0),
		maxWallTime: real(),
		sumCpuTime: real().notNull().default(0),
		maxCpuTime: real(),
		// Failed requests by cause; see requestFailureCause() in @meetploy/shared.
		// failedRequests is the sum of the per-cause counts.
		failedRequests: integer().notNull().default(0),
		failedCpuLimit: integer().notNull().default(0),
		failedMemoryLimit: integer().notNull().default(0),
		failedException: integer().notNull().default(0),
		failedTimeout: integer().notNull().default(0),
		failedApplication: integer().notNull().default(0),
		failedPlatform: integer().notNull().default(0),
		processedAt: timestamp(),
	},
	(table) => [
		index("project_analytics_hourly_project_idx").on(table.projectId),
		index("project_analytics_hourly_deployment_idx").on(table.deploymentId),
		index("project_analytics_hourly_period_idx").on(table.periodStart),
		index("project_analytics_hourly_project_period_idx").on(
			table.projectId,
			table.periodStart,
		),
		// The natural key. Without this the aggregator's upsert has nothing to
		// conflict on, and duplicate buckets get silently double-counted by
		// readers that sum across rows.
		unique("project_analytics_hourly_bucket_unique").on(
			table.projectId,
			table.deploymentId,
			table.periodStart,
		),
	],
);

// Watermarks for the incremental analytics aggregator. A single row, keyed by
// job name, holding the highest ingest timestamp already folded into
// project_analytics_hourly. Advanced in the same transaction as the upserts so
// the job is exactly-once.
export const analyticsCursor = snakeCase.table("analytics_cursor", {
	id: cText().primaryKey().$defaultFn(shortid),
	name: text().notNull().unique(),
	lastRequestLogAt: timestamp(),
	lastLiveLogAt: timestamp(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
});

// Distinct visitors per (deployment, hour). Counting distinct visitor hashes is
// not additive, so instead each hash is recorded once and the number of rows
// actually inserted becomes the increment applied to
// project_analytics_hourly.uniqueVisitors. Exact and incremental.
export const analyticsVisitor = snakeCase.table(
	"analytics_visitor",
	{
		// No FK: follows the high-volume analytics tables.
		deploymentId: cText().notNull(),
		periodStart: timestamp().notNull(),
		visitorHash: text().notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.deploymentId, table.periodStart, table.visitorHash],
		}),
		index("analytics_visitor_period_idx").on(table.periodStart),
	],
);

// Browser web analytics: opt-in, cookieless pageview beacons. Kept apart from
// the request (Traffic) tables above; never stores raw IPs or user agents.
export const webAnalyticsSite = snakeCase.table("web_analytics_site", {
	projectId: cText()
		.primaryKey()
		.references(() => project.id, { onDelete: "cascade" }),
	enabled: boolean().notNull().default(false),
	autoInject: boolean().notNull().default(true),
	// Public, publish-only site capability embedded in the tracking snippet.
	siteToken: text().notNull().unique(),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp().notNull().defaultNow(),
});

export const webAnalyticsEvent = snakeCase.table(
	"web_analytics_event",
	{
		// No FK: high-volume table; rows expire with retention.
		projectId: cText().notNull(),
		eventId: text().notNull(),
		deploymentId: cText().notNull(),
		occurredAt: timestamp().notNull(),
		// Daily, site-scoped HMAC; the salt lives only in Redis until midnight UTC.
		visitorHash: text().notNull(),
		sessionId: text().notNull(),
		path: text().notNull(),
		referrerHost: text(),
		device: text().notNull(),
		browser: text().notNull(),
		expiresAt: timestamp().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.eventId] }),
		index("web_analytics_event_project_time_idx").on(t.projectId, t.occurredAt),
		index("web_analytics_event_expiry_idx").on(t.expiresAt),
	],
);

export const webAnalyticsSession = snakeCase.table(
	"web_analytics_session",
	{
		projectId: cText().notNull(),
		sessionId: text().notNull(),
		startedAt: timestamp().notNull(),
		lastSeenAt: timestamp().notNull(),
		pageviews: integer().notNull().default(1),
		entryPath: text().notNull(),
		exitPath: text().notNull(),
		referrerHost: text(),
		device: text().notNull(),
		browser: text().notNull(),
		expiresAt: timestamp().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.sessionId] }),
		index("web_analytics_session_project_start_idx").on(
			t.projectId,
			t.startedAt,
		),
		index("web_analytics_session_expiry_idx").on(t.expiresAt),
	],
);

export const AnalyticsDimension = {
	CONTENT_TYPE: "content_type",
	ORIGIN: "origin",
	PATH: "path",
	STATUS_CODE: "status_code",
} as const;

export type AnalyticsDimension =
	(typeof AnalyticsDimension)[keyof typeof AnalyticsDimension];

// Per-key breakdown counters, one row per (deployment, hour, dimension, key).
// Normalised rather than a jsonb map so counts stay additive under incremental
// aggregation, and so the top-N truncation can happen at read time — storing
// only the top N per hour and then summing hours would not reconcile with
// totalRequests.
export const analyticsBreakdown = snakeCase.table(
	"analytics_breakdown",
	{
		// No FK: follows the high-volume analytics tables.
		deploymentId: cText().notNull(),
		periodStart: timestamp().notNull(),
		dimension: text().notNull(),
		key: text().notNull(),
		count: integer().notNull().default(0),
	},
	(table) => [
		primaryKey({
			columns: [
				table.deploymentId,
				table.periodStart,
				table.dimension,
				table.key,
			],
		}),
		index("analytics_breakdown_period_idx").on(table.periodStart),
		index("analytics_breakdown_deployment_dimension_idx").on(
			table.deploymentId,
			table.dimension,
		),
	],
);

// ============================================
// Timers
// ============================================

export enum TimerEntryStatus {
	PENDING = "pending",
	FIRED = "fired",
	CANCELLED = "cancelled",
}

export const timerEntryStatusEnum = pgEnum(
	"timer_entry_status",
	enumToPgEnum(TimerEntryStatus),
);

export const timer = snakeCase.table(
	"timer",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("timer_organization_id_idx").on(table.organizationId),
		index("timer_org_name_idx").on(table.organizationId, table.name),
	],
);

export const projectTimerBinding = snakeCase.table(
	"project_timer_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		timerId: cText()
			.notNull()
			.references(() => timer.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
	},
	(table) => [
		index("project_timer_binding_project_id_idx").on(table.projectId),
		index("project_timer_binding_timer_id_idx").on(table.timerId),
		index("project_timer_binding_project_binding_idx").on(
			table.projectId,
			table.bindingName,
		),
	],
);

export const timerEntry = snakeCase.table(
	"timer_entry",
	{
		id: cText().notNull(),
		// No FK: high-volume timer queue. organizationId is dropped as it was
		// only ever written, never read — it is reachable via timerId.
		timerId: cText().notNull(),
		sourceProjectId: cText(),
		sourceDeploymentId: cText(),
		deploymentHost: text(),
		scheduledTime: timestamp().notNull(),
		payload: jsonb(),
		intervalMs: integer(),
		status: timerEntryStatusEnum().notNull().default(TimerEntryStatus.PENDING),
		// Lease taken by the poller before firing. Without it, an entry stays
		// PENDING while the handler call is in flight and the next poll a second
		// later fires it again.
		claimedAt: timestamp(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		primaryKey({ columns: [table.timerId, table.id] }),
		index("timer_entry_status_time_idx").on(table.status, table.scheduledTime),
		index("timer_entry_timer_id_idx").on(table.timerId),
		// Lets the poller take turns between projects, see `claimDueTimerEntries`.
		index("timer_entry_pending_owner_idx")
			.on(
				sql`coalesce(${table.sourceProjectId}, ${table.timerId})`,
				table.scheduledTime,
			)
			.where(sql`${table.status} = 'pending'`),
	],
);

// ============================================
// Crons
// ============================================

export enum CronExecutionStatus {
	PENDING = "pending",
	RUNNING = "running",
	COMPLETED = "completed",
	FAILED = "failed",
}

export const cronExecutionStatusEnum = pgEnum(
	"cron_execution_status",
	enumToPgEnum(CronExecutionStatus),
);

export const projectCronBinding = snakeCase.table(
	"project_cron_binding",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		bindingName: text().notNull(),
		cronExpression: text().notNull(),
		deploymentHost: text(),
		// Epoch-second of the most recently fired cron tick. Used as an
		// idempotency key so a tick fires at most once across broker instances
		// and poll cycles, including sub-minute (6-field) schedules.
		lastTriggeredTick: bigint({ mode: "number" }),
	},
	(table) => [
		index("project_cron_binding_project_id_idx").on(table.projectId),
		unique("project_cron_binding_project_binding_unique").on(
			table.projectId,
			table.bindingName,
		),
	],
);

export const cronExecution = snakeCase.table(
	"cron_execution",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// No FK: high-volume execution-history table. projectId/organizationId
		// are dropped as redundant — both are reachable via the binding, and
		// neither was ever read.
		projectCronBindingId: cText(),
		bindingName: text().notNull(),
		cronExpression: text().notNull(),
		deploymentHost: text(),
		traceId: text(),
		status: cronExecutionStatusEnum()
			.notNull()
			.default(CronExecutionStatus.RUNNING),
		errorMessage: text(),
		durationMs: integer(),
		scheduledTime: timestamp().notNull(),
		triggeredAt: timestamp().notNull().defaultNow(),
		completedAt: timestamp(),
	},
	(table) => [
		index("cron_execution_binding_id_idx").on(table.projectCronBindingId),
		index("cron_execution_status_idx").on(table.status),
		index("cron_execution_triggered_at_idx").on(table.triggeredAt),
	],
);

// Ploy Email: an organization's access to platform email sending. Every org
// is reviewed by hand before it can send.
export const emailAccess = snakeCase.table(
	"email_access",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: cText()
			.notNull()
			.unique()
			.references(() => organization.id, { onDelete: "cascade" }),
		status: emailAccessStatusEnum()
			.notNull()
			.default(EmailAccessStatus.REQUESTED),
		useCase: text().notNull(),
		requestedByUserId: cText().references(() => user.id, {
			onDelete: "set null",
		}),
		reviewedByUserId: cText().references(() => user.id, {
			onDelete: "set null",
		}),
		reviewedAt: timestamp(),
		// Shown to the organization when access is rejected or suspended.
		reviewNote: text(),
		// Emails each project may send per UTC day.
		projectDailyLimit: integer().notNull().default(500),
		// Shared across every project and email purpose; raised only by platform admins.
		organizationDailyLimit: integer().notNull().default(100),
		// Highest bounce-rate warning (in percent) already sent since the last
		// approval, so each warning level is emailed once. Null: none sent.
		bounceWarningPercent: integer(),
	},
	(table) => [index("email_access_status_idx").on(table.status)],
);

export interface EmailRecordCheck {
	// The record that was checked, so a changed record set drops stale checks.
	type: string;
	name: string;
	value: string;
	status: "ok" | "missing" | "mismatch";
	found: string[];
	hint: string | null;
}

export interface EmailDomainRecordChecks {
	checkedAt: string;
	records: EmailRecordCheck[];
}

// A record in an email domain's Ploy DNS zone showing that a service other
// than Ploy sends mail as the domain or one of its subdomains.
export interface EmailDmarcSender {
	kind: "spf" | "dkim" | "mx" | "subdomain_spf" | "subdomain_cname";
	// Fully qualified record name.
	name: string;
	value: string;
	// The part of the record that authorizes the sender, e.g. an SPF include.
	detail: string;
	// The service the record belongs to, when recognized.
	service: string | null;
}

// A domain an organization sends email from: its <org>.ploy.email subdomain
// or a custom domain it verified.
export const emailDomain = snakeCase.table(
	"email_domain",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		domain: text().notNull().unique(),
		kind: emailDomainKindEnum().notNull(),
		status: emailDomainStatusEnum()
			.notNull()
			.default(EmailDomainStatus.PENDING),
		// Easy DKIM tokens; each becomes <token>._domainkey.<domain>.
		dkimTokens: text().array().notNull().default([]),
		mailFromDomain: text(),
		// Custom domains only: whether the domain's MX points at Ploy Email.
		// Platform domains always receive.
		receivingEnabled: boolean().notNull().default(false),
		verifiedAt: timestamp(),
		lastCheckedAt: timestamp(),
		lastError: text(),
		// Public DNS check of each record, in record order; custom domains only.
		recordChecks: jsonb().$type<EmailDomainRecordChecks>(),
		// Custom domains only: the policy of the `_dmarc` record Ploy writes.
		dmarcPolicy: emailDmarcPolicyEnum()
			.notNull()
			.default(EmailDmarcPolicy.AUTO),
		// Other mail senders found in the domain's Ploy DNS zone at the last
		// change of the zone. Null when Ploy does not host the zone.
		dmarcSenders: jsonb().$type<EmailDmarcSender[]>(),
		// Collect DMARC aggregate reports (rua) at the domain's report address.
		dmarcReportsEnabled: boolean().notNull().default(true),
		// When the owners were told the reports show the domain is ready for reject.
		dmarcReadyNotifiedAt: timestamp(),
		// Routes reports to the domain: dmarc-<token>@<inbox domain>. Public
		// once published in DNS, so it only needs to be unique.
		dmarcReportToken: text()
			.notNull()
			.unique()
			.default(sql`substr(md5(gen_random_uuid()::text), 1, 20)`),
	},
	(table) => [
		index("email_domain_org_id_idx").on(table.organizationId),
		index("email_domain_status_idx").on(table.status),
	],
);

/** One row of a DMARC aggregate report (RFC 7489 appendix C), validated. */
export interface EmailDmarcReportRecord {
	sourceIp: string;
	/** Reverse DNS of the source, looked up when the report was stored. */
	ptr: string | null;
	count: number;
	disposition: "none" | "quarantine" | "reject";
	/** DMARC-aligned results as evaluated by the reporter. */
	dkim: "pass" | "fail";
	spf: "pass" | "fail";
	/** Policy override reasons, e.g. `forwarded` or `mailing_list`. */
	reasons: string[];
	headerFrom: string;
	envelopeFrom: string | null;
	dkimResults: { domain: string; selector: string | null; result: string }[];
	spfResults: { domain: string; scope: string | null; result: string }[];
}

// A received email addressed to an email domain's DMARC report address. The
// worker reads its attachments into email_dmarc_report rows.
export const emailDmarcMessage = snakeCase.table(
	"email_dmarc_message",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		emailDomainId: cText()
			.notNull()
			.references(() => emailDomain.id, { onDelete: "cascade" }),
		sesMessageId: text().notNull(),
		fromAddress: text(),
		s3Bucket: text().notNull(),
		s3Key: text().notNull(),
		status: emailDmarcMessageStatusEnum()
			.notNull()
			.default(EmailDmarcMessageStatus.RECEIVED),
		attempts: integer().notNull().default(0),
		nextAttemptAt: timestamp(),
		// Aggregate reports stored from this message (duplicates excluded).
		reports: integer().notNull().default(0),
		error: text(),
		processedAt: timestamp(),
	},
	(table) => [
		uniqueIndex("email_dmarc_message_ses_domain_unique").on(
			table.sesMessageId,
			table.emailDomainId,
		),
		index("email_dmarc_message_status_next_attempt_idx").on(
			table.status,
			table.nextAttemptAt,
		),
		index("email_dmarc_message_domain_created_idx").on(
			table.emailDomainId,
			table.createdAt,
		),
	],
);

// A DMARC aggregate report about an email domain, deduplicated per reporter.
export const emailDmarcReport = snakeCase.table(
	"email_dmarc_report",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		emailDomainId: cText()
			.notNull()
			.references(() => emailDomain.id, { onDelete: "cascade" }),
		reporterOrg: text().notNull(),
		reporterEmail: text(),
		reportId: text().notNull(),
		beginAt: timestamp().notNull(),
		endAt: timestamp().notNull(),
		// The policy the reporter saw published (`policy_published`).
		policyDomain: text().notNull(),
		policy: text().notNull(),
		subdomainPolicy: text(),
		pct: integer(),
		adkim: text(),
		aspf: text(),
		messageCount: integer().notNull(),
		passCount: integer().notNull(),
		records: jsonb().$type<EmailDmarcReportRecord[]>().notNull(),
	},
	(table) => [
		uniqueIndex("email_dmarc_report_reporter_unique").on(
			table.emailDomainId,
			table.reporterOrg,
			table.reportId,
		),
		index("email_dmarc_report_domain_end_idx").on(
			table.emailDomainId,
			table.endAt,
		),
		index("email_dmarc_report_end_idx").on(table.endAt),
	],
);

// One row per email handed to the provider. History table: keep reads indexed.
export const emailMessage = snakeCase.table(
	"email_message",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate((): SQL => updatedNowSql(emailMessage)),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: cText().references(() => project.id, { onDelete: "set null" }),
		// Logical history reference: retain it after inbound retention without a large-table FK scan.
		inboundId: cText(),
		emailDomainId: cText().references(() => emailDomain.id, {
			onDelete: "set null",
		}),
		purpose: emailPurposeEnum().notNull(),
		fromAddress: text().notNull(),
		toAddress: text().notNull(),
		subject: text().notNull(),
		status: emailMessageStatusEnum().notNull().default(EmailMessageStatus.SENT),
		// Shared by the rows of one email sent to several recipients.
		providerMessageId: text(),
		error: text(),
	},
	(table) => [
		uniqueIndex("email_message_provider_message_recipient_unique").on(
			table.providerMessageId,
			table.toAddress,
		),
		index("email_message_org_created_idx").on(
			table.organizationId,
			table.createdAt,
		),
		index("email_message_project_created_idx").on(
			table.projectId,
			table.createdAt,
		),
	],
);

// A project's Ploy Email settings from the `email` section of its ploy.yaml,
// synced on every deploy. The send path enforces them for worker email.
export const projectEmailBinding = snakeCase.table("project_email_binding", {
	id: cText().primaryKey().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	projectId: cText()
		.notNull()
		.unique()
		.references(() => project.id, { onDelete: "cascade" }),
	// env.<bindingName> in the worker; null when the project only receives.
	bindingName: text(),
	// Default sender (`email.from`).
	fromAddress: text(),
	// `email.allowed_from` patterns; empty allows any verified-domain sender.
	allowedFrom: text().array().notNull().default([]),
	// Explicit inbox-originated sending opt-in; null disables it.
	compose: jsonb().$type<{
		receive: string;
		from: string;
		senders: string[];
		format?: "plain-utf8-quoted-printable";
	}>(),
	// Receive-only `<random>@in.ploy.email` address from `email.inbox`. Kept
	// across deploys; needs no email access.
	inboxAddress: text().unique(),
});

// Which project receives mail for an address (`support@acme.ploy.email`) or a
// whole domain (`*@in.acme.com`), from `email.receive` in its production
// ploy.yaml. A pattern belongs to at most one project of the organization.
export const emailRoute = snakeCase.table(
	"email_route",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		// Normalized: lowercase address or `*@domain`.
		pattern: text().notNull(),
	},
	(table) => [
		uniqueIndex("email_route_org_pattern_unique").on(
			table.organizationId,
			table.pattern,
		),
		index("email_route_project_id_idx").on(table.projectId),
	],
);

// Ploy Auth after-hook events, stored before the first delivery attempt so
// neither a restart nor an unreachable deployment loses them. Deleted once
// delivered; failed ones are kept for a week.
export const authHookDelivery = snakeCase.table(
	"auth_hook_delivery",
	{
		// The event id the hook receives as `event.id`.
		id: cText().primaryKey(),
		createdAt: timestamp().notNull().defaultNow(),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		deploymentId: text().notNull(),
		host: text().notNull(),
		hook: text().notNull(),
		event: jsonb().$type<object>().notNull(),
		attempts: integer().notNull().default(0),
		// Null once delivery has failed for good.
		nextAttemptAt: timestamp(),
		failedAt: timestamp(),
		error: text(),
	},
	(table) => [
		index("auth_hook_delivery_project_id_idx").on(table.projectId),
		index("auth_hook_delivery_next_attempt_idx").on(table.nextAttemptAt),
		index("auth_hook_delivery_failed_at_idx").on(table.failedAt),
	],
);

// One row per received message and recipient. History table: keep reads
// indexed.
export const emailInbound = snakeCase.table(
	"email_inbound",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate((): SQL => updatedNowSql(emailInbound)),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		// Null when no project routes the recipient.
		projectId: cText().references(() => project.id, { onDelete: "set null" }),
		sesMessageId: text().notNull(),
		sesReceivedAt: timestamp(),
		// Fail closed for historical rows and unauthenticated/automated mail.
		failureNotificationsAllowed: boolean().notNull().default(false),
		recipient: text().notNull(),
		// SMTP MAIL FROM.
		envelopeFrom: text().notNull(),
		// From, Reply-To and Message-ID headers, used for replies.
		fromAddress: text(),
		replyTo: text(),
		messageId: text(),
		subject: text().notNull().default(""),
		s3Bucket: text(),
		// Cleared once the stored message has expired.
		s3Key: text(),
		size: integer(),
		status: emailInboundStatusEnum()
			.notNull()
			.default(EmailInboundStatus.RECEIVED),
		attempts: integer().notNull().default(0),
		nextAttemptAt: timestamp(),
		// Attempts postponed until a sending limit resets; they do not count as attempts.
		limitDeferrals: integer().notNull().default(0),
		// Redeliveries of a failed message requested by the organization.
		manualRetries: integer().notNull().default(0),
		rejectReason: text(),
		error: text(),
		deliveredAt: timestamp(),
	},
	(table) => [
		uniqueIndex("email_inbound_message_recipient_unique").on(
			table.sesMessageId,
			table.recipient,
		),
		index("email_inbound_org_created_idx").on(
			table.organizationId,
			table.createdAt,
		),
		index("email_inbound_status_next_attempt_idx").on(
			table.status,
			table.nextAttemptAt,
		),
	],
);

// Durable outbox. A sending row is never reclaimed: SES has no idempotency key,
// so an interrupted/ambiguous dispatch cannot safely be retried.
export const emailDeliveryNotification = snakeCase.table(
	"email_delivery_notification",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate((): SQL => updatedNowSql(emailDeliveryNotification)),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: cText().references(() => project.id, { onDelete: "set null" }),
		inboundId: cText()
			.notNull()
			.references(() => emailInbound.id, { onDelete: "cascade" }),
		kind: text().$type<"sender_failure" | "owner_alert">().notNull(),
		reason: text().$type<"mailbox_missing" | "delivery_failed">(),
		dedupeKey: text().notNull().unique(),
		status: text()
			.$type<"pending" | "sending" | "sent" | "suppressed" | "failed">()
			.notNull()
			.default("pending"),
		attempts: integer().notNull().default(0),
		nextAttemptAt: timestamp().notNull().defaultNow(),
		lastError: text(),
		providerMessageId: text(),
		sentAt: timestamp(),
	},
	(table) => [
		index("email_delivery_notification_inbound_id_idx").on(table.inboundId),
		index("email_delivery_notification_status_next_attempt_idx").on(
			table.status,
			table.nextAttemptAt,
		),
	],
);

// A private reply address from `forward(to, headers, { relayReplies: true })`.
// Mail that `replier` sends to `address` goes on to `recipient` from `sender`,
// so the forward target answers as the address the email was received at.
export const emailReplyRelay = snakeCase.table(
	"email_reply_relay",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate((): SQL => updatedNowSql(emailReplyRelay)),
		organizationId: cText()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		// `support+ploy-<token>@acme.com`, lowercase.
		address: text().notNull().unique(),
		// Where the forwarded email was received; relayed replies are sent from it.
		sender: text().notNull(),
		// The forward target, the only address whose replies are relayed.
		replier: text().notNull(),
		// The original sender, who receives relayed replies.
		recipient: text().notNull(),
		// Threading headers for relayed replies.
		inReplyTo: text(),
		references: text(),
		// Unused: relays never expire. Nullable so pods from before that change
		// keep working during a rollout; drop the column in a later migration.
		expiresAt: timestamp(),
	},
	(table) => [index("email_reply_relay_project_id_idx").on(table.projectId)],
);

// Addresses that must not be emailed. Hard bounces apply platform-wide
// (organizationId null); complaints only to the organization that sent.
export const emailSuppression = snakeCase.table(
	"email_suppression",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		organizationId: cText().references(() => organization.id, {
			onDelete: "cascade",
		}),
		email: text().notNull(),
		reason: emailSuppressionReasonEnum().notNull(),
		detail: text(),
		// The provider refused the message from its own list and never tried the
		// mailbox, so the block does not count as another bounce.
		providerRefused: boolean().notNull().default(false),
	},
	(table) => [
		unique("email_suppression_email_org_unique")
			.on(table.email, table.organizationId)
			.nullsNotDistinct(),
	],
);

// Audit of every lifted `email_suppression` row, and the memory of how often an
// address bounced once that row is gone. References are cleared, never
// cascaded: the count must survive a deleted organization, project or user.
export const emailSuppressionLift = snakeCase.table(
	"email_suppression_lift",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		email: text().notNull(),
		// Who lifted a bounce, or whose complaint or manual block it was. Null
		// for a platform-wide block lifted by a Ploy admin.
		organizationId: cText().references(() => organization.id, {
			onDelete: "set null",
		}),
		projectId: cText().references(() => project.id, { onDelete: "set null" }),
		userId: cText().references(() => user.id, { onDelete: "set null" }),
		// Lifted by a Ploy admin through the admin routes.
		admin: boolean().notNull(),
		// Authenticated with an API token instead of a browser session.
		viaToken: boolean().notNull(),
		reason: emailSuppressionReasonEnum().notNull(),
		detail: text(),
		blockedAt: timestamp().notNull(),
		// Permanent bounces of the address so far, across all organizations; 0
		// for a complaint or manual block.
		bounces: integer().notNull(),
	},
	(table) => [
		index("email_suppression_lift_email_created_idx").on(
			table.email,
			table.createdAt,
		),
		index("email_suppression_lift_org_created_idx").on(
			table.organizationId,
			table.createdAt,
		),
	],
);

// Error alerts (see error-alerts.ts in @meetploy/shared). Settings per project;
// alerts are evaluated by the worker's error-alerts job, never at ingest.
export interface ErrorAlertHourScan {
	hour: string;
	/** The last `live_log.sequence` scanned of each deployment. */
	sequences: Record<string, number>;
	/** No more logs of the hour are expected. */
	done: boolean;
}

export const projectErrorAlertSettings = snakeCase.table(
	"project_error_alert_settings",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.unique()
			.references(() => project.id, { onDelete: "cascade" }),
		enabled: boolean().notNull().default(false),
		// Notifications each channel sends per UTC day, at most 10.
		dailyLimit: integer().notNull().default(5),
		ignoreRules: jsonb()
			.$type<ErrorAlertIgnoreRule[]>()
			.notNull()
			.default(sql`'[]'::jsonb`),
		// When the issues that already existed were recorded as known. Null until
		// the first scan after alerts are turned on, so old errors never alert.
		baselinedAt: timestamp(),
		// Error logs at or after this timestamp have not been scanned yet.
		scanCursor: timestamp(),
		// How far the logs of a finished hour have been scanned that were stored
		// while request logs were off.
		hourScan: jsonb().$type<ErrorAlertHourScan>(),
	},
	(table) => [
		index("project_error_alert_settings_enabled_idx")
			.on(table.enabled)
			.where(sql`${table.enabled}`),
		check(
			"project_error_alert_settings_daily_limit_check",
			sql`${table.dailyLimit} between 1 and 10`,
		),
	],
);

// Where a project's alerts go. One email channel per project today; other
// channel types (Slack, Discord, webhooks) are new `type` values.
export const projectAlertChannel = snakeCase.table(
	"project_alert_channel",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		type: text().$type<ErrorAlertChannelType>().notNull(),
		enabled: boolean().notNull().default(true),
		config: jsonb().$type<EmailAlertChannelConfig>().notNull(),
		// The last notification the channel delivered.
		lastNotifiedAt: timestamp(),
	},
	(table) => [
		index("project_alert_channel_project_id_idx").on(table.projectId),
	],
);

// Every distinct error a project with alerts turned on has thrown, keyed by
// the same fingerprint the Issues tab groups by.
export const projectErrorIssue = snakeCase.table(
	"project_error_issue",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		// When alerts detected the issue.
		createdAt: timestamp().notNull().defaultNow(),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		fingerprint: text().notNull(),
		type: text(),
		value: text().notNull(),
		context: text(),
		culprit: text(),
		mechanism: text().$type<ErrorMechanism>().notNull(),
		// What raised it: the app's code (`worker`) or a failure Ploy logged
		// for a cron run, workflow, queue message, email, auth hook or deploy.
		source: text().$type<ErrorAlertSource>().notNull().default("worker"),
		path: text(),
		stack: text(),
		deploymentId: cText(),
		traceId: text(),
		firstSeenAt: timestamp().notNull(),
		lastSeenAt: timestamp().notNull(),
		// Already present when alerts were turned on, so never alerted.
		baseline: boolean().notNull().default(false),
		// The ignore rule's pattern that suppressed the alert, if any.
		ignoredBy: text(),
	},
	(table) => [
		unique("project_error_issue_project_fingerprint_unique").on(
			table.projectId,
			table.fingerprint,
		),
		index("project_error_issue_project_id_created_at_idx").on(
			table.projectId,
			table.createdAt,
		),
	],
);

// One alert per issue and channel; the unique key is what makes overlapping
// or retried runs unable to notify twice.
export const projectErrorAlert = snakeCase.table(
	"project_error_alert",
	{
		id: cText().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: cText()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		issueId: cText()
			.notNull()
			.references(() => projectErrorIssue.id, { onDelete: "cascade" }),
		channelId: cText()
			.notNull()
			.references(() => projectAlertChannel.id, { onDelete: "cascade" }),
		status: text().$type<ErrorAlertStatus>().notNull().default("pending"),
		attempts: integer().notNull().default(0),
		nextAttemptAt: timestamp().notNull().defaultNow(),
		claimedAt: timestamp(),
		sentAt: timestamp(),
		lastError: text(),
	},
	(table) => [
		unique("project_error_alert_issue_channel_unique").on(
			table.issueId,
			table.channelId,
		),
		index("project_error_alert_channel_status_idx").on(
			table.channelId,
			table.status,
			table.nextAttemptAt,
		),
	],
);

// Notifications a channel sent per UTC day, incremented atomically before
// each send and given back when the send definitely failed.
export const projectAlertUsage = snakeCase.table(
	"project_alert_usage",
	{
		channelId: cText()
			.notNull()
			.references(() => projectAlertChannel.id, { onDelete: "cascade" }),
		// `YYYY-MM-DD`, UTC.
		day: text().notNull(),
		sent: integer().notNull().default(0),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		primaryKey({ columns: [table.channelId, table.day] }),
		check(
			"project_alert_usage_sent_check",
			sql`${table.sent} between 0 and 10`,
		),
	],
);
