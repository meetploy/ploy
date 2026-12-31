import { apiAuth as auth } from "@/auth/config.js";
import { requireActiveAccount } from "@/middleware/activation.js";
import { pauseActions } from "@/middleware/paused-actions.js";
import { createExecutionInitialGateway } from "@/services/execution-initial.js";
import { executionRegistrationGateway } from "@/services/execution-registration.js";
import { relayPrivateProfiles } from "@/services/private-profiles.js";
import { repositoryBrokerRoutes } from "@/services/repository-broker-native.js";

import { db } from "@meetploy/db";

import adminAuth from "./admin-auth.js";
import adminEmail from "./admin-email.js";
import adminInviteCodes from "./admin-invite-codes.js";
import adminOrganizations from "./admin-organizations.js";
import adminProcesses from "./admin-processes.js";
import adminStats from "./admin-stats.js";
import agent from "./agent.js";
import { aiManagementRoutes } from "./ai-management.js";
import analyticsRoutes from "./analytics.js";
import billing from "./billing.js";
import cacheRoutes from "./cache.js";
import cronRoutes from "./crons.js";
import customDomains from "./custom-domains.js";
import dbRoutes from "./db.js";
import deployButton from "./deploy-button.js";
import { deploymentAccess } from "./deployment-access.js";
import { deployments } from "./deployments.js";
import { devAiRoutes } from "./dev-ai.js";
import dnsRecords from "./dns-records.js";
import emailDmarc from "./email-dmarc.js";
import email from "./email.js";
import environmentVariables from "./environment-variables.js";
import fsRoutes from "./fs.js";
import { github } from "./github.js";
import { invitations } from "./invitations.js";
import { nativeOauthClients } from "./oauth-native-clients.js";
import orgAnalyticsRoutes from "./org-analytics.js";
import organizationDomains from "./organization-domains.js";
import organization from "./organization.js";
import { previewNotice } from "./preview-notice.js";
import { createPrivateProfileRoutes } from "./private-profiles.js";
import { productAnalyticsQueryRoutes } from "./product-analytics-query.js";
import { productAnalyticsRevenueRoutes } from "./product-analytics-revenue.js";
import { productAnalyticsRoutes } from "./product-analytics.js";
import projectErrorAlertsRoutes from "./project-error-alerts.js";
import projectErrorsRoutes from "./project-errors.js";
import { projectSource } from "./project-source.js";
import projects from "./projects.js";
import queueRoutes from "./queues.js";
import { repositories } from "./repositories.js";
import { createRepositoryBrokerPublicGateway } from "./repository-broker.js";
import { sandboxOperationRoutes } from "./sandbox-operations.js";
import { sandboxPolicyRoutes } from "./sandbox-policy.js";
import { sandboxRecipeRoutes } from "./sandbox-recipes.js";
import sandboxRoutes from "./sandboxes.js";
import search from "./search.js";
import stateRoutes from "./state.js";
import { storageRepositories } from "./storage-repositories.js";
import { userInvitations } from "./user-invitations.js";
import { user } from "./user.js";
import { vercel } from "./vercel.js";
import { webAnalyticsRoutes } from "./web-analytics.js";
import workflowRoutes from "./workflows.js";

export const routes = createRepositoryBrokerPublicGateway(
	repositoryBrokerRoutes.publicRoutes,
)
	.route("/execution-backends", executionRegistrationGateway)
	.route("/execution-backends", createExecutionInitialGateway());

pauseActions(routes);

// Middleware to verify authentication
routes.use("/*", async (c, next) => {
	// First, check for Bearer token in Authorization header (CLI auth)
	const authHeader = c.req.header("authorization");
	if (authHeader?.startsWith("Bearer ")) {
		const token = authHeader.slice(7);

		// Look up session by token directly
		const session = await db.query.session.findFirst({
			where: {
				token,
			},
		});

		if (session && session.expiresAt > new Date()) {
			const user = await db.query.user.findFirst({
				where: {
					id: session.userId,
				},
			});

			if (user) {
				// Cast to match better-auth's expected user type
				c.set("user", {
					id: user.id,
					name: user.name ?? "",
					email: user.email,
					emailVerified: user.emailVerified,
					createdAt: user.createdAt,
					updatedAt: user.updatedAt,
					image: user.image,
				});
				c.set("session", session);
				await next();
				return;
			}
		}
	}

	// Fall back to cookie-based session (web UI auth)
	const session = await auth.api.getSession({ headers: c.req.raw.headers });

	if (!session?.user) {
		return c.json({ message: "Unauthorized" }, 401);
	}

	c.set("user", session.user);
	c.set("session", session.session);

	await next();
	return undefined;
});

routes.use("/*", requireActiveAccount());

routes.route("/user", user);
routes.route("/user", userInvitations);
routes.route("/projects", projects);
routes.route("/projects", devAiRoutes);
routes.route("/repositories", repositories);
routes.route("/projects", projectSource);
routes.route("/projects", previewNotice);
routes.route("/orgs", storageRepositories);
routes.route("/deployments", deployments);
routes.route("/deployment-access", deploymentAccess);
routes.route("/deploy-button", deployButton);
routes.route("/github", github);
routes.route("/orgs", organization);
routes.route("/orgs", invitations);
routes.route("/custom-domains", customDomains);
routes.route("/environment-variables", environmentVariables);
routes.route("/billing", billing);
routes.route("/projects", dbRoutes);
routes.route("/projects", queueRoutes);
routes.route("/projects", workflowRoutes);
routes.route("/projects", cronRoutes);
routes.route("/projects", stateRoutes);
routes.route("/projects", sandboxRoutes);
routes.route("/projects", cacheRoutes);
routes.route("/projects", fsRoutes);
routes.route("/projects", analyticsRoutes);
routes.route("/projects", projectErrorsRoutes);
routes.route("/projects", projectErrorAlertsRoutes);
routes.route("/orgs", dbRoutes);
routes.route("/orgs", stateRoutes);
routes.route("/orgs", cacheRoutes);
routes.route("/orgs", fsRoutes);
routes.route("/orgs", organizationDomains);
routes.route("/orgs", dnsRecords);
routes.route("/orgs", email);
routes.route("/orgs", emailDmarc);
routes.route("/orgs", orgAnalyticsRoutes);
routes.route("/vercel", vercel);
routes.route("/agent", agent);
routes.route("/search", search);
// Everything under /admin is gated on ADMIN_FULL_ACCESS_EMAILS by `adminMiddleware`,
// which each of these routers applies to itself. Admin-only endpoints belong
// here rather than behind a per-route check somewhere else in the tree.
routes.route("/orgs", aiManagementRoutes);
routes.route("/orgs", nativeOauthClients);
routes.route("/projects", sandboxPolicyRoutes);
routes.route("/projects", sandboxRecipeRoutes);
routes.route("/admin", adminStats);
routes.route("/projects", sandboxOperationRoutes);
routes.route("/orgs", repositoryBrokerRoutes.managementRoutes);
routes.route("/projects", createPrivateProfileRoutes(relayPrivateProfiles));
routes.route("/projects", productAnalyticsRoutes);
routes.route("/projects", productAnalyticsQueryRoutes);
routes.route("/projects", productAnalyticsRevenueRoutes);
routes.route("/projects", webAnalyticsRoutes);
routes.route("/admin", adminOrganizations);
routes.route("/admin", adminProcesses);
routes.route("/admin", adminInviteCodes);
routes.route("/admin", adminEmail);
routes.route("/admin", adminAuth);
