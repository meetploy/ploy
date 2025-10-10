import { defineRelations } from "drizzle-orm";

import * as schema from "./schema.js";

export const relations = defineRelations(schema, (r) => ({
	user: {
		userOrganizations: r.many.userOrganization(),
		passkeys: r.many.passkey({
			from: r.user.id,
			to: r.passkey.userId,
		}),
		repositories: r.many.repository({
			from: r.user.id,
			to: r.repository.userId,
		}),
		githubInstallations: r.many.githubInstallation({
			from: r.user.id,
			to: r.githubInstallation.userId,
		}),
	},
	organization: {
		userOrganizations: r.many.userOrganization(),
		projects: r.many.project(),
	},
	userOrganization: {
		user: r.one.user({
			from: r.userOrganization.userId,
			to: r.user.id,
		}),
		organization: r.one.organization({
			from: r.userOrganization.organizationId,
			to: r.organization.id,
		}),
	},
	project: {
		organization: r.one.organization({
			from: r.project.organizationId,
			to: r.organization.id,
		}),
		repository: r.one.repository({
			from: r.project.repositoryId,
			to: r.repository.id,
		}),
	},
	passkey: {
		user: r.one.user({
			from: r.passkey.userId,
			to: r.user.id,
		}),
	},
	repository: {
		user: r.one.user({
			from: r.repository.userId,
			to: r.user.id,
		}),
		githubInstallation: r.one.githubInstallation({
			from: r.repository.githubInstallationId,
			to: r.githubInstallation.id,
		}),
		projects: r.many.project({
			from: r.repository.id,
			to: r.project.repositoryId,
		}),
		webhooks: r.many.githubWebhook({
			from: r.repository.id,
			to: r.githubWebhook.repositoryId,
		}),
		deployments: r.many.deployment({
			from: r.repository.id,
			to: r.deployment.repositoryId,
		}),
	},
	githubInstallation: {
		user: r.one.user({
			from: r.githubInstallation.userId,
			to: r.user.id,
		}),
		repositories: r.many.repository({
			from: r.githubInstallation.id,
			to: r.repository.githubInstallationId,
		}),
	},
	githubWebhook: {
		repository: r.one.repository({
			from: r.githubWebhook.repositoryId,
			to: r.repository.id,
		}),
	},
	deployment: {
		repository: r.one.repository({
			from: r.deployment.repositoryId,
			to: r.repository.id,
		}),
		logs: r.many.deploymentLog({
			from: r.deployment.id,
			to: r.deploymentLog.deploymentId,
		}),
	},
	deploymentLog: {
		deployment: r.one.deployment({
			from: r.deploymentLog.deploymentId,
			to: r.deployment.id,
		}),
	},
}));
