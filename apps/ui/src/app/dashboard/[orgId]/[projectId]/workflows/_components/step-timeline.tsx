"use client";

import { CheckCircle2, Clock, Loader2, XCircle } from "lucide-react";

import { cn } from "@/lib/utils";

import type React from "react";

interface Step {
	id: string;
	stepName: string;
	stepIndex: number;
	status: string;
	durationMs: number | null;
	output?: unknown;
	errorMessage?: string | null;
	createdAt: string;
}

interface StepTimelineProps {
	steps: any[];
}

function formatDuration(ms: number | null): string {
	if (ms === null) {
		return "-";
	}
	if (ms < 1000) {
		return `${ms}ms`;
	}
	if (ms < 60000) {
		return `${(ms / 1000).toFixed(1)}s`;
	}
	return `${(ms / 60000).toFixed(1)}m`;
}

function StepIcon({ status }: { status: string }) {
	switch (status) {
		case "COMPLETED":
			return <CheckCircle2 className="h-5 w-5 text-green-500" />;
		case "RUNNING":
			return <Loader2 className="h-5 w-5 text-blue-500 animate-spin" />;
		case "FAILED":
			return <XCircle className="h-5 w-5 text-red-500" />;
		case "PENDING":
		default:
			return <Clock className="h-5 w-5 text-gray-400" />;
	}
}

function getStatusColor(status: string): string {
	switch (status) {
		case "COMPLETED":
			return "bg-green-500";
		case "RUNNING":
			return "bg-blue-500";
		case "FAILED":
			return "bg-red-500";
		case "PENDING":
		default:
			return "bg-gray-300 dark:bg-gray-600";
	}
}

function renderStepDetails(step: Step): React.ReactNode {
	return (
		<>
			{/* Error message */}
			{step.errorMessage && (
				<div className="mt-2 p-2 rounded bg-red-50 dark:bg-red-950 text-red-700 dark:text-red-300 text-sm font-mono">
					{step.errorMessage}
				</div>
			)}

			{/* Output */}
			{step.output && step.status === "COMPLETED" && (
				<details className="mt-2">
					<summary className="text-xs text-muted-foreground cursor-pointer hover:text-foreground">
						View output
					</summary>
					<pre className="mt-1 p-2 rounded bg-muted text-xs font-mono overflow-x-auto">
						{JSON.stringify(step.output, null, 2)}
					</pre>
				</details>
			)}
		</>
	);
}

export function StepTimeline({ steps }: StepTimelineProps) {
	if (steps.length === 0) {
		return (
			<div className="text-center py-8 text-muted-foreground">
				No steps recorded for this execution
			</div>
		);
	}

	// Calculate total duration for the progress bar
	const totalDuration = steps.reduce(
		(acc, step) => acc + (step.durationMs || 0),
		0,
	);

	return (
		<div className="space-y-4">
			{/* Duration bar visualization */}
			{totalDuration > 0 && (
				<div className="mb-6">
					<div className="flex items-center justify-between text-sm text-muted-foreground mb-2">
						<span>Total Duration</span>
						<span>{formatDuration(totalDuration)}</span>
					</div>
					<div className="h-3 bg-muted rounded-full overflow-hidden flex">
						{steps.map((step, index) => {
							const width = step.durationMs
								? (step.durationMs / totalDuration) * 100
								: 0;
							return (
								<div
									key={step.id}
									className={cn(
										getStatusColor(step.status),
										"h-full transition-all",
										index > 0 && "border-l border-background",
									)}
									style={{ width: `${width}%` }}
									title={`${step.stepName}: ${formatDuration(step.durationMs)}`}
								/>
							);
						})}
					</div>
				</div>
			)}

			{/* Step list */}
			<div className="relative">
				{steps.map((s, index) => {
					const step = s as Step;
					return (
						<div key={step.id} className="relative pb-6 last:pb-0">
							{/* Connecting line */}
							{index < steps.length - 1 && (
								<div
									className={cn(
										"absolute left-[9px] top-6 w-0.5 h-full -ml-px",
										step.status === "COMPLETED"
											? "bg-green-200 dark:bg-green-900"
											: "bg-muted",
									)}
								/>
							)}

							<div className="flex gap-4">
								{/* Icon */}
								<div className="flex-shrink-0 relative z-10 bg-background">
									<StepIcon status={step.status} />
								</div>

								{/* Content */}
								<div className="flex-1 min-w-0">
									<div className="flex items-center justify-between">
										<div className="flex items-center gap-2">
											<span className="font-medium">{step.stepName}</span>
											<span className="text-xs text-muted-foreground">
												(Step {step.stepIndex + 1})
											</span>
										</div>
										<span className="text-sm font-mono text-muted-foreground">
											{formatDuration(step.durationMs)}
										</span>
									</div>

									{renderStepDetails(step)}

									<div className="mt-1 text-xs text-muted-foreground">
										{new Date(step.createdAt).toLocaleString()}
									</div>
								</div>
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}
