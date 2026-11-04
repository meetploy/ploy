import { apiAuth } from "@/auth/config.js";
import { createRepositoryBrokerRoutes } from "@/routes/repository-broker.js";

import { db } from "@meetploy/db";

import { nativeUserinfo } from "./native-oauth.js";

export const repositoryBrokerRoutes = createRepositoryBrokerRoutes({
	nativeUserinfo: (token, clientId) => nativeUserinfo(token, clientId, []),
	registration: async (clientId) =>
		(await db.query.nativeOauthClient.findFirst({
			where: { clientId, deletedAt: { isNull: true } },
		})) ?? null,
	browserUser: async (request) => {
		if (
			!request.headers.has("cookie") ||
			request.headers.has("authorization")
		) {
			return null;
		}
		const session = await apiAuth.api.getSession({ headers: request.headers });
		if (!session?.user || session.session.expiresAt <= new Date()) {
			return null;
		}
		return { id: session.user.id };
	},
});
