/**
 * Queue Runtime - Injected into user workers when usesQueue is enabled.
 * Provides env.QUEUE and env.WORKFLOW bindings.
 */

interface QueueBinding {
	send: (
		queueName: string,
		payload: unknown,
		options?: { delaySeconds?: number },
	) => Promise<{ messageId: string }>;
	sendBatch: (
		queueName: string,
		messages: Array<{ payload: unknown; delaySeconds?: number }>,
	) => Promise<{ messageIds: string[] }>;
}

interface WorkflowExecution {
	id: string;
	workflowName: string;
	status: "pending" | "running" | "completed" | "failed" | "cancelled";
	currentStep: string | null;
	input: unknown;
	output: unknown | null;
	error: string | null;
	startedAt: string | null;
	completedAt: string | null;
}

interface WorkflowBinding {
	trigger: (
		workflowName: string,
		input?: unknown,
	) => Promise<{ executionId: string }>;
	getExecution: (executionId: string) => Promise<WorkflowExecution>;
	cancel: (executionId: string) => Promise<void>;
}

export function initializeQueue(
	projectId: string,
	serviceUrl: string,
): QueueBinding {
	return {
		async send(queueName, payload, options = {}) {
			const response = await fetch(`${serviceUrl}/queue/send`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectId,
					queueName,
					payload,
					delaySeconds: options.delaySeconds,
				}),
			});

			if (!response.ok) {
				const error = await response.text();
				throw new Error(`Queue send failed: ${error}`);
			}

			return await response.json();
		},

		async sendBatch(queueName, messages) {
			const response = await fetch(`${serviceUrl}/queue/send-batch`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectId,
					queueName,
					messages,
				}),
			});

			if (!response.ok) {
				const error = await response.text();
				throw new Error(`Queue sendBatch failed: ${error}`);
			}

			return await response.json();
		},
	};
}

export function initializeWorkflow(
	projectId: string,
	serviceUrl: string,
	getWorkflowDefinition: () => Record<string, { steps: string[] }>,
): WorkflowBinding {
	return {
		async trigger(workflowName, input) {
			const workflows = getWorkflowDefinition();
			const workflow = workflows[workflowName];

			if (!workflow) {
				throw new Error(`Workflow "${workflowName}" not defined`);
			}

			const response = await fetch(`${serviceUrl}/workflow/trigger`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectId,
					workflowName,
					input,
					stepOrder: workflow.steps,
				}),
			});

			if (!response.ok) {
				const error = await response.text();
				throw new Error(`Workflow trigger failed: ${error}`);
			}

			return await response.json();
		},

		async getExecution(executionId) {
			const response = await fetch(
				`${serviceUrl}/workflow/execution/${executionId}`,
			);

			if (!response.ok) {
				const error = await response.text();
				throw new Error(`Get execution failed: ${error}`);
			}

			return await response.json();
		},

		async cancel(executionId) {
			const response = await fetch(
				`${serviceUrl}/workflow/cancel/${executionId}`,
				{
					method: "POST",
				},
			);

			if (!response.ok) {
				const error = await response.text();
				throw new Error(`Cancel execution failed: ${error}`);
			}
		},
	};
}
