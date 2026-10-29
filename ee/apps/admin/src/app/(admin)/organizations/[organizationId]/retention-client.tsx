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
	const changed =
		days !== logRetention.days || logRetention.overrideDays === null;
	const isOverride = logRetention.overrideDays !== null;

	return (
		<Card>
			<CardHeader>
				<div className="flex flex-wrap items-center gap-2">
					<CardTitle>Log retention</CardTitle>
					<Badge variant={isOverride ? "default" : "secondary"}>
						{isOverride ? "Override" : "Plan default"}
					</Badge>
				</div>
				<CardDescription>
					How long request logs, runtime logs, database usage logs, analytics
					detail and request diagnostics are kept. Currently{" "}
					{formatDays(logRetention.days)}
					{isOverride
						? `; the plan default is ${formatDays(logRetention.planDefaultDays)}.`
						: ", the plan default."}{" "}
					Older data is deleted by the next hourly retention run.
				</CardDescription>
			</CardHeader>
			<CardContent>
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
					<p className="text-destructive mt-2 text-sm">
						Enter a whole number of days from {LOG_RETENTION_DAYS_MIN} to{" "}
						{LOG_RETENTION_DAYS_MAX}.
					</p>
				) : null}
			</CardContent>
		</Card>
	);
}
