import {
	boolean,
	index,
	pgTable,
	text,
	timestamp,
	unique,
} from "drizzle-orm/pg-core";
import { customAlphabet } from "nanoid";

const generate = customAlphabet(
	"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
);

export const shortid = (size = 20) => generate(size);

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
	githubId: text().unique(),
	githubUsername: text(),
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

export const repository = pgTable(
	"repository",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		fullName: text().notNull(), // owner/repo
		description: text(),
		githubId: text().notNull().unique(),
		isPrivate: boolean().notNull().default(false),
		defaultBranch: text().notNull().default("main"),
		cloneUrl: text().notNull(),
		lastSyncAt: timestamp(),
		syncStatus: text({
			enum: ["pending", "syncing", "completed", "failed"],
		})
			.notNull()
			.default("pending"),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		status: text({
			enum: ["active", "inactive", "deleted"],
		}).default("active"),
	},
	(table) => [
		index("repository_user_id_idx").on(table.userId),
		unique().on(table.githubId, table.userId),
	],
);

export const mdxFile = pgTable(
	"mdx_file",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		path: text().notNull(), // File path within the repository
		title: text(),
		content: text().notNull(),
		sha: text().notNull(), // Git SHA for change tracking
		repositoryId: text()
			.notNull()
			.references(() => repository.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("mdx_file_repository_id_idx").on(table.repositoryId),
		unique().on(table.repositoryId, table.path),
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
		counter: text().notNull(),
		deviceType: text(),
		backedUp: boolean(),
		transports: text(),
	},
	(table) => [index("passkey_user_id_idx").on(table.userId)],
);
