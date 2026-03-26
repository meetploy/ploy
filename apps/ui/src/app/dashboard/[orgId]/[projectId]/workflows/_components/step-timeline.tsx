"use client";

import { Clock } from "lucide-react";

import { formatDuration, Time } from "@meetploy/storybook";

import type React from "react";

interface Step {
	id: string;
	stepName: string;
	stepIndex: number;
	status: string;
	durationMs: number | null;
	input?: unknown;
	output?: unknown;
	errorMessage?: string | null;
	attempt?: number | null;
	maxRetries?: number | null;
	retryAttempts?: Array<{
		attempt: number;
		errorMessage: string;
		durationMs: number | null;
	}>;
	createdAt: string;
}

interface StepTimelineProps {
	steps: Step[];
	openIoSectionIds: Set<string>;
	onToggleIoSection: (id: string, isOpen: boolean) => void;
}

function renderStepDetails(
	step: Step,
	openIoSectionIds: Set<string>,
	onToggleIoSection: (id: string, isOpen: boolean) => void,
): React.ReactNode {
	return (
		<>
			{step.retryAttempts && step.retryAttempts.length > 0 && (
				<div className="mt-2 space-y-2">
					<div className="text-xs font-medium dark:text-yellow-200 text-yellow-800">
						Previous failures
					</div>
					{step.retryAttempts.map((retry) => (
						<div
							key={`${step.id}-${String(retry.attempt)}`}
							className="rounded border border-yellow-200 bg-yellow-50 px-3 py-2 dark:border-yellow-500/20 dark:bg-yellow-500/10"
						>
							<div className="mb-1 flex items-center justify-between gap-2 text-xs dark:text-yellow-200 text-yellow-800">
								<span className="font-medium">
									Attempt {retry.attempt} failed
								</span>
								<span className="font-mono">
									{formatDuration(retry.durationMs ?? null)}
								</span>
							</div>
							<pre className="whitespace-pre-wrap text-xs font-mono dark:text-yellow-100 text-yellow-900">
								{retry.errorMessage}
							</pre>
						</div>
					))}
				</div>
			)}

			{/* Error message */}
			{step.errorMessage && (
				<div className="mt-2 p-2 rounded dark:bg-red-950 bg-red-50 dark:text-red-300 text-red-700 text-sm font-mono">
					{step.errorMessage}
				</div>
			)}

			{/* Input */}
			{step.input !== null && step.input !== undefined && (
				<details
					className="mt-2"
					open={openIoSectionIds.has(`${step.id}-input`)}
					onToggle={(event) => {
						onToggleIoSection(`${step.id}-input`, event.currentTarget.open);
					}}
				>
					<summary className="text-xs dark:text-gray-500 text-gray-500 cursor-pointer dark:hover:text-white hover:text-gray-900">
						View input
					</summary>
					<pre className="mt-1 p-2 rounded dark:bg-white/[0.04] bg-black/[0.04] text-xs font-mono overflow-x-auto">
						{JSON.stringify(step.input, null, 2)}
					</pre>
				</details>
			)}

			{/* Output */}
			{step.output !== null &&
				step.output !== undefined &&
				step.status === "COMPLETED" && (
					<details
						className="mt-2"
						open={openIoSectionIds.has(`${step.id}-output`)}
						onToggle={(event) => {
							onToggleIoSection(`${step.id}-output`, event.currentTarget.open);
						}}
					>
						<summary className="text-xs dark:text-gray-500 text-gray-500 cursor-pointer dark:hover:text-white hover:text-gray-900">
							View output
						</summary>
						<pre className="mt-1 p-2 rounded dark:bg-white/[0.04] bg-black/[0.04] text-xs font-mono overflow-x-auto">
							{JSON.stringify(step.output, null, 2)}
						</pre>
					</details>
				)}
		</>
	);
}

function shouldShowAttemptBadge(step: Step): boolean {
	return (
		step.attempt !== null &&
		step.attempt !== undefined &&
		step.maxRetries !== null &&
		step.maxRetries !== undefined &&
		(step.attempt > 1 || step.status !== "COMPLETED")
	);
}

export function StepTimeline({
	steps,
	openIoSectionIds,
	onToggleIoSection,
}: StepTimelineProps) {
	if (steps.length === 0) {
		return (
			<div className="text-center py-8 dark:text-gray-500 text-gray-500">
				No steps recorded for this execution
			</div>
		);
	}

	// Calculate total duration for the progress bar
	const totalDuration = steps.reduce(
		(acc, step) => acc + (step.durationMs ?? 0),
		0,
	);

	return (
		<div className="space-y-4">
			{/* Progress Bar */}
			{totalDuration > 0 && (
				<div className="mb-8">
					<div className="flex justify-between text-xs dark:text-gray-400 text-gray-500 mb-2">
						<span>Total Duration</span>
						<span>{formatDuration(totalDuration)}</span>
					</div>
					<div className="h-2 w-full dark:bg-white/[0.1] bg-gray-200 rounded-full overflow-hidden">
						<div
							className="h-full dark:bg-gray-500 bg-gray-400 rounded-full opacity-50"
							style={{
								width:
									String(
										Math.min(100, (totalDuration / (totalDuration + 10)) * 100),
									) + "%",
							}}
						/>
					</div>
				</div>
			)}

			{/* Steps List */}
			<div className="pl-2">
				{steps.map((step, index) => {
					const isLast = index === steps.length - 1;
					const showAttemptBadge = shouldShowAttemptBadge(step);

					return (
						<div key={step.id} className="relative flex gap-4 group">
							{/* Timeline Line */}
							{!isLast && (
								<div className="absolute left-[11px] top-7 bottom-0 w-[2px] dark:bg-white/[0.08] bg-gray-200 dark:group-hover:bg-white/[0.15] group-hover:bg-gray-300 transition-colors" />
							)}

							{/* Icon */}
							<div className="relative z-10 flex-shrink-0 mt-1">
								<div className="w-6 h-6 rounded-full dark:bg-white/[0.06] bg-gray-100 flex items-center justify-center border dark:border-white/[0.08] border-gray-200">
									<Clock className="w-3 h-3 dark:text-gray-400 text-gray-500" />
								</div>
							</div>

							{/* Content */}
							<div className="flex-1 pb-8">
								<div className="flex items-center justify-between mb-1">
									<div className="flex items-center gap-2">
										<span className="text-sm font-medium dark:text-white text-gray-900">
											{step.stepName}
										</span>
										<span className="text-xs dark:text-gray-500 text-gray-500">
											(Step {step.stepIndex + 1})
										</span>
										{showAttemptBadge && (
											<span
												className={[
													"inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-xs font-mono",
													step.attempt && step.attempt > 1
														? step.status === "FAILED"
															? "bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300"
															: "bg-yellow-50 text-yellow-700 dark:bg-yellow-500/10 dark:text-yellow-200"
														: "dark:bg-white/[0.06] bg-gray-100 dark:text-gray-400 text-gray-500",
												].join(" ")}
											>
												<Clock className="w-3 h-3" />
												{step.attempt}/{(step.maxRetries ?? 0) + 1}
											</span>
										)}
									</div>
									<span className="text-xs font-mono dark:text-gray-400 text-gray-500">
										{formatDuration(step.durationMs)}
									</span>
								</div>
								<div className="text-xs dark:text-gray-600 text-gray-500">
									<Time timestamp={step.createdAt} />
								</div>

								{renderStepDetails(step, openIoSectionIds, onToggleIoSection)}
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}
