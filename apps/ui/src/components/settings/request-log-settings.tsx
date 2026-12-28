"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import {
	canManageOrganization,
	REQUEST_LOGS_CHANGE_SECONDS,
	requestLogsOffText,
} from "@meetploy/shared";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	Badge,
	Button,
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type RequestLogSetting =
	paths["/projects/{id}/request-log-setting"]["get"]["responses"][200]["content"]["application/json"];

const SETTING_NAMES = { full: "Full", off: "Off" } as const;

export function RequestLogSettings({ projectId }: { projectId: string }) {
	const api = useApi();
	const router = useRouter();
	const { selectedOrganization } = useDashboardContext();
	const setting = api.useQuery("get", "/projects/{id}/request-log-setting", {
		params: { path: { id: projectId } },
	});
	const change = api.useMutation("patch", "/projects/{id}/request-log-setting");

	if (setting.isPending) {
		return <p className="text-muted-foreground text-sm">Loading…</p>;
	}
	if (!setting.data) {
		return (
			<p role="alert" className="text-destructive text-sm">
				The request logs setting could not be loaded. Try again later.
			</p>
		);
	}

	return (
		<RequestLogSettingsView
			setting={setting.data}
			canManage={canManageOrganization(selectedOrganization?.userRole)}
			pending={change.isPending}
			error={change.error?.message}
			onChange={(requestLogs) => {
				change.mutate(
					{
						params: { path: { id: projectId } },
						body:
							requestLogs === "off"
								? { requestLogs, confirmRecordingStops: true }
								: { requestLogs },
					},
					{
						onSuccess: () => {
							toast.success(
								`Request logs are ${requestLogs === "off" ? "off" : "on"}. This takes effect within ${REQUEST_LOGS_CHANGE_SECONDS} seconds.`,
							);
							void setting.refetch();
							// The project of the dashboard, for the notes on other pages.
							router.refresh();
						},
					},
				);
			}}
		/>
	);
}

interface ViewProps {
	setting: RequestLogSetting;
	canManage: boolean;
	pending: boolean;
	error?: string;
	onChange: (requestLogs: "full" | "off") => void;
}

export function RequestLogSettingsView(props: ViewProps) {
	const { setting } = props;
	const off = setting.requestLogs === "off";
	const { summary, items } = requestLogsOffText(setting.retentionDays);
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
				<CardContent className="space-y-6 text-sm">
					<div className="space-y-2">
						<h3 className="font-semibold">
							{off ? "Request logs are off" : "If you turn request logs off"}
						</h3>
						<p className="text-muted-foreground">{summary}</p>
						<dl className="divide-y">
							{items.map((item) => (
								<div
									key={item.label}
									className="grid gap-1 py-2 md:grid-cols-[14rem_1fr] md:gap-4"
								>
									<dt className="font-medium">{item.label}</dt>
									<dd className="text-muted-foreground">{item.text}</dd>
								</div>
							))}
						</dl>
					</div>
					<RequestLogsAction {...props} />
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Changes</CardTitle>
				</CardHeader>
				<CardContent className="text-sm">
					{setting.changes.length === 0 && (
						<p className="text-muted-foreground">
							The setting has never been changed.
						</p>
					)}
					<ul className="divide-y">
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
	onChange,
}: ViewProps) {
	const [confirming, setConfirming] = useState(false);
	if (!canManage) {
		return (
			<p className="text-muted-foreground">
				Only organization owners and admins can change this setting.
			</p>
		);
	}
	const off = setting.requestLogs === "off";
	if (!off && !setting.available) {
		return (
			<p className="text-muted-foreground">
				Request logs cannot be turned off on this installation yet.
			</p>
		);
	}
	return (
		<div className="space-y-2">
			<Button
				disabled={pending}
				onClick={() => (off ? onChange("full") : setConfirming(true))}
			>
				{off ? "Turn request logs on" : "Turn request logs off"}
			</Button>
			<p className="text-muted-foreground">
				A change takes up to {REQUEST_LOGS_CHANGE_SECONDS} seconds to take
				effect.
			</p>
			{error && (
				<p role="alert" className="text-destructive">
					{error}
				</p>
			)}
			<AlertDialog open={confirming} onOpenChange={setConfirming}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Turn request logs off?</AlertDialogTitle>
						<AlertDialogDescription>
							{requestLogsOffText(setting.retentionDays).summary} Stored request
							logs stay until they are {setting.retentionDays} days old.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							onClick={() => {
								setConfirming(false);
								onChange("off");
							}}
						>
							Turn request logs off
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
