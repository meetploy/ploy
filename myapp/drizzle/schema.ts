import { relations } from "drizzle-orm";
import { pgTable, text, timestamp, index } from "drizzle-orm/pg-core";

export const user = pgTable("user", {
	id: text().primaryKey(),
	email: text().notNull().unique(),
	name: text(),
	image: text(),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
});

export const userRelations = relations(user, ({ many }) => ({
	sessions: many(session),
}));

export const session = pgTable(
	"session",
	{
		id: text()
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		accessToken: text().notNull(),
		expiresAt: timestamp().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [index("session_user_id_idx").on(table.userId)],
);

export const sessionRelations = relations(session, ({ one }) => ({
	user: one(user, {
		fields: [session.userId],
		references: [user.id],
	}),
}));
