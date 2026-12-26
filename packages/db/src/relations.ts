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
		emailAccess: r.one.emailAccess({
			from: r.organization.id,
			to: r.emailAccess.organizationId,
		}),
		emailDomains: r.many.emailDomain({
			from: r.organization.id,
			to: r.emailDomain.organizationId,
		}),
		invitations: r.many.organizationInvitation({
			from: r.organization.id,
			to: r.organizationInvitation.organizationId,
		}),
		databases: r.many.database({
			from: r.organization.id,
			to: r.database.organizationId,
		}),
		queues: r.many.queue({
			from: r.organization.id,
			to: r.queue.organizationId,
		}),
		workflows: r.many.workflow({
			from: r.organization.id,
			to: r.workflow.organizationId,
		}),
		states: r.many.state({
			from: r.organization.id,
			to: r.state.organizationId,
		}),
		sandboxes: r.many.sandbox({
			from: r.organization.id,
			to: r.sandbox.organizationId,
		}),
		fileStorages: r.many.fileStorage({
			from: r.organization.id,
			to: r.fileStorage.organizationId,
		}),
		timers: r.many.timer({
			from: r.organization.id,
			to: r.timer.organizationId,
		}),
		domains: r.many.organizationDomain({
			from: r.organization.id,
			to: r.organizationDomain.organizationId,
		}),
		repositories: r.many.repository({
			from: r.organization.id,
			to: r.repository.organizationId,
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
	projectRequestLogsChange: {
		user: r.one.user({
			from: r.projectRequestLogsChange.userId,
			to: r.user.id,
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
		databaseBindings: r.many.projectDatabaseBinding({
			from: r.project.id,
			to: r.projectDatabaseBinding.projectId,
		}),
		queueBindings: r.many.projectQueueBinding({
			from: r.project.id,
			to: r.projectQueueBinding.projectId,
		}),
		workflowBindings: r.many.projectWorkflowBinding({
			from: r.project.id,
			to: r.projectWorkflowBinding.projectId,
		}),
		cacheBindings: r.many.projectCacheBinding({
			from: r.project.id,
			to: r.projectCacheBinding.projectId,
		}),
		stateBindings: r.many.projectStateBinding({
			from: r.project.id,
			to: r.projectStateBinding.projectId,
		}),
		sandboxBindings: r.many.projectSandboxBinding({
			from: r.project.id,
			to: r.projectSandboxBinding.projectId,
		}),
		serviceBindings: r.many.projectServiceBinding({
			from: r.project.id,
			to: r.projectServiceBinding.projectId,
		}),
		consumedByServiceBindings: r.many.projectServiceBinding({
			from: r.project.id,
			to: r.projectServiceBinding.targetProjectId,
		}),
		sandboxes: r.many.sandbox({
			from: r.project.id,
			to: r.sandbox.projectId,
		}),
		fileStorageBindings: r.many.projectFileStorageBinding({
			from: r.project.id,
			to: r.projectFileStorageBinding.projectId,
		}),
		timerBindings: r.many.projectTimerBinding({
			from: r.project.id,
			to: r.projectTimerBinding.projectId,
		}),
		cronBindings: r.many.projectCronBinding({
			from: r.project.id,
			to: r.projectCronBinding.projectId,
		}),
		authBinding: r.one.projectAuthBinding({
			from: r.project.id,
			to: r.projectAuthBinding.projectId,
		}),
		emailBinding: r.one.projectEmailBinding({
			from: r.project.id,
			to: r.projectEmailBinding.projectId,
		}),
		sourceMigrations: r.many.sourceMigration({
			from: r.project.id,
			to: r.sourceMigration.projectId,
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
		organization: r.one.organization({
			from: r.repository.organizationId,
			to: r.organization.id,
		}),
		storageWebhooks: r.many.storageWebhook({
			from: r.repository.id,
			to: r.storageWebhook.repositoryId,
		}),
	},
	storageWebhook: {
		repository: r.one.repository({
			from: r.storageWebhook.repositoryId,
			to: r.repository.id,
		}),
	},
	sourceMigration: {
		project: r.one.project({
			from: r.sourceMigration.projectId,
			to: r.project.id,
		}),
		organization: r.one.organization({
			from: r.sourceMigration.organizationId,
			to: r.organization.id,
		}),
		requestedBy: r.one.user({
			from: r.sourceMigration.requestedByUserId,
			to: r.user.id,
		}),
		fromRepository: r.one.repository({
			from: r.sourceMigration.fromRepositoryId,
			to: r.repository.id,
		}),
		toRepository: r.one.repository({
			from: r.sourceMigration.toRepositoryId,
			to: r.repository.id,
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
		logs: r.many.buildLog({
			from: r.deployment.id,
			to: r.buildLog.deploymentId,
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
	buildLog: {
		deployment: r.one.deployment({
			from: r.buildLog.deploymentId,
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
	oauthAuthorizationCode: {
		user: r.one.user({
			from: r.oauthAuthorizationCode.userId,
			to: r.user.id,
		}),
	},
	dbUsageLog: {
		organization: r.one.organization({
			from: r.dbUsageLog.organizationId,
			to: r.organization.id,
		}),
		database: r.one.database({
			from: r.dbUsageLog.databaseId,
			to: r.database.id,
		}),
	},
	database: {
		organization: r.one.organization({
			from: r.database.organizationId,
			to: r.organization.id,
		}),
		placement: r.one.databasePlacement({
			from: r.database.id,
			to: r.databasePlacement.databaseId,
		}),
		bindings: r.many.projectDatabaseBinding({
			from: r.database.id,
			to: r.projectDatabaseBinding.databaseId,
		}),
		authBindings: r.many.projectAuthBinding({
			from: r.database.id,
			to: r.projectAuthBinding.databaseId,
		}),
		queryInsights: r.many.queryInsightsAggregate({
			from: r.database.id,
			to: r.queryInsightsAggregate.databaseId,
		}),
		queryPlanSamples: r.many.queryPlanSample({
			from: r.database.id,
			to: r.queryPlanSample.databaseId,
		}),
	},
	storageGroup: {
		replicas: r.many.storageGroupReplica({
			from: r.storageGroup.id,
			to: r.storageGroupReplica.storageGroupId,
		}),
		databasePlacements: r.many.databasePlacement({
			from: r.storageGroup.id,
			to: r.databasePlacement.storageGroupId,
		}),
	},
	storageGroupReplica: {
		storageGroup: r.one.storageGroup({
			from: r.storageGroupReplica.storageGroupId,
			to: r.storageGroup.id,
		}),
	},
	databasePlacement: {
		database: r.one.database({
			from: r.databasePlacement.databaseId,
			to: r.database.id,
		}),
		storageGroup: r.one.storageGroup({
			from: r.databasePlacement.storageGroupId,
			to: r.storageGroup.id,
		}),
	},
	queryInsightsAggregate: {
		database: r.one.database({
			from: r.queryInsightsAggregate.databaseId,
			to: r.database.id,
		}),
	},
	queryPlanSample: {
		database: r.one.database({
			from: r.queryPlanSample.databaseId,
			to: r.database.id,
		}),
	},
	projectDatabaseBinding: {
		project: r.one.project({
			from: r.projectDatabaseBinding.projectId,
			to: r.project.id,
		}),
		database: r.one.database({
			from: r.projectDatabaseBinding.databaseId,
			to: r.database.id,
		}),
	},
	queue: {
		organization: r.one.organization({
			from: r.queue.organizationId,
			to: r.organization.id,
		}),
		bindings: r.many.projectQueueBinding({
			from: r.queue.id,
			to: r.projectQueueBinding.queueId,
		}),
		messages: r.many.queueMessage({
			from: r.queue.id,
			to: r.queueMessage.queueId,
		}),
	},
	workflow: {
		organization: r.one.organization({
			from: r.workflow.organizationId,
			to: r.organization.id,
		}),
		bindings: r.many.projectWorkflowBinding({
			from: r.workflow.id,
			to: r.projectWorkflowBinding.workflowId,
		}),
		executions: r.many.workflowExecution({
			from: r.workflow.id,
			to: r.workflowExecution.workflowId,
		}),
	},
	projectQueueBinding: {
		project: r.one.project({
			from: r.projectQueueBinding.projectId,
			to: r.project.id,
		}),
		queue: r.one.queue({
			from: r.projectQueueBinding.queueId,
			to: r.queue.id,
		}),
	},
	projectWorkflowBinding: {
		project: r.one.project({
			from: r.projectWorkflowBinding.projectId,
			to: r.project.id,
		}),
		workflow: r.one.workflow({
			from: r.projectWorkflowBinding.workflowId,
			to: r.workflow.id,
		}),
	},
	cache: {
		organization: r.one.organization({
			from: r.cache.organizationId,
			to: r.organization.id,
		}),
		bindings: r.many.projectCacheBinding({
			from: r.cache.id,
			to: r.projectCacheBinding.cacheId,
		}),
	},
	projectCacheBinding: {
		project: r.one.project({
			from: r.projectCacheBinding.projectId,
			to: r.project.id,
		}),
		cache: r.one.cache({
			from: r.projectCacheBinding.cacheId,
			to: r.cache.id,
		}),
	},
	state: {
		organization: r.one.organization({
			from: r.state.organizationId,
			to: r.organization.id,
		}),
		bindings: r.many.projectStateBinding({
			from: r.state.id,
			to: r.projectStateBinding.stateId,
		}),
	},
	projectStateBinding: {
		project: r.one.project({
			from: r.projectStateBinding.projectId,
			to: r.project.id,
		}),
		state: r.one.state({
			from: r.projectStateBinding.stateId,
			to: r.state.id,
		}),
	},
	sandbox: {
		organization: r.one.organization({
			from: r.sandbox.organizationId,
			to: r.organization.id,
		}),
		project: r.one.project({
			from: r.sandbox.projectId,
			to: r.project.id,
		}),
	},
	projectSandboxBinding: {
		project: r.one.project({
			from: r.projectSandboxBinding.projectId,
			to: r.project.id,
		}),
	},
	projectServiceBinding: {
		project: r.one.project({
			from: r.projectServiceBinding.projectId,
			to: r.project.id,
		}),
		targetProject: r.one.project({
			from: r.projectServiceBinding.targetProjectId,
			to: r.project.id,
		}),
	},
	fileStorage: {
		organization: r.one.organization({
			from: r.fileStorage.organizationId,
			to: r.organization.id,
		}),
		bindings: r.many.projectFileStorageBinding({
			from: r.fileStorage.id,
			to: r.projectFileStorageBinding.fileStorageId,
		}),
	},
	projectFileStorageBinding: {
		project: r.one.project({
			from: r.projectFileStorageBinding.projectId,
			to: r.project.id,
		}),
		fileStorage: r.one.fileStorage({
			from: r.projectFileStorageBinding.fileStorageId,
			to: r.fileStorage.id,
		}),
	},
	projectAuthBinding: {
		project: r.one.project({
			from: r.projectAuthBinding.projectId,
			to: r.project.id,
		}),
		database: r.one.database({
			from: r.projectAuthBinding.databaseId,
			to: r.database.id,
		}),
		providers: r.many.projectAuthProvider({
			from: r.projectAuthBinding.id,
			to: r.projectAuthProvider.authBindingId,
		}),
		emailDomain: r.one.emailDomain({
			from: r.projectAuthBinding.emailDomainId,
			to: r.emailDomain.id,
		}),
	},
	projectAuthProvider: {
		authBinding: r.one.projectAuthBinding({
			from: r.projectAuthProvider.authBindingId,
			to: r.projectAuthBinding.id,
		}),
	},
	queueMessage: {
		queue: r.one.queue({
			from: r.queueMessage.queueId,
			to: r.queue.id,
		}),
		sourceProject: r.one.project({
			from: r.queueMessage.sourceProjectId,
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
		workflow: r.one.workflow({
			from: r.workflowExecution.workflowId,
			to: r.workflow.id,
		}),
		sourceProject: r.one.project({
			from: r.workflowExecution.sourceProjectId,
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
	organizationDomain: {
		organization: r.one.organization({
			from: r.organizationDomain.organizationId,
			to: r.organization.id,
		}),
		dnsRecords: r.many.dnsRecord({
			from: r.organizationDomain.id,
			to: r.dnsRecord.organizationDomainId,
		}),
	},
	dnsRecord: {
		organizationDomain: r.one.organizationDomain({
			from: r.dnsRecord.organizationDomainId,
			to: r.organizationDomain.id,
		}),
		project: r.one.project({
			from: r.dnsRecord.projectId,
			to: r.project.id,
		}),
		emailDomain: r.one.emailDomain({
			from: r.dnsRecord.emailDomainId,
			to: r.emailDomain.id,
		}),
	},
	emailAccess: {
		organization: r.one.organization({
			from: r.emailAccess.organizationId,
			to: r.organization.id,
		}),
	},
	emailDomain: {
		organization: r.one.organization({
			from: r.emailDomain.organizationId,
			to: r.organization.id,
		}),
		dnsRecords: r.many.dnsRecord({
			from: r.emailDomain.id,
			to: r.dnsRecord.emailDomainId,
		}),
	},
	projectEmailBinding: {
		project: r.one.project({
			from: r.projectEmailBinding.projectId,
			to: r.project.id,
		}),
	},
	emailRoute: {
		project: r.one.project({
			from: r.emailRoute.projectId,
			to: r.project.id,
		}),
	},
	emailInbound: {
		project: r.one.project({
			from: r.emailInbound.projectId,
			to: r.project.id,
		}),
		organization: r.one.organization({
			from: r.emailInbound.organizationId,
			to: r.organization.id,
		}),
	},
	emailMessage: {
		project: r.one.project({
			from: r.emailMessage.projectId,
			to: r.project.id,
		}),
		organization: r.one.organization({
			from: r.emailMessage.organizationId,
			to: r.organization.id,
		}),
	},
	emailSuppressionLift: {
		project: r.one.project({
			from: r.emailSuppressionLift.projectId,
			to: r.project.id,
		}),
		user: r.one.user({
			from: r.emailSuppressionLift.userId,
			to: r.user.id,
		}),
	},
	emailReplyRelay: {
		project: r.one.project({
			from: r.emailReplyRelay.projectId,
			to: r.project.id,
		}),
		organization: r.one.organization({
			from: r.emailReplyRelay.organizationId,
			to: r.organization.id,
		}),
	},
	projectErrorIssue: {
		alerts: r.many.projectErrorAlert({
			from: r.projectErrorIssue.id,
			to: r.projectErrorAlert.issueId,
		}),
	},
	projectErrorAlert: {
		issue: r.one.projectErrorIssue({
			from: r.projectErrorAlert.issueId,
			to: r.projectErrorIssue.id,
		}),
	},
	projectAnalyticsHourly: {
		project: r.one.project({
			from: r.projectAnalyticsHourly.projectId,
			to: r.project.id,
		}),
		deployment: r.one.deployment({
			from: r.projectAnalyticsHourly.deploymentId,
			to: r.deployment.id,
		}),
	},
	timer: {
		organization: r.one.organization({
			from: r.timer.organizationId,
			to: r.organization.id,
		}),
		bindings: r.many.projectTimerBinding({
			from: r.timer.id,
			to: r.projectTimerBinding.timerId,
		}),
		entries: r.many.timerEntry({
			from: r.timer.id,
			to: r.timerEntry.timerId,
		}),
	},
	projectTimerBinding: {
		project: r.one.project({
			from: r.projectTimerBinding.projectId,
			to: r.project.id,
		}),
		timer: r.one.timer({
			from: r.projectTimerBinding.timerId,
			to: r.timer.id,
		}),
	},
	timerEntry: {
		timer: r.one.timer({
			from: r.timerEntry.timerId,
			to: r.timer.id,
		}),
		sourceProject: r.one.project({
			from: r.timerEntry.sourceProjectId,
			to: r.project.id,
		}),
	},
	projectCronBinding: {
		project: r.one.project({
			from: r.projectCronBinding.projectId,
			to: r.project.id,
		}),
		executions: r.many.cronExecution({
			from: r.projectCronBinding.id,
			to: r.cronExecution.projectCronBindingId,
		}),
	},
	cronExecution: {
		binding: r.one.projectCronBinding({
			from: r.cronExecution.projectCronBindingId,
			to: r.projectCronBinding.id,
		}),
	},
	requestCounterHourly: {
		deployment: r.one.deployment({
			from: r.requestCounterHourly.deploymentId,
			to: r.deployment.id,
		}),
	},
	webAnalyticsSite: {
		project: r.one.project({
			from: r.webAnalyticsSite.projectId,
			to: r.project.id,
		}),
	},
}));
