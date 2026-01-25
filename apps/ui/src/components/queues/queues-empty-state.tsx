"use client";

import { ListChecks } from "lucide-react";

import { ResourceEmptyState } from "@/components/shared/resource-empty-state";

interface QueuesEmptyStateProps {
	title?: string;
	description?: string;
	showConfigInstructions?: boolean;
}

const QUEUE_CONFIG_EXAMPLE = {
	code: `queue:
  TASKS: my-task-queue
  NOTIFICATIONS: notification-queue`,
	bindingExamples: ["env.TASKS", "env.NOTIFICATIONS"],
};

export function QueuesEmptyState({
	title,
	description,
	showConfigInstructions = true,
}: QueuesEmptyStateProps) {
	return (
		<ResourceEmptyState
			icon={ListChecks}
			title={title}
			description={description}
			showConfigInstructions={showConfigInstructions}
			resourceName="Queues"
			configExample={QUEUE_CONFIG_EXAMPLE}
		/>
	);
}
