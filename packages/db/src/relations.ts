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
		invitations: r.many.organizationInvitation({
			from: r.organization.id,
			to: r.organizationInvitation.organizationId,
		}),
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
		deployments: r.many.deployment({
			from: r.project.id,
			to: r.deployment.projectId,
		}),
		latestDeployment: r.one.deployment({
			from: r.project.latestDeploymentId,
			to: r.deployment.id,
		}),
		customDomains: r.many.customDomain({
			from: r.project.id,
			to: r.customDomain.projectId,
		}),
		environmentVariables: r.many.environmentVariable({
			from: r.project.id,
			to: r.environmentVariable.projectId,
		}),
		queueMessages: r.many.queueMessage({
			from: r.project.id,
			to: r.queueMessage.projectId,
		}),
		workflowExecutions: r.many.workflowExecution({
			from: r.project.id,
			to: r.workflowExecution.projectId,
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
		project: r.one.project({
			from: r.deployment.projectId,
			to: r.project.id,
		}),
		logs: r.many.deploymentLog({
			from: r.deployment.id,
			to: r.deploymentLog.deploymentId,
		}),
		liveLogs: r.many.liveLog({
			from: r.deployment.id,
			to: r.liveLog.deploymentId,
		}),
		requestLogs: r.many.requestLog({
			from: r.deployment.id,
			to: r.requestLog.deploymentId,
		}),
	},
	deploymentLog: {
		deployment: r.one.deployment({
			from: r.deploymentLog.deploymentId,
			to: r.deployment.id,
		}),
	},
	liveLog: {
		deployment: r.one.deployment({
			from: r.liveLog.deploymentId,
			to: r.deployment.id,
		}),
	},
	requestLog: {
		deployment: r.one.deployment({
			from: r.requestLog.deploymentId,
			to: r.deployment.id,
		}),
	},
	customDomain: {
		project: r.one.project({
			from: r.customDomain.projectId,
			to: r.project.id,
		}),
	},
	environmentVariable: {
		project: r.one.project({
			from: r.environmentVariable.projectId,
			to: r.project.id,
		}),
	},
	organizationInvitation: {
		organization: r.one.organization({
			from: r.organizationInvitation.organizationId,
			to: r.organization.id,
		}),
		invitedBy: r.one.user({
			from: r.organizationInvitation.invitedById,
			to: r.user.id,
		}),
		acceptedByUser: r.one.user({
			from: r.organizationInvitation.acceptedByUserId,
			to: r.user.id,
		}),
	},
	internalUsageLog: {
		organization: r.one.organization({
			from: r.internalUsageLog.organizationId,
			to: r.organization.id,
		}),
		project: r.one.project({
			from: r.internalUsageLog.projectId,
			to: r.project.id,
		}),
		user: r.one.user({
			from: r.internalUsageLog.userId,
			to: r.user.id,
		}),
	},
	queueMessage: {
		project: r.one.project({
			from: r.queueMessage.projectId,
			to: r.project.id,
		}),
		deliveries: r.many.queueMessageDelivery({
			from: r.queueMessage.id,
			to: r.queueMessageDelivery.messageId,
		}),
	},
	queueMessageDelivery: {
		message: r.one.queueMessage({
			from: r.queueMessageDelivery.messageId,
			to: r.queueMessage.id,
		}),
		deployment: r.one.deployment({
			from: r.queueMessageDelivery.deploymentId,
			to: r.deployment.id,
		}),
	},
	workflowExecution: {
		project: r.one.project({
			from: r.workflowExecution.projectId,
			to: r.project.id,
		}),
		stepExecutions: r.many.workflowStepExecution({
			from: r.workflowExecution.id,
			to: r.workflowStepExecution.workflowExecutionId,
		}),
	},
	workflowStepExecution: {
		workflowExecution: r.one.workflowExecution({
			from: r.workflowStepExecution.workflowExecutionId,
			to: r.workflowExecution.id,
		}),
	},
	d1UsageLog: {
		organization: r.one.organization({
			from: r.d1UsageLog.organizationId,
			to: r.organization.id,
		}),
		project: r.one.project({
			from: r.d1UsageLog.projectId,
			to: r.project.id,
		}),
	},
}));
