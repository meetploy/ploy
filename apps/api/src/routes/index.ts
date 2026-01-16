import { OpenAPIHono } from "@hono/zod-openapi";

import { apiAuth as auth } from "@/auth/config.js";

import analyticsRoutes from "./analytics.js";
import backupRoutes from "./backup.js";
import billing from "./billing.js";
import customDomains from "./custom-domains.js";
import dbRoutes from "./db.js";
import { deployments } from "./deployments.js";
import dnsRecords from "./dns-records.js";
import environmentVariables from "./environment-variables.js";
import { github } from "./github.js";
import { invitations } from "./invitations.js";
import { inviteCodes } from "./invite-codes.js";
import orgAnalyticsRoutes from "./org-analytics.js";
import organizationDomains from "./organization-domains.js";
import organization from "./organization.js";
import projects from "./projects.js";
import queueRoutes from "./queues.js";
import { repositories } from "./repositories.js";
import { user } from "./user.js";
import workflowRoutes from "./workflows.js";

import type { ServerTypes } from "@/vars.js";

export const routes = new OpenAPIHono<ServerTypes>();

// Middleware to verify authentication
routes.use("/*", async (c, next) => {
	const session = await auth.api.getSession({ headers: c.req.raw.headers });

	if (!session?.user) {
		return c.json({ message: "Unauthorized" }, 401);
	}

	c.set("user", session.user);
	c.set("session", session.session);

	return await next();
});

routes.route("/user", user);
routes.route("/projects", projects);
routes.route("/repositories", repositories);
routes.route("/deployments", deployments);
routes.route("/github", github);
routes.route("/orgs", organization);
routes.route("/orgs", invitations);
routes.route("/invite-codes", inviteCodes);
routes.route("/custom-domains", customDomains);
routes.route("/environment-variables", environmentVariables);
routes.route("/billing", billing);
routes.route("/projects", dbRoutes);
routes.route("/projects", queueRoutes);
routes.route("/projects", workflowRoutes);
routes.route("/projects", analyticsRoutes);
routes.route("/orgs", dbRoutes);
routes.route("/orgs", organizationDomains);
routes.route("/orgs", dnsRecords);
routes.route("/orgs", backupRoutes);
routes.route("/orgs", orgAnalyticsRoutes);
