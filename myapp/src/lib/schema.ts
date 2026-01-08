import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const userSession = pgTable("user_session", {
	id: text("id").primaryKey(),
	ployUserId: text("ploy_user_id").notNull(),
	ploySessionToken: text("ploy_session_token").notNull(),
	email: text("email").notNull(),
	name: text("name"),
	expiresAt: timestamp("expires_at").notNull(),
	createdAt: timestamp("created_at").defaultNow().notNull(),
});
