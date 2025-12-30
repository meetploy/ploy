export interface ServerTypes {
	Variables: {
		projectId?: string;
	};
}

export interface QueueMessage {
	id: string;
	queue: string;
	payload: unknown;
	attempt: number;
	timestamp: Date;
}

export interface WorkflowDefinition {
	steps: string[];
}

export interface WorkflowExecution {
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
