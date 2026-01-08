// Auto-generated migrations file - run `pnpm generate` to regenerate
// This file embeds the migrations so they can run in the worker runtime

export interface Migration {
	sql: string[];
	folderMillis: number;
	hash: string;
}

export const migrations: Migration[] = [
	{
		// 0000_mute_calypso.sql
		sql: [
			`CREATE TABLE \`users\` (
	\`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	\`name\` text NOT NULL,
	\`email\` text NOT NULL,
	\`created_at\` integer
);`,
			`CREATE UNIQUE INDEX \`users_email_unique\` ON \`users\` (\`email\`);`,
		],
		folderMillis: 1767910111060,
		hash: "1d0d1ae7bdf51c1f437f5b80ac9ebb6515a6715a40da4bbf2e5f80e1dd2df1af",
	},
];
