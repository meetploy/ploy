import {
	boolean,
	index,
	integer,
	jsonb,
	pgTable,
	real,
	text,
	timestamp,
} from "drizzle-orm/pg-core";
import { customAlphabet } from "nanoid";

const generate = customAlphabet(
	"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
);

export const shortid = (size = 20) => generate(size);

export const lock = pgTable("lock", {
	id: text().primaryKey().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	key: text().notNull().unique(),
});

export const user = pgTable("user", {
	id: text().primaryKey().$defaultFn(shortid),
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
});

export const session = pgTable(
	"session",
	{
		id: text().primaryKey().$defaultFn(shortid),
		expiresAt: timestamp().notNull().defaultNow(),
		token: text().notNull().unique(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		ipAddress: text(),
		userAgent: text(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(table) => [index("session_user_id_idx").on(table.userId)],
);

export const account = pgTable(
	"account",
	{
		id: text().primaryKey().$defaultFn(shortid),
		accountId: text().notNull(),
		providerId: text().notNull(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		accessToken: text(),
		refreshToken: text(),
		idToken: text(),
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

export const verification = pgTable("verification", {
	id: text().primaryKey().$defaultFn(shortid),
	identifier: text().notNull(),
	value: text().notNull(),
	expiresAt: timestamp().notNull().defaultNow(),
	createdAt: timestamp(),
	updatedAt: timestamp().$onUpdate(() => new Date()),
});

export const organization = pgTable("organization", {
	id: text().primaryKey().notNull().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	name: text().notNull(),
	status: text({
		enum: ["active", "inactive", "deleted"],
	}).default("active"),
	plan: text({
		enum: ["free", "pro"],
	})
		.notNull()
		.default("free"),
});

export const userOrganization = pgTable(
	"user_organization",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("user_organization_user_id_idx").on(table.userId),
		index("user_organization_organization_id_idx").on(table.organizationId),
	],
);

export const project = pgTable(
	"project",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		repositoryId: text().references(() => repository.id, {
			onDelete: "cascade",
		}),
		description: text(),
		visibility: text({
			enum: ["public", "private"],
		})
			.notNull()
			.default("public"),
		status: text({
			enum: ["active", "inactive", "deleted"],
		}).default("active"),
		kind: text({
			enum: ["static", "dynamic"],
		})
			.notNull()
			.default("static"),
		deploymentUrl: text().unique().notNull(),
		latestDeploymentId: text(),
	},
	(table) => [
		index("project_organization_id_idx").on(table.organizationId),
		index("project_repository_id_idx").on(table.repositoryId),
		index("project_deployment_url_idx").on(table.deploymentUrl),
		index("project_latest_deployment_id_idx").on(table.latestDeploymentId),
	],
);

export const passkey = pgTable(
	"passkey",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text(),
		publicKey: text().notNull(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		credentialID: text().notNull(),
		counter: integer().notNull(),
		deviceType: text(),
		backedUp: boolean(),
		transports: text(),
	},
	(table) => [index("passkey_user_id_idx").on(table.userId)],
);

export const repository = pgTable(
	"repository",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		githubId: integer().notNull().unique(), // GitHub repository ID
		name: text().notNull(), // Repository name (e.g., "my-repo")
		fullName: text().notNull(), // Full name (e.g., "owner/my-repo")
		description: text(), // Repository description
		private: boolean().notNull().default(false), // Is repository private
		defaultBranch: text().notNull().default("main"), // Default branch
		language: text(), // Primary language
		stargazersCount: integer().notNull().default(0),
		forksCount: integer().notNull().default(0),
		openIssuesCount: integer().notNull().default(0),
		url: text().notNull(), // GitHub repository URL
		cloneUrl: text().notNull(), // Git clone URL
		sshUrl: text().notNull(), // SSH clone URL
		pushedAt: timestamp(), // Last push time
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		githubInstallationId: text().references(() => githubInstallation.id, {
			onDelete: "set null",
		}),
		status: text({
			enum: ["active", "archived", "removed"],
		})
			.notNull()
			.default("active"),
		syncEnabled: boolean().notNull().default(true), // Whether to sync documentation
		lastSyncAt: timestamp(), // Last successful sync
	},
	(table) => [
		index("repository_user_id_idx").on(table.userId),
		index("repository_github_id_idx").on(table.githubId),
		index("repository_full_name_idx").on(table.fullName),
		index("repository_github_installation_id_idx").on(
			table.githubInstallationId,
		),
	],
);

export const deployment = pgTable(
	"deployment",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		commitSha: text().notNull(),
		commitMessage: text(),
		branch: text().notNull().default("main"),
		status: text({
			enum: [
				"pending",
				"syncing",
				"building",
				"uploading",
				"success",
				"failure",
				"timeout",
			],
		})
			.notNull()
			.default("pending"),
		errorMessage: text(),
		filesProcessed: integer().notNull().default(0),
		uploadedFiles: integer().notNull().default(0),
		baseUrl: text(),
		url: text().notNull(),
		buildLogs: text(),
		startedAt: timestamp(),
		completedAt: timestamp(),
	},
	(table) => [
		index("deployment_project_id_idx").on(table.projectId),
		index("deployment_commit_sha_idx").on(table.commitSha),
		index("deployment_branch_idx").on(table.branch),
		index("deployment_status_idx").on(table.status),
		index("deployment_created_at_idx").on(table.createdAt),
		index("deployment_url_idx").on(table.url),
	],
);

export const githubWebhook = pgTable(
	"github_webhook",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		githubId: text().notNull(), // GitHub webhook ID
		repositoryId: text()
			.notNull()
			.references(() => repository.id, { onDelete: "cascade" }),
		eventType: text().notNull(), // GitHub event type (push, pull_request, etc.)
		action: text(), // Specific action within event type
		deliveryId: text().notNull().unique(), // GitHub delivery ID for deduplication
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

export const installation = pgTable("installation", {
	id: text().primaryKey().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	uuid: text().notNull().unique(),
	type: text().notNull(), // e.g., "self-host", "cloud"
});

export const githubInstallation = pgTable(
	"github_installation",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		githubInstallationId: integer().notNull().unique(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		githubAccountId: text().notNull(),
		githubAccountLogin: text().notNull(),
		appId: integer(),
		appSlug: text(),
		targetType: text(),
		permissions: jsonb(),
		events: jsonb(),
		suspendedAt: timestamp(),
	},
	(table) => [
		index("github_installation_user_id_idx").on(table.userId),
		index("github_installation_github_id_idx").on(table.githubInstallationId),
	],
);

export const deploymentLog = pgTable(
	"deployment_log",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		deploymentId: text()
			.notNull()
			.references(() => deployment.id, { onDelete: "cascade" }),
		level: text({
			enum: ["info", "error", "warning"],
		})
			.notNull()
			.default("info"),
		message: text().notNull(),
		command: text(),
	},
	(table) => [
		index("deployment_log_deployment_id_idx").on(table.deploymentId),
		index("deployment_log_created_at_idx").on(table.createdAt),
	],
);

export const inviteCode = pgTable(
	"invite_code",
	{
		id: text().primaryKey().$defaultFn(shortid),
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

export const inviteCodeUsage = pgTable(
	"invite_code_usage",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		inviteCodeId: text()
			.notNull()
			.references(() => inviteCode.id, { onDelete: "cascade" }),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		usedAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		index("invite_code_usage_invite_code_id_idx").on(table.inviteCodeId),
		index("invite_code_usage_user_id_idx").on(table.userId),
	],
);

export const liveLog = pgTable(
	"live_log",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		deploymentId: text()
			.notNull()
			.references(() => deployment.id, { onDelete: "cascade" }),
		requestUrl: text().notNull(),
		level: text({
			enum: ["log", "warn", "error", "info", "debug"],
		})
			.notNull()
			.default("log"),
		message: jsonb().notNull(),
		metadata: jsonb(),
		timestamp: timestamp().notNull().defaultNow(),
	},
	(table) => [
		index("live_log_deployment_id_idx").on(table.deploymentId),
		index("live_log_created_at_idx").on(table.createdAt),
		index("live_log_timestamp_idx").on(table.timestamp),
	],
);

export const requestLog = pgTable(
	"request_log",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		deploymentId: text()
			.notNull()
			.references(() => deployment.id, { onDelete: "cascade" }),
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
	},
	(table) => [
		index("request_log_deployment_id_idx").on(table.deploymentId),
		index("request_log_created_at_idx").on(table.createdAt),
		index("request_log_timestamp_idx").on(table.timestamp),
		index("request_log_method_idx").on(table.method),
	],
);
