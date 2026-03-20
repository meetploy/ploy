import { useQuery } from "@tanstack/react-query";
import {
	ArrowLeft,
	CheckCircle2,
	Clock,
	ChevronsDownUp,
	ChevronsUpDown,
	Loader2,
	RefreshCw,
	XCircle,
} from "lucide-react";
import { useState } from "react";
import { Link, useParams } from "react-router-dom";

import { EmptyState, LoadingState, TruncatedId } from "@/components/shared";
import { ExecutionStatusBadge } from "@/components/status-badges";
import { fetchWorkflowExecution, type WorkflowStep } from "@/lib/api";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	cn,
	formatDuration,
	Time,
} from "@meetploy/storybook";

function hasValue(value: unknown): boolean {
	return value !== null && value !== undefined;
}

function getIoSectionIds(
	execution: {
		input?: unknown;
		output?: unknown;
	} | null,
	steps: WorkflowStep[],
): string[] {
	const ids: string[] = [];

	if (execution && hasValue(execution.input)) {
		ids.push("execution-input");
	}

	if (execution && hasValue(execution.output)) {
		ids.push("execution-output");
	}

	for (const step of steps) {
		if (hasValue(step.input)) {
			ids.push(`${step.id}-input`);
		}
		if (hasValue(step.output)) {
			ids.push(`${step.id}-output`);
		}
	}

	return ids;
}

function JsonDetails({
	id,
	label,
	value,
	isOpen,
	onToggle,
}: {
	id: string;
	label: string;
	value: unknown;
	isOpen: boolean;
	onToggle: (id: string, isOpen: boolean) => void;
}) {
	if (!hasValue(value)) {
		return null;
	}

	return (
		<details
			className="mt-2"
			open={isOpen}
			onToggle={(event) => {
				onToggle(id, event.currentTarget.open);
			}}
		>
			<summary className="text-xs text-muted-foreground cursor-pointer hover:text-foreground">
				{label}
			</summary>
			<pre className="mt-1 p-2 rounded bg-muted text-xs font-mono overflow-x-auto">
				{JSON.stringify(value, null, 2)}
			</pre>
		</details>
	);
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

function shouldShowAttemptBadge(step: WorkflowStep): boolean {
	return (
		step.attempt !== null &&
		step.attempt !== undefined &&
		step.maxRetries !== null &&
		step.maxRetries !== undefined &&
		(step.attempt > 1 || step.status !== "COMPLETED")
	);
}

function StepTimeline({
	steps,
	openIoSectionIds,
	onToggleIoSection,
}: {
	steps: WorkflowStep[];
	openIoSectionIds: Set<string>;
	onToggleIoSection: (id: string, isOpen: boolean) => void;
}) {
	if (steps.length === 0) {
		return <EmptyState>No steps recorded for this execution</EmptyState>;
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
				{steps.map((step, index) => {
					const showAttemptBadge = shouldShowAttemptBadge(step);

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
											{showAttemptBadge && (
													<span
														className={cn(
															"inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded-full font-mono",
															step.attempt !== null &&
																step.attempt !== undefined &&
																step.attempt > 1
																? step.status === "FAILED"
																	? "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300"
																	: "bg-yellow-100 text-yellow-700 dark:bg-yellow-950 dark:text-yellow-300"
															: "bg-muted text-muted-foreground",
													)}
												>
													<RefreshCw className="h-3 w-3" />
													{step.attempt}/{(step.maxRetries ?? 0) + 1}
												</span>
											)}
										</div>
										<span className="text-sm font-mono text-muted-foreground">
											{formatDuration(step.durationMs)}
										</span>
									</div>

									{/* Error message */}
									{step.errorMessage && (
										<div className="mt-2 p-2 rounded bg-red-50 dark:bg-red-950 text-red-700 dark:text-red-300 text-sm font-mono">
											{step.errorMessage}
										</div>
									)}

									{step.retryAttempts && step.retryAttempts.length > 0 && (
										<div className="mt-2 space-y-2">
											<div className="text-xs font-medium text-muted-foreground">
												Previous failures
											</div>
											{step.retryAttempts.map((retry) => (
												<div
													key={`${step.id}-${retry.attempt}`}
													className="rounded border border-yellow-200 bg-yellow-50 px-3 py-2 dark:border-yellow-900 dark:bg-yellow-950/40"
												>
													<div className="mb-1 flex items-center justify-between gap-2 text-xs text-yellow-800 dark:text-yellow-200">
														<span className="font-medium">
															Attempt {retry.attempt} failed
														</span>
														<span className="font-mono">
															{formatDuration(retry.durationMs ?? null)}
														</span>
													</div>
													<pre className="whitespace-pre-wrap text-xs font-mono text-yellow-900 dark:text-yellow-100">
														{retry.errorMessage}
													</pre>
												</div>
											))}
										</div>
									)}

									<JsonDetails
										id={`${step.id}-input`}
										label="View input"
										value={step.input}
										isOpen={openIoSectionIds.has(`${step.id}-input`)}
										onToggle={onToggleIoSection}
									/>
									<JsonDetails
										id={`${step.id}-output`}
										label="View output"
										value={step.output}
										isOpen={openIoSectionIds.has(`${step.id}-output`)}
										onToggle={onToggleIoSection}
									/>

									<div className="mt-1 text-xs text-muted-foreground">
										<Time timestamp={step.createdAt} />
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

export function WorkflowExecutionPage() {
	const { binding, executionId } = useParams<{
		binding: string;
		executionId: string;
	}>();
	const bindingName = binding || "";
	const execId = executionId || "";

	const { data, isLoading } = useQuery({
		queryKey: ["workflowExecution", bindingName, execId],
		queryFn: () => fetchWorkflowExecution(bindingName, execId),
		enabled: !!bindingName && !!execId,
		refetchInterval: 5000,
	});

	const execution = data?.execution;
	const steps = data?.steps || [];
	const ioSectionIds = getIoSectionIds(execution ?? null, steps);
	const [openIoSectionIds, setOpenIoSectionIds] = useState<Set<string>>(
		() => new Set(),
	);
	const allIoExpanded =
		ioSectionIds.length > 0 &&
		ioSectionIds.every((id) => openIoSectionIds.has(id));

	function handleToggleIoSection(id: string, isOpen: boolean) {
		setOpenIoSectionIds((current) => {
			const next = new Set(current);
			if (isOpen) {
				next.add(id);
			} else {
				next.delete(id);
			}
			return next;
		});
	}

	function handleToggleAllIo() {
		setOpenIoSectionIds(() =>
			allIoExpanded ? new Set() : new Set(ioSectionIds),
		);
	}

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center gap-4">
					<Link to={`/workflows/${bindingName}`}>
						<Button variant="ghost" size="sm">
							<ArrowLeft className="mr-2 h-4 w-4" />
							Back
						</Button>
					</Link>
					<h2 className="text-3xl font-bold tracking-tight">
						Execution: <TruncatedId id={execId} />
					</h2>
				</div>

				{isLoading ? (
					<LoadingState />
				) : execution ? (
					<>
						<Card>
							<CardHeader>
								<div className="flex items-center justify-between">
									<div>
										<CardTitle>Execution Details</CardTitle>
										<CardDescription>
											{execution.startedAt ? (
												<>
													Started <Time timestamp={execution.startedAt} />
												</>
											) : (
												"Not started yet"
											)}
										</CardDescription>
									</div>
									<ExecutionStatusBadge status={execution.status} />
								</div>
							</CardHeader>
							<CardContent>
								<div className="grid grid-cols-2 md:grid-cols-4 gap-4">
									<div>
										<p className="text-sm text-muted-foreground">Duration</p>
										<p className="font-mono">
											{formatDuration(execution.durationMs)}
										</p>
									</div>
									<div>
										<p className="text-sm text-muted-foreground">
											Steps Completed
										</p>
										<p className="font-mono">
											{execution.stepsCompleted} / {execution.stepsCount}
										</p>
									</div>
									<div>
										<p className="text-sm text-muted-foreground">Created</p>
										<p className="font-mono text-sm">
											<Time timestamp={execution.createdAt} />
										</p>
									</div>
									{execution.completedAt && (
										<div>
											<p className="text-sm text-muted-foreground">Completed</p>
											<p className="font-mono text-sm">
												<Time timestamp={execution.completedAt} />
											</p>
										</div>
									)}
								</div>
								{execution.errorMessage && (
									<div className="mt-4 p-3 rounded bg-red-50 dark:bg-red-950 text-red-700 dark:text-red-300 text-sm font-mono">
										{execution.errorMessage}
									</div>
								)}
								<div className="mt-4 grid gap-3 md:grid-cols-2">
									<div>
										<p className="text-sm text-muted-foreground">
											Execution Input
										</p>
										<JsonDetails
											id="execution-input"
											label="View execution input"
											value={execution.input}
											isOpen={openIoSectionIds.has("execution-input")}
											onToggle={handleToggleIoSection}
										/>
									</div>
									<div>
										<p className="text-sm text-muted-foreground">
											Execution Output
										</p>
										<JsonDetails
											id="execution-output"
											label="View execution output"
											value={execution.output}
											isOpen={openIoSectionIds.has("execution-output")}
											onToggle={handleToggleIoSection}
										/>
									</div>
								</div>
							</CardContent>
						</Card>

						<Card>
							<CardHeader>
								<div className="flex items-start justify-between gap-4">
									<div>
										<CardTitle>Steps</CardTitle>
										<CardDescription>
											Workflow step execution timeline
										</CardDescription>
									</div>
									{ioSectionIds.length > 0 && (
										<Button
											variant="ghost"
											size="sm"
											onClick={handleToggleAllIo}
										>
											{allIoExpanded ? (
												<ChevronsDownUp className="h-4 w-4" />
											) : (
												<ChevronsUpDown className="h-4 w-4" />
											)}
											{allIoExpanded ? "Collapse All I/O" : "Expand All I/O"}
										</Button>
									)}
								</div>
							</CardHeader>
							<CardContent>
								<StepTimeline
									steps={steps}
									openIoSectionIds={openIoSectionIds}
									onToggleIoSection={handleToggleIoSection}
								/>
							</CardContent>
						</Card>
					</>
				) : (
					<EmptyState>Execution not found</EmptyState>
				)}
			</div>
		</div>
	);
}
