import { defineRelations } from "drizzle-orm";

import * as schema from "./schema.js";

export const relations = defineRelations(schema, (r) => ({
	user: {
		sessions: r.many.session({
			from: r.user.id,
			to: r.session.userId,
		}),
		accounts: r.many.account({
			from: r.user.id,
			to: r.account.userId,
		}),
		repositories: r.many.repository({
			from: r.user.id,
			to: r.repository.userId,
		}),
		passkeys: r.many.passkey({
			from: r.user.id,
			to: r.passkey.userId,
		}),
	},
	session: {
		user: r.one.user({
			from: r.session.userId,
			to: r.user.id,
		}),
	},
	account: {
		user: r.one.user({
			from: r.account.userId,
			to: r.user.id,
		}),
	},
	repository: {
		user: r.one.user({
			from: r.repository.userId,
			to: r.user.id,
		}),
		mdxFiles: r.many.mdxFile({
			from: r.repository.id,
			to: r.mdxFile.repositoryId,
		}),
	},
	mdxFile: {
		repository: r.one.repository({
			from: r.mdxFile.repositoryId,
			to: r.repository.id,
		}),
	},
	passkey: {
		user: r.one.user({
			from: r.passkey.userId,
			to: r.user.id,
		}),
	},
}));
