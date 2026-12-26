"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { DestructiveConfirmation } from "@/components/analytics/product-analytics-settings";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import {
	canManageOrganization,
	REQUEST_LOGS_CHANGE_SECONDS,
	REQUEST_LOGS_OFF_SECTIONS,
	REQUEST_LOGS_OFF_SUMMARY,
} from "@meetploy/shared";
import {
	Badge,
	Button,
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	Checkbox,
	Label,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type RequestLogSetting =
	paths["/projects/{id}/request-log-setting"]["get"]["responses"][200]["content"]["application/json"];

const SETTING_NAMES = { full: "Full", off: "Off" } as const;

const CLEANUP_TEXTS = {
	waiting:
		"The deletion starts once the last requests are billed, usually within a few minutes.",
	running: "The stored request data is being deleted.",
	completed: "The stored request data is deleted.",
} as const;

const CLEANUP_REFETCH_MS = 10_000;

const FULL_SUMMARY =
	"Ploy stores every request with its exact time, URL, headers, status and duration.";

export function RequestLogSettings({ projectId }: { projectId: string }) {
	const api = useApi();
	const router = useRouter();
	const { selectedOrganization } = useDashboardContext();
	const setting = api.useQuery(
		"get",
		"/projects/{id}/request-log-setting",
		{ params: { path: { id: projectId } } },
		{
			refetchInterval: ({ state }) => {
				const cleanup = state.data?.cleanup;
				return cleanup && !cleanup.completedAt ? CLEANUP_REFETCH_MS : false;
			},
		},
	);
	const restart = api.useMutation(
		"post",
		"/projects/{id}/request-log-setting/restart-cleanup",
	);
	const change = api.useMutation("patch", "/projects/{id}/request-log-setting");

	if (setting.isPending) {
		return <p className="text-muted-foreground text-sm">Loading…</p>;
	}
	if (setting.error || !setting.data) {
		return (
			<p role="alert" className="text-destructive text-sm">
				The request logs setting could not be loaded. Try again later.
			</p>
		);
	}

	const save = (
		body: Parameters<typeof change.mutate>[0]["body"],
		done?: () => void,
	) => {
		const known = setting.data.analyticsInUse.length;
		change.mutate(
			{ params: { path: { id: projectId } }, body },
			{
				onSuccess: () => {
					done?.();
					toast.success(
						`Request logs are ${body.requestLogs === "off" ? "off" : "on"}. This takes effect within ${REQUEST_LOGS_CHANGE_SECONDS} seconds.`,
					);
					// The project of the dashboard and the analytics' own settings.
					router.refresh();
				},
				onSettled: async (_, error) => {
					const latest = await setting.refetch();
					// Turned on since the page was opened. The dialog asks for it now.
					if (error && latest.data?.analyticsInUse.length !== known) {
						change.reset();
					}
				},
			},
		);
	};

	return (
		<RequestLogSettingsView
			setting={setting.data}
			canManage={canManageOrganization(selectedOrganization?.userRole)}
			pending={change.isPending}
			error={change.error?.message}
			onTurnOff={(turnOffAnalytics, done) => {
				save(
					{
						requestLogs: "off",
						deleteStoredRequestData: "DELETE",
						...(turnOffAnalytics && { turnOffAnalytics }),
					},
					done,
				);
			}}
			onTurnOn={() => save({ requestLogs: "full" })}
			restarting={restart.isPending}
			restartError={restart.error?.message}
			onRestart={() => {
				restart.mutate(
					{ params: { path: { id: projectId } } },
					{ onSettled: () => void setting.refetch() },
				);
			}}
		/>
	);
}

export function RequestLogSettingsView({
	setting,
	canManage,
	pending,
	error,
	onTurnOff,
	onTurnOn,
	restarting,
	restartError,
	onRestart,
}: {
	setting: RequestLogSetting;
	canManage: boolean;
	pending: boolean;
	error?: string;
	onTurnOff: (turnOffAnalytics: boolean, done: () => void) => void;
	onTurnOn: () => void;
	restarting: boolean;
	restartError?: string;
	onRestart: () => void;
}) {
	const off = setting.requestLogs === "off";
	return (
		<div className="space-y-6">
			<Card>
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						Current setting
						<Badge variant={off ? "default" : "secondary"}>
							{SETTING_NAMES[setting.requestLogs]}
						</Badge>
					</CardTitle>
				</CardHeader>
				<CardContent className="space-y-2 text-sm">
					<p className="text-muted-foreground">
						{off ? REQUEST_LOGS_OFF_SUMMARY : FULL_SUMMARY}
					</p>
					{setting.appliesAt && (
						<p>
							The last change takes effect by{" "}
							{new Date(setting.appliesAt).toLocaleTimeString()}. Until then,
							some requests can still follow the setting before.
						</p>
					)}
				</CardContent>
			</Card>

			{setting.cleanup && (
				<Card>
					<CardHeader>
						<CardTitle>Deletion of stored request data</CardTitle>
					</CardHeader>
					<CardContent className="space-y-3 text-sm">
						<p role="status">
							{CLEANUP_TEXTS[setting.cleanup.status]}{" "}
							<span className="text-muted-foreground">
								{setting.cleanup.rows.toLocaleString()} entries, started{" "}
								{new Date(setting.cleanup.startedAt).toLocaleString()}
								{setting.cleanup.completedAt &&
									`, finished ${new Date(setting.cleanup.completedAt).toLocaleString()}`}
								.
							</span>
						</p>
						{setting.cleanup.lastError && (
							<p className="text-destructive">{setting.cleanup.lastError}</p>
						)}
						{off && canManage && setting.cleanup.completedAt && (
							<div className="space-y-2">
								<Button
									variant="outline"
									size="sm"
									disabled={restarting}
									onClick={onRestart}
								>
									{restarting ? "Starting…" : "Delete again"}
								</Button>
								<p className="text-muted-foreground">
									Only needed if data came back, for example with a restored
									backup.
								</p>
							</div>
						)}
						{restartError && (
							<p role="alert" className="text-destructive">
								{restartError}
							</p>
						)}
					</CardContent>
				</Card>
			)}

			<Card>
				<CardHeader>
					<CardTitle>
						{off
							? "While request logs are off"
							: "If you turn request logs off"}
					</CardTitle>
				</CardHeader>
				<CardContent className="space-y-6">
					{!off && (
						<p className="text-muted-foreground text-sm">
							{REQUEST_LOGS_OFF_SUMMARY}
						</p>
					)}
					{REQUEST_LOGS_OFF_SECTIONS.map((section) => (
						<section key={section.title} className="space-y-2">
							<h3 className="text-sm font-semibold">{section.title}</h3>
							<dl className="divide-y text-sm">
								{section.items.map((item) => (
									<div
										key={item.label}
										className="grid gap-1 py-2 md:grid-cols-[14rem_1fr] md:gap-4"
									>
										<dt className="font-medium">{item.label}</dt>
										<dd className="text-muted-foreground">{item.text}</dd>
									</div>
								))}
							</dl>
						</section>
					))}
					<p className="text-muted-foreground text-sm">
						A change takes up to {REQUEST_LOGS_CHANGE_SECONDS} seconds to take
						effect.
					</p>
					<RequestLogsAction
						setting={setting}
						canManage={canManage}
						pending={pending}
						error={error}
						onTurnOff={onTurnOff}
						onTurnOn={onTurnOn}
					/>
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Changes</CardTitle>
				</CardHeader>
				<CardContent>
					{setting.changes.length === 0 ? (
						<p className="text-muted-foreground text-sm">
							The setting has never been changed.
						</p>
					) : (
						<ul className="divide-y text-sm">
							{setting.changes.map((entry) => (
								<li
									key={entry.id}
									className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2"
								>
									<span>
										{entry.user?.name ?? "A deleted user"} changed{" "}
										{SETTING_NAMES[entry.oldValue]} to{" "}
										{SETTING_NAMES[entry.newValue]}
									</span>
									<time
										dateTime={entry.createdAt}
										className="text-muted-foreground"
									>
										{new Date(entry.createdAt).toLocaleString()}
									</time>
								</li>
							))}
						</ul>
					)}
				</CardContent>
			</Card>
		</div>
	);
}

function RequestLogsAction({
	setting,
	canManage,
	pending,
	error,
	onTurnOff,
	onTurnOn,
}: Pick<
	Parameters<typeof RequestLogSettingsView>[0],
	"setting" | "canManage" | "pending" | "error" | "onTurnOff" | "onTurnOn"
>) {
	// Which analytics were confirmed: a tick for "web" says nothing about "product".
	const [confirmedFor, setConfirmedFor] = useState("");
	if (!canManage) {
		return (
			<p className="text-muted-foreground text-sm">
				Only organization owners and admins can change this setting.
			</p>
		);
	}
	if (setting.requestLogs === "off") {
		return (
			<div className="space-y-2">
				<Button disabled={pending} onClick={onTurnOn}>
					{pending ? "Saving…" : "Turn request logs on"}
				</Button>
				<p className="text-muted-foreground text-sm">
					Requests are stored in full from then on. Web and product analytics
					stay off until you turn them on.
				</p>
				{error && (
					<p role="alert" className="text-destructive text-sm">
						{error}
					</p>
				)}
			</div>
		);
	}
	if (!setting.available) {
		return (
			<p className="text-muted-foreground text-sm">
				Request logs cannot be turned off on this installation yet.
			</p>
		);
	}
	const analytics = setting.analyticsInUse.join(" and ");
	return (
		<DestructiveConfirmation
			title="Turn request logs off?"
			description="The stored request data of this project is deleted for good. Read what else changes on this page first."
			trigger="Turn request logs off"
			pending={pending}
			error={error}
			blocked={analytics !== "" && analytics !== confirmedFor}
			onConfirm={(done) => onTurnOff(analytics !== "", done)}
		>
			{analytics && (
				<div className="flex items-start gap-2">
					<Checkbox
						id="turn-off-analytics"
						checked={analytics === confirmedFor}
						onCheckedChange={(checked) => {
							setConfirmedFor(checked ? analytics : "");
						}}
					/>
					<Label htmlFor="turn-off-analytics" className="leading-normal">
						Also turn {analytics} analytics off, because it stores the time of
						each visit
					</Label>
				</div>
			)}
		</DestructiveConfirmation>
	);
}
