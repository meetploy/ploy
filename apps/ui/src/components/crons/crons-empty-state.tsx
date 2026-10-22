"use client";

import { Clock } from "lucide-react";

import { ResourceEmptyState } from "@/components/shared/resource-empty-state";

interface CronsEmptyStateProps {
	title?: string;
	description?: string;
	showConfigInstructions?: boolean;
}

const CRON_CONFIG_EXAMPLE = {
	code: `cron:
  HOURLY_CLEANUP: "0 * * * *"
  DAILY_REPORT: "0 8 * * *"`,
	bindingExamples: ["env.HOURLY_CLEANUP", "env.DAILY_REPORT"],
};

export function CronsEmptyState({
	title,
	description,
	showConfigInstructions = true,
}: CronsEmptyStateProps) {
	return (
		<ResourceEmptyState
			icon={Clock}
			title={title}
			description={description}
			showConfigInstructions={showConfigInstructions}
			resourceName="Crons"
			configExample={CRON_CONFIG_EXAMPLE}
		/>
	);
}
