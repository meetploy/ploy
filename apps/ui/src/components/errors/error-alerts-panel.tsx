"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	BellRing,
	Clock,
	Code2,
	KeyRound,
	Layers,
	Mail,
	Plus,
	Rocket,
	Send,
	Trash2,
	Workflow,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import {
	ERROR_ALERT_SOURCE_LABELS,
	ERROR_ALERT_SOURCES,
} from "@meetploy/shared";
import {
	Badge,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
	Checkbox,
	Input,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Skeleton,
	Switch,
	Tag,
} from "@meetploy/storybook";

import { relativeTime } from "./error-issue-parts";

import type { paths } from "@/lib/api/v1";
import type { ErrorAlertSource } from "@meetploy/shared";
import type { LucideIcon } from "lucide-react";

type Settings =
	paths["/projects/{id}/error-alerts"]["get"]["responses"]["200"]["content"]["application/json"];
type Config = Omit<Settings["config"], "active">;
type IgnoreRule = Config["ignoreRules"][number];
type HistoryItem =
	paths["/projects/{id}/error-alerts/history"]["get"]["responses"]["200"]["content"]["application/json"]["issues"][number];

const FIELD_LABELS: Record<IgnoreRule["field"], string> = {
	message: "Message",
	stack: "Stack trace",
	path: "Path",
};

const SOURCES: Record<
	ErrorAlertSource,
	{ icon: LucideIcon; description: string }
> = {
	worker: {
		icon: Code2,
		description: "Uncaught exceptions and console.error in your worker",
	},
	cron: {
		icon: Clock,
		description: "A scheduled run that throws or finds no scheduled handler",
	},
	workflow: {
		icon: Workflow,
		description: "A workflow run that fails or times out",
	},
	queue: {
		icon: Layers,
		description: "A message dead-lettered after its last attempt",
	},
	email: {
		icon: Mail,
		description: "An inbound email your email handler could not process",
	},
	auth: {
		icon: KeyRound,
		description: "An auth hook that throws, times out or cannot be reached",
	},
	deploy: {
		icon: Rocket,
		description: "A production deploy that fails or times out",
	},
};

function SourceTag({ source }: { source: ErrorAlertSource }) {
	const Icon = SOURCES[source].icon;
	return (
		<Tag
			icon={<Icon className="h-3 w-3" aria-hidden="true" />}
			className="shrink-0"
		>
			{ERROR_ALERT_SOURCE_LABELS[source]}
		</Tag>
	);
}

function CoveredSources() {
	return (
		<div className="space-y-3">
			<div className="space-y-1">
				<Label>What is covered</Label>
				<p className="text-muted-foreground text-sm">
					Failures outside a request are logged to your project, so they also
					show in Logs and Issues.
				</p>
			</div>
			<ul className="grid gap-2 sm:grid-cols-2">
				{ERROR_ALERT_SOURCES.map((source) => {
					const Icon = SOURCES[source].icon;
					return (
						<li key={source} className="flex min-h-10 gap-3 border px-3 py-2">
							<Icon
								className="text-muted-foreground mt-0.5 h-4 w-4 shrink-0"
								aria-hidden="true"
							/>
							<span className="min-w-0">
								<span className="block text-sm">
									{ERROR_ALERT_SOURCE_LABELS[source]}
								</span>
								<span className="text-muted-foreground block text-xs">
									{SOURCES[source].description}
								</span>
							</span>
						</li>
					);
				})}
			</ul>
		</div>
	);
}

const STATUS: Record<
	HistoryItem["status"],
	{
		label: string;
		variant: "success" | "blue" | "warning" | "error" | "default";
	}
> = {
	sent: { label: "Emailed", variant: "success" },
	pending: { label: "Queued", variant: "blue" },
	sending: { label: "Sending", variant: "blue" },
	rate_limited: { label: "Daily limit reached", variant: "warning" },
	failed: { label: "Not delivered", variant: "error" },
	ignored: { label: "Ignored", variant: "default" },
	not_sent: { label: "No channel", variant: "default" },
};

function toConfig(settings: Settings): Config {
	const { active: _active, ...config } = settings.config;
	return config;
}

function errorMessage(error: unknown, fallback: string): string {
	if (error && typeof error === "object" && "message" in error) {
		const { message } = error as { message?: unknown };
		if (typeof message === "string" && message) {
			return message;
		}
	}
	return fallback;
}

function issueTitle(issue: HistoryItem): string {
	return issue.type ? `${issue.type}: ${issue.value}` : issue.value;
}

function AlertHistory({
	issues,
	isLoading,
}: {
	issues: HistoryItem[];
	isLoading: boolean;
}) {
	return (
		<Card className="gap-0 py-0">
			<CardHeader className="flex-col items-start gap-1 border-b py-4">
				<CardTitle>Detected errors</CardTitle>
				<CardDescription>
					Every new error found since alerts were turned on, including the ones
					that were not emailed.
				</CardDescription>
			</CardHeader>
			<CardContent className="p-0">
				{isLoading ? (
					<div className="space-y-2 p-4">
						<Skeleton className="h-12 w-full" />
						<Skeleton className="h-12 w-full" />
					</div>
				) : issues.length === 0 ? (
					<p className="text-muted-foreground p-6 text-center text-sm">
						No new errors yet. Errors that already existed when alerts were
						turned on are not listed here.
					</p>
				) : (
					<ul className="divide-y">
						{issues.map((issue) => {
							const status = STATUS[issue.status];
							return (
								<li
									key={issue.id}
									className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between"
								>
									<div className="min-w-0 space-y-1">
										<div className="flex min-w-0 items-center gap-2">
											<SourceTag source={issue.source} />
											<p className="truncate font-medium">
												{issueTitle(issue)}
											</p>
										</div>
										<p className="text-muted-foreground flex flex-wrap gap-x-2 text-xs">
											{issue.culprit && (
												<span className="truncate font-mono">
													{issue.culprit}
												</span>
											)}
											{issue.path && (
												<span className="truncate font-mono">{issue.path}</span>
											)}
											<span>detected {relativeTime(issue.detectedAt)}</span>
										</p>
										{issue.ignoredBy && (
											<p className="text-muted-foreground text-xs">
												Matched ignore rule{" "}
												<code className="font-mono">{issue.ignoredBy}</code>
											</p>
										)}
									</div>
									<Tag variant={status.variant} className="shrink-0 self-start">
										{status.label}
									</Tag>
								</li>
							);
						})}
					</ul>
				)}
			</CardContent>
		</Card>
	);
}

function RulesEditor({
	rules,
	disabled,
	maxRules,
	maxLength,
	onChange,
}: {
	rules: IgnoreRule[];
	disabled: boolean;
	maxRules: number;
	maxLength: number;
	onChange: (rules: IgnoreRule[]) => void;
}) {
	const update = (index: number, rule: Partial<IgnoreRule>) => {
		onChange(
			rules.map((current, i) =>
				i === index ? { ...current, ...rule } : current,
			),
		);
	};
	return (
		<div className="space-y-3">
			<div className="space-y-1">
				<Label>Ignore rules</Label>
				<p className="text-muted-foreground text-sm">
					Errors whose field contains the pattern never alert. Matching ignores
					case; <code>*</code> matches any text and <code>?</code> one
					character.
				</p>
			</div>
			{rules.map((rule, index) => (
				<div
					key={index}
					className="flex flex-col gap-2 sm:flex-row sm:items-center"
				>
					<Select
						value={rule.field}
						disabled={disabled}
						onValueChange={(field) => {
							if (field) {
								update(index, { field: field as IgnoreRule["field"] });
							}
						}}
					>
						<SelectTrigger className="w-full sm:w-44" aria-label="Field">
							<SelectValue>{FIELD_LABELS[rule.field]}</SelectValue>
						</SelectTrigger>
						<SelectContent>
							{Object.entries(FIELD_LABELS).map(([value, label]) => (
								<SelectItem key={value} value={value}>
									{label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<div className="flex min-w-0 flex-1 gap-2">
						<Input
							value={rule.pattern}
							disabled={disabled}
							maxLength={maxLength}
							placeholder="ResizeObserver loop*"
							aria-label="Pattern"
							className="font-mono"
							onChange={(event) => {
								update(index, { pattern: event.target.value });
							}}
						/>
						<Button
							variant="outline"
							size="icon"
							disabled={disabled}
							aria-label="Remove rule"
							onClick={() => {
								onChange(rules.filter((_, i) => i !== index));
							}}
						>
							<Trash2 className="h-4 w-4" />
						</Button>
					</div>
				</div>
			))}
			<Button
				variant="outline"
				size="sm"
				disabled={disabled || rules.length >= maxRules}
				onClick={() => {
					onChange([...rules, { field: "message", pattern: "" }]);
				}}
			>
				<Plus className="mr-2 h-4 w-4" />
				Add rule
			</Button>
		</div>
	);
}

export function ErrorAlertsPanel({ projectId }: { projectId: string }) {
	const api = useApi();
	const request = { params: { path: { id: projectId } } };
	const settings = api.useQuery("get", "/projects/{id}/error-alerts", request);
	const history = api.useQuery("get", "/projects/{id}/error-alerts/history", {
		params: { path: { id: projectId }, query: { limit: 50 } },
	});
	const [draft, setDraft] = useState<Config | null>(null);
	const queryClient = useQueryClient();

	const save = api.useMutation("put", "/projects/{id}/error-alerts", {
		onSuccess: (saved) => {
			queryClient.setQueryData(
				api.queryOptions("get", "/projects/{id}/error-alerts", request)
					.queryKey,
				saved,
			);
			setDraft(null);
			toast.success("Alert settings saved");
		},
		onError: (error) => {
			toast.error(errorMessage(error, "Alert settings could not be saved"));
		},
	});
	const test = api.useMutation("post", "/projects/{id}/error-alerts/test", {
		onSuccess: (data) => {
			toast.success(`Test alert sent to ${data.recipients.join(", ")}`);
			void settings.refetch();
		},
		onError: (error) => {
			toast.error(errorMessage(error, "The test alert could not be sent"));
		},
	});

	if (!settings.data) {
		return (
			<div className="space-y-4">
				<Skeleton className="h-96 w-full" />
			</div>
		);
	}

	const data = settings.data;
	const config = draft ?? toConfig(data);
	const disabled = !data.canManage || save.isPending;
	const change = (next: Partial<Config>) => {
		setDraft({ ...config, ...next });
	};
	const recipientIds = new Set(config.email.recipientUserIds);
	const hasBlankRule = config.ignoreRules.some((rule) => !rule.pattern.trim());

	return (
		<div className="space-y-6">
			<Card>
				<CardHeader className="flex-col items-start gap-2">
					<div className="flex flex-wrap items-center gap-2">
						<BellRing className="h-5 w-5" aria-hidden="true" />
						<CardTitle>Error alerts</CardTitle>
						<Badge variant="secondary">Beta</Badge>
					</div>
					<CardDescription>
						Get an email the first time your project hits an error it has not
						hit before: in requests, cron jobs, workflows, queues, inbound
						email, auth hooks or deploys. Each error is reported once, and
						several new errors arrive together in one email.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-6">
					<div className="flex items-start justify-between gap-4">
						<div className="space-y-1">
							<Label htmlFor="error-alerts-enabled">Alert on new errors</Label>
							<p className="text-muted-foreground text-sm">
								{data.config.enabled && !data.config.active
									? "Starting: errors that already exist are being recorded, so only errors from now on are reported."
									: "Errors that already exist when you turn this on are not reported."}
							</p>
						</div>
						<Switch
							id="error-alerts-enabled"
							checked={config.enabled}
							disabled={disabled}
							onCheckedChange={(enabled) => {
								change({ enabled });
							}}
						/>
					</div>

					<div className="space-y-3">
						<div className="space-y-1">
							<Label>Email recipients</Label>
							<p className="text-muted-foreground text-sm">
								{recipientIds.size === 0
									? "No one selected: the organization's owners are emailed."
									: "Only the selected members are emailed."}{" "}
								Members without a verified email address are skipped.
							</p>
						</div>
						<ul className="grid gap-2 sm:grid-cols-2">
							{data.members.map((member) => (
								<li key={member.userId}>
									<label className="hover:bg-muted/50 flex min-h-10 cursor-pointer items-center gap-3 border px-3 py-2">
										<Checkbox
											checked={recipientIds.has(member.userId)}
											disabled={
												disabled ||
												(!recipientIds.has(member.userId) &&
													recipientIds.size >= data.limits.maxRecipients)
											}
											onCheckedChange={(checked) => {
												const next = new Set(recipientIds);
												if (checked) {
													next.add(member.userId);
												} else {
													next.delete(member.userId);
												}
												change({
													email: {
														...config.email,
														recipientUserIds: Array.from(next),
													},
												});
											}}
										/>
										<span className="min-w-0">
											<span className="block truncate text-sm">
												{member.name || member.email}
											</span>
											<span className="text-muted-foreground block truncate text-xs">
												{member.email} · {member.role}
											</span>
										</span>
									</label>
								</li>
							))}
						</ul>
						{!draft && (
							<p className="text-muted-foreground text-xs">
								Sends to:{" "}
								{data.recipients.length
									? data.recipients.join(", ")
									: "nobody with a verified email address"}
							</p>
						)}
					</div>

					<div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
						<div className="space-y-1">
							<Label>Daily limit</Label>
							<p className="text-muted-foreground text-sm">
								At most this many alert emails per day (UTC). Errors past the
								limit are still listed below.
							</p>
						</div>
						<Select
							value={String(config.dailyLimit)}
							disabled={disabled}
							onValueChange={(value) => {
								if (value) {
									change({ dailyLimit: Number(value) });
								}
							}}
						>
							<SelectTrigger
								className="w-full sm:w-36"
								aria-label="Daily limit"
							>
								<SelectValue>{`${config.dailyLimit} per day`}</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{Array.from(
									{ length: data.limits.maxDailyLimit },
									(_, index) => index + 1,
								).map((limit) => (
									<SelectItem key={limit} value={String(limit)}>
										{limit} per day
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					<CoveredSources />

					<RulesEditor
						rules={config.ignoreRules}
						disabled={disabled}
						maxRules={data.limits.maxIgnoreRules}
						maxLength={data.limits.maxPatternLength}
						onChange={(ignoreRules) => {
							change({ ignoreRules });
						}}
					/>

					{!data.canManage && (
						<p className="text-muted-foreground text-sm">
							Only organization owners and admins can change alerts.
						</p>
					)}
				</CardContent>
				<CardFooter className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
					<p className="text-muted-foreground text-sm">
						{data.usage.sentToday} of {data.config.dailyLimit} alert emails sent
						today
					</p>
					{data.canManage && (
						<div className="flex flex-col gap-2 sm:flex-row">
							<Button
								variant="outline"
								disabled={test.isPending || Boolean(draft) || save.isPending}
								onClick={() => {
									test.mutate(request);
								}}
							>
								<Send className="mr-2 h-4 w-4" />
								{test.isPending ? "Sending…" : "Send test alert"}
							</Button>
							<Button
								disabled={!draft || save.isPending || hasBlankRule}
								onClick={() => {
									save.mutate({
										...request,
										body: {
											...config,
											ignoreRules: config.ignoreRules.map((rule) => ({
												...rule,
												pattern: rule.pattern.trim(),
											})),
										},
									});
								}}
							>
								{save.isPending ? "Saving…" : "Save"}
							</Button>
						</div>
					)}
				</CardFooter>
			</Card>

			<AlertHistory
				issues={history.data?.issues ?? []}
				isLoading={history.isLoading}
			/>
		</div>
	);
}
