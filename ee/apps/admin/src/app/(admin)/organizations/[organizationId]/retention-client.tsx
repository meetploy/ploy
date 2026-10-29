"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import {
	LOG_RETENTION_DAYS_MAX,
	LOG_RETENTION_DAYS_MIN,
} from "@meetploy/shared";
import {
	Badge,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Input,
	Label,
} from "@meetploy/storybook";

function formatDays(days: number) {
	return `${days} ${days === 1 ? "day" : "days"}`;
}

export function OrganizationRetentionClient({
	organizationId,
	logRetention,
}: {
	organizationId: string;
	logRetention: {
		days: number;
		planDefaultDays: number;
		overrideDays: number | null;
	};
}) {
	const api = useApi();
	const router = useRouter();
	const [value, setValue] = useState(String(logRetention.days));

	const updateRetention = api.useMutation(
		"patch",
		"/admin/organizations/{organizationId}/log-retention",
		{
			onSuccess: (result) => {
				const { logRetention: updated } = result.organization;
				toast.success(
					updated.overrideDays === null
						? `Retention reset to the plan default (${formatDays(updated.days)})`
						: `Retention set to ${formatDays(updated.days)}`,
				);
				router.refresh();
			},
			onError: () => {
				toast.error("Could not update the retention");
			},
		},
	);

	const days = Number(value);
	const valid =
		Number.isInteger(days) &&
		days >= LOG_RETENTION_DAYS_MIN &&
		days <= LOG_RETENTION_DAYS_MAX;
	const changed = days !== logRetention.overrideDays;
	const isOverride = logRetention.overrideDays !== null;

	return (
		<Card>
			<CardHeader>
				<CardTitle className="shrink-0 whitespace-nowrap">
					Log retention
				</CardTitle>
				<CardDescription>
					Request, runtime and database usage logs, analytics detail and request
					diagnostics older than this are deleted by the hourly retention job.
				</CardDescription>
			</CardHeader>
			<CardContent className="flex flex-col gap-4">
				<div className="flex flex-wrap items-center gap-2 text-sm">
					<span className="text-muted-foreground">Effective retention</span>
					<span className="font-medium tabular-nums">
						{formatDays(logRetention.days)}
					</span>
					<Badge variant={isOverride ? "default" : "secondary"}>
						{isOverride ? "Override" : "Plan default"}
					</Badge>
					{isOverride ? (
						<span className="text-muted-foreground">
							Plan default is {formatDays(logRetention.planDefaultDays)}.
						</span>
					) : null}
				</div>
				<div className="flex flex-wrap items-end gap-3">
					<div className="flex flex-col gap-2">
						<Label htmlFor="log-retention-days">Retention (days)</Label>
						<Input
							id="log-retention-days"
							type="number"
							min={LOG_RETENTION_DAYS_MIN}
							max={LOG_RETENTION_DAYS_MAX}
							step={1}
							value={value}
							onChange={(event) => setValue(event.target.value)}
							disabled={updateRetention.isPending}
							className="w-[200px]"
						/>
					</div>

					<Button
						disabled={!valid || !changed || updateRetention.isPending}
						onClick={() => {
							updateRetention.mutate({
								params: { path: { organizationId } },
								body: { days },
							});
						}}
					>
						{updateRetention.isPending ? (
							<Loader2 className="h-4 w-4 animate-spin" />
						) : null}
						Save override
					</Button>

					<Button
						variant="outline"
						disabled={!isOverride || updateRetention.isPending}
						onClick={() => {
							updateRetention.mutate({
								params: { path: { organizationId } },
								body: { days: null },
							});
						}}
					>
						Reset to plan default
					</Button>
				</div>
				{!valid ? (
					<p className="text-destructive text-sm">
						Enter a whole number of days from {LOG_RETENTION_DAYS_MIN} to{" "}
						{LOG_RETENTION_DAYS_MAX}.
					</p>
				) : null}
			</CardContent>
		</Card>
	);
}
