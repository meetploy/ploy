// Release 2025-01
/**
 * @meetploy/types
 * Unified type definitions for Ploy handlers and bindings.
 */

// Database types
export type {
	Database,
	D1Database,
	D1DatabaseSession,
	D1ExecResult,
	D1PreparedStatement,
	D1Result,
	D1SessionBookmark,
	D1SessionConstraint,
	DBPreparedStatement,
	DBResult,
	DBResultMeta,
} from "./db.js";

// Queue types
export type {
	QueueBinding,
	QueueBatchMessage,
	QueueMessageEvent,
	QueueMessageResult,
	QueueSendOptions,
	QueueSendResult,
	QueueSendBatchResult,
} from "./queue.js";

// Workflow types
export type {
	WorkflowBinding,
	WorkflowContext,
	WorkflowExecution,
	WorkflowExecutionStatus,
	WorkflowHandler,
	WorkflowHandlerConfig,
	WorkflowStep,
	WorkflowStepOptions,
	WorkflowTriggerResult,
} from "./workflow.js";

// Ploy core types
export type {
	TimerHandler,
	ExecutionContext,
	FetchHandler,
	MessageHandler,
	Ploy,
	PloyHandler,
	WorkflowHandlers,
} from "./ploy.js";

// Timer types
export type { TimerBinding, TimerEvent, TimerOptions } from "./timer.js";

// Cache types
export type { CacheBinding, CacheSetOptions } from "./cache.js";

// State types
export type {
	KVNamespace,
	KVNamespaceGetOptions,
	KVNamespaceGetMethodOptions,
	KVNamespaceGetWithMetadataResult,
	KVNamespaceListKey,
	KVNamespaceListOptions,
	KVNamespaceListResult,
	KVNamespacePutOptions,
	StateBinding,
	StateUpdateDoc,
} from "./state.js";

// File Storage types
export type {
	FileStorageBinding,
	FileStorageGetOptions,
	FileStorageHttpMetadata,
	FileStorageObject,
	FileStorageObjectBody,
	FileStorageKey,
	FileStorageListResult,
	FileStoragePutOptions,
	FileStorageListOptions,
	FileStorageRange,
	FileStorageSignedUrl,
	FileStorageSignedUrlOptions,
	FileStorageValue,
} from "./fs.js";

// Sandbox types
export type {
	SandboxBinding,
	SandboxClient,
	SandboxSession,
	SandboxSessionOptions,
	SandboxExecResult,
	SandboxExecOptions,
	SandboxFileEntry,
	SandboxDeletion,
	SandboxDeletionState,
	SandboxGitCheckoutOptions,
	SandboxProcessInfo,
	SandboxProcessOptions,
	SandboxResourceRecord,
	SandboxStopOptions,
	SandboxStopResult,
	SandboxStartCheck,
} from "./sandbox.js";

// Service binding types
export type { ServiceBinding } from "./service.js";

// Scheduled/Cron types
export type {
	ScheduledEvent,
	ScheduledHandler,
	ScheduledPlatformContext,
} from "./scheduled.js";

// Auth types
export type {
	AfterEmailVerifiedEvent,
	AfterIdentityLinkedEvent,
	AfterIdentityRevokedEvent,
	AfterPasswordChangeEvent,
	AfterPasswordResetEvent,
	AfterSignInEvent,
	AfterSignOutEvent,
	AfterSignUpEvent,
	AuthHookEventBase,
	AuthHookRejection,
	AuthHooks,
	AuthMethod,
	AuthProvider,
	BeforeSignInEvent,
	BeforeSignInResult,
	BeforeSignUpEvent,
	BeforeSignUpResult,
	PloyAuth,
	PloyAuthProvider,
	PloyAuthEmailCodeOptions,
	PloyAuthPasswordSignInOptions,
	PloyAuthPasswordSignInResult,
	PloyAuthRedirectOptions,
	PloyAuthRequestOptions,
	PloyAuthSession,
	PloyAuthSignInResult,
	PloyAuthSignUpOptions,
	PloyAuthSignUpResult,
	PloyIdTokenProvider,
	PloyIdTokenSignInInput,
	PloyProviderToken,
	PloyUser,
	PloyUserSignInMethods,
} from "./auth.js";

// Email types
export type {
	EmailBinding,
	EmailError,
	EmailErrorCode,
	EmailHandler,
	EmailReplyOptions,
	EmailSendOptions,
	EmailSendResult,
	PloyEmailMessage,
} from "./email.js";

// AI binding types
export type {
	Ai,
	AiGateway,
	AiGatewayOptions,
	AiGatewayRetries,
	AiRunOptions,
	AiDelegationOptions,
	AiDelegationResult,
	AiRevocationResult,
} from "./ai.js";
