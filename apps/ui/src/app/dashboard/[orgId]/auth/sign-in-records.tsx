"use client";

import { useState } from "react";

import { DestructiveConfirmation } from "@/components/analytics/product-analytics-settings";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";

import { AUTH_SIGN_IN_RECORD_RETENTION_DAYS } from "@meetploy/shared";
import {
	Badge,
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	Label,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

import { SettingRow } from "./setting-row";

const PAGE_SIZE = 10;

const METHOD_LABELS: Record<string, string> = {
	password: "Password",
	passkey: "Passkey",
	magic_link: "Magic link",
	email_code: "Email code",
	oauth: "Social",
	server: "App server",
	google: "Google",
	apple: "Apple",
	github: "GitHub",
};

const RESULTS = {
	success: { label: "Signed in", variant: "secondary" },
	failed: { label: "Failed", variant: "destructive" },
	refused: { label: "Refused", variant: "outline" },
} as const;

const timeFormatter = new Intl.DateTimeFormat("en-US", {
	dateStyle: "medium",
	timeStyle: "short",
});

/** Turning records on waits for Save; turning them off deletes them at once. */
export function SignInRecordsSetting({
	enabled,
	checked,
	onCheckedChange,
	onTurnOff,
	disabled,
}: {
	/** The saved setting. */
	enabled: boolean;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	onTurnOff: () => Promise<void>;
	disabled: boolean;
}) {
	const { docsUrl } = useAppConfig();
	const [error, setError] = useState<string>();
	const description = `Keep time, IP address, browser, method and result of each user's sign-ins for ${String(AUTH_SIGN_IN_RECORD_RETENTION_DAYS)} days in this project's auth database. Organization owners and admins read them under Users. Other members can only see time, method and result, by querying the database.`;
	return (
		<div className="space-y-2">
			{enabled ? (
				<div className="flex items-center justify-between gap-4">
					<div className="space-y-0.5">
						<Label>Sign-in records are on</Label>
						<p className="text-sm text-muted-foreground">{description}</p>
					</div>
					<DestructiveConfirmation
						title="Turn off sign-in records?"
						description="New sign-ins are no longer recorded, and the records kept so far are permanently deleted, usually within ten minutes."
						trigger="Turn off and delete"
						triggerVariant="outline"
						disabled={disabled}
						pending={disabled}
						error={error}
						onConfirm={(done) => {
							setError(undefined);
							onTurnOff().then(done, (reason: unknown) => {
								setError(
									reason instanceof Error
										? reason.message
										: "Could not turn off sign-in records",
								);
							});
						}}
					/>
				</div>
			) : (
				<SettingRow
					title="Keep sign-in records"
					description={description}
					checked={checked}
					onCheckedChange={onCheckedChange}
					disabled={disabled}
				/>
			)}
			<p className="text-xs text-muted-foreground">
				This is personal data of your users, and your app is responsible for it:
				describe it in your app&apos;s privacy policy before you turn it on.{" "}
				{docsUrl && (
					<a
						href={`${docsUrl}/auth/sign-in-records`}
						target="_blank"
						rel="noopener noreferrer"
						className="underline underline-offset-4"
					>
						What to write
					</a>
				)}
			</p>
		</div>
	);
}

export function SignInRecordsDialog({
	orgId,
	authBindingId,
	user,
	onClose,
}: {
	orgId: string;
	authBindingId: string;
	user: { id: string; email: string };
	onClose: () => void;
}) {
	const api = useApi();
	const [offset, setOffset] = useState(0);
	const { data, isLoading, error } = api.useQuery(
		"get",
		"/orgs/{id}/auth-bindings/{authBindingId}/sign-in-records",
		{
			params: {
				path: { id: orgId, authBindingId },
				query: { userId: user.id, limit: PAGE_SIZE, offset },
			},
		},
	);
	const records = data?.records ?? [];
	return (
		<Dialog
			open={true}
			onOpenChange={(open) => {
				if (!open) {
					onClose();
				}
			}}
		>
			<DialogContent className="sm:max-w-3xl">
				<DialogHeader>
					<DialogTitle>Sign-ins</DialogTitle>
					<DialogDescription>
						{user.email}, last {AUTH_SIGN_IN_RECORD_RETENTION_DAYS} days
					</DialogDescription>
				</DialogHeader>
				{error ? (
					<p className="text-sm text-destructive">
						{error.message || "Could not load the sign-ins."}
					</p>
				) : isLoading ? (
					<p className="text-sm text-muted-foreground">Loading sign-ins...</p>
				) : records.length === 0 ? (
					<p className="text-sm text-muted-foreground">
						No sign-ins recorded yet.
					</p>
				) : (
					<div className="overflow-x-auto">
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Time</TableHead>
									<TableHead>IP address</TableHead>
									<TableHead>Browser</TableHead>
									<TableHead>Method</TableHead>
									<TableHead>Result</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{records.map((record) => (
									<TableRow key={record.id}>
										<TableCell className="whitespace-nowrap text-sm">
											{timeFormatter.format(new Date(record.createdAt))}
										</TableCell>
										<TableCell className="font-mono text-xs">
											{record.address ?? "-"}
										</TableCell>
										<TableCell className="text-sm">
											{record.browser ?? "-"}
										</TableCell>
										<TableCell className="text-sm">
											{METHOD_LABELS[record.provider ?? record.method] ??
												record.method}
										</TableCell>
										<TableCell>
											<Badge variant={RESULTS[record.result].variant}>
												{RESULTS[record.result].label}
											</Badge>
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				)}
				{(offset > 0 || data?.hasMore) && (
					<div className="flex justify-end gap-2">
						<Button
							variant="outline"
							size="sm"
							disabled={offset === 0}
							onClick={() => {
								setOffset(Math.max(0, offset - PAGE_SIZE));
							}}
						>
							Newer
						</Button>
						<Button
							variant="outline"
							size="sm"
							disabled={!data?.hasMore}
							onClick={() => {
								setOffset(offset + PAGE_SIZE);
							}}
						>
							Older
						</Button>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
