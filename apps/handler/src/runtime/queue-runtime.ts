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

// Step function type for workflow context
type StepFunction = <T>(name: string, fn: () => T | Promise<T>) => Promise<T>;

// Workflow context passed to workflow functions
interface WorkflowContext<TInput = unknown> {
	step: StepFunction;
	input: TInput;
	env: Record<string, unknown>;
}

// Workflow function type
type WorkflowFunction<TInput = unknown, TOutput = unknown> = (
	ctx: WorkflowContext<TInput>,
) => Promise<TOutput>;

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
	getWorkflows: () => Record<string, WorkflowFunction>,
): WorkflowBinding {
	return {
		async trigger(workflowName, input) {
			const workflows = getWorkflows();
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

// Special error to signal that a step is being executed and workflow should pause
export class StepExecutionPending extends Error {
	constructor(
		public stepName: string,
		public stepIndex: number,
	) {
		super(`Step "${stepName}" execution pending`);
		this.name = "StepExecutionPending";
	}
}

/**
 * Creates a step function for workflow execution.
 * The step function either returns cached results or executes the step.
 */
export function createStepFunction(
	executionId: string,
	completedSteps: Record<number, unknown>,
	targetStepIndex: number,
): { step: StepFunction; executedSteps: string[] } {
	let stepIndex = 0;
	const executedSteps: string[] = [];

	const step: StepFunction = async <T>(
		name: string,
		fn: () => T | Promise<T>,
	): Promise<T> => {
		const thisStepIndex = stepIndex++;
		executedSteps.push(name);

		// Check if this step was already completed
		if (thisStepIndex in completedSteps) {
			return completedSteps[thisStepIndex] as T;
		}

		// If this is the step we're supposed to execute (targetStepIndex matches)
		if (thisStepIndex === targetStepIndex) {
			// Execute the step and return the result
			const result = await fn();
			return result;
		}

		// We've reached a step that should have been completed but isn't
		// This means we need to pause and let the engine execute this step
		throw new StepExecutionPending(name, thisStepIndex);
	};

	return { step, executedSteps };
}
