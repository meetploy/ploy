"use client";

import { GitBranchPlus } from "lucide-react";

import { ResourceEmptyState } from "@/components/shared/resource-empty-state";

interface WorkflowsEmptyStateProps {
	title?: string;
	description?: string;
	showConfigInstructions?: boolean;
}

const WORKFLOW_CONFIG_EXAMPLE = {
	code: `workflow:
  ORDER_FLOW: order-processing
  ONBOARDING: user-onboarding`,
	bindingExamples: ["env.ORDER_FLOW", "env.ONBOARDING"],
};

export function WorkflowsEmptyState({
	title,
	description,
	showConfigInstructions = true,
}: WorkflowsEmptyStateProps) {
	return (
		<ResourceEmptyState
			icon={GitBranchPlus}
			title={title}
			description={description}
			showConfigInstructions={showConfigInstructions}
			resourceName="Workflows"
			configExample={WORKFLOW_CONFIG_EXAMPLE}
		/>
	);
}
