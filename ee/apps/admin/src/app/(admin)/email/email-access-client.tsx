"use client";

import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import {
	Badge,
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Skeleton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Textarea,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

type EmailAccessRequest =
	paths["/admin/email/access"]["get"]["responses"][200]["content"]["application/json"]["requests"][number];
type AccessStatus = EmailAccessRequest["status"];
type StatusFilter = AccessStatus | "all";
type NoteAction = "reject" | "suspend";

const PLATFORM_DOMAIN_SUFFIX = "ploy.email";
const DEFAULT_DAILY_LIMIT = 500;
const MAX_DAILY_LIMIT = 1_000_000;

const STATUS_LABELS: Record<StatusFilter, string> = {
	requested: "Requested",
	approved: "Approved",
	rejected: "Rejected",
	suspended: "Suspended",
	all: "All requests",
};

const numberFormatter = new Intl.NumberFormat("en-US");

function formatDate(value: string) {
	return new Date(value).toLocaleDateString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
	});
}

function StatusBadge({ status }: { status: AccessStatus }) {
	switch (status) {
		case "approved":
			return <Badge variant="secondary">Approved</Badge>;
		case "rejected":
		case "suspended":
			return <Badge variant="destructive">{STATUS_LABELS[status]}</Badge>;
		default:
			return <Badge variant="outline">Requested</Badge>;
	}
}

export function EmailAccessClient() {
	const api = useApi();
	const [status, setStatus] = useState<StatusFilter>("requested");
	const [approving, setApproving] = useState<EmailAccessRequest | null>(null);
	const [noteTarget, setNoteTarget] = useState<{
		request: EmailAccessRequest;
		action: NoteAction;
	} | null>(null);

	const { data, isLoading, error, refetch } = api.useQuery(
		"get",
		"/admin/email/access",
		{ params: { query: status === "all" ? {} : { status } } },
	);

	const onReviewed = async () => {
		await refetch();
	};

	return (
		<div className="flex flex-col gap-6">
			<div className="flex items-center gap-3">
				<Select
					value={status}
					onValueChange={(value) => {
						setStatus(value as StatusFilter);
					}}
				>
					<SelectTrigger className="sm:w-44">
						<SelectValue>{STATUS_LABELS[status]}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{(Object.keys(STATUS_LABELS) as StatusFilter[]).map((value) => (
							<SelectItem key={value} value={value}>
								{STATUS_LABELS[value]}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				{data ? (
					<p className="text-muted-foreground text-sm">
						{numberFormatter.format(data.requests.length)}{" "}
						{data.requests.length === 1 ? "request" : "requests"}
					</p>
				) : null}
			</div>

			{isLoading ? (
				<div className="flex flex-col gap-2">
					<Skeleton className="h-12 w-full" />
					<Skeleton className="h-12 w-full" />
					<Skeleton className="h-12 w-full" />
				</div>
			) : error || !data ? (
				<p className="text-muted-foreground text-sm">
					Could not load email access requests.
				</p>
			) : (
				<div className="border-border bg-card overflow-x-auto rounded-lg border">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Organization</TableHead>
								<TableHead>Requested by</TableHead>
								<TableHead>Use case</TableHead>
								<TableHead>Created</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Platform domain</TableHead>
								<TableHead>Daily limit</TableHead>
								<TableHead className="text-right">Actions</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{data.requests.length === 0 ? (
								<TableRow>
									<TableCell
										colSpan={8}
										className="text-muted-foreground h-24 text-center"
									>
										No email access requests match this filter.
									</TableCell>
								</TableRow>
							) : (
								data.requests.map((request) => (
									<TableRow key={request.organizationId}>
										<TableCell className="align-top">
											<Link
												prefetch={true}
												href={`/organizations/${request.organizationId}`}
												className="text-foreground font-medium hover:underline"
											>
												{request.organizationName}
											</Link>
											<p className="text-muted-foreground text-xs">
												{request.organizationId}
											</p>
										</TableCell>
										<TableCell className="align-top text-sm">
											{request.requestedByEmail ?? (
												<span className="text-muted-foreground">—</span>
											)}
										</TableCell>
										<TableCell className="align-top">
											<p className="max-w-md min-w-64 text-sm break-words whitespace-pre-wrap">
												{request.useCase}
											</p>
											{request.reviewNote ? (
												<p className="text-muted-foreground mt-2 max-w-md text-xs whitespace-pre-wrap">
													Note: {request.reviewNote}
												</p>
											) : null}
										</TableCell>
										<TableCell className="text-muted-foreground align-top text-sm whitespace-nowrap">
											{formatDate(request.createdAt)}
										</TableCell>
										<TableCell className="align-top">
											<StatusBadge status={request.status} />
										</TableCell>
										<TableCell className="align-top font-mono text-sm">
											{request.platformDomain ?? (
												<span className="text-muted-foreground font-sans">
													—
												</span>
											)}
										</TableCell>
										<TableCell className="align-top tabular-nums">
											{numberFormatter.format(request.projectDailyLimit)}
										</TableCell>
										<TableCell className="align-top">
											<div className="flex justify-end gap-2">
												{request.status !== "approved" ? (
													<Button
														size="sm"
														onClick={() => {
															setApproving(request);
														}}
													>
														{request.status === "suspended"
															? "Resume"
															: "Approve"}
													</Button>
												) : null}
												{request.status === "requested" ? (
													<Button
														size="sm"
														variant="outline"
														onClick={() => {
															setNoteTarget({ request, action: "reject" });
														}}
													>
														Reject
													</Button>
												) : null}
												{request.status === "approved" ? (
													<Button
														size="sm"
														variant="destructive"
														onClick={() => {
															setNoteTarget({ request, action: "suspend" });
														}}
													>
														Suspend
													</Button>
												) : null}
											</div>
										</TableCell>
									</TableRow>
								))
							)}
						</TableBody>
					</Table>
				</div>
			)}

			{approving ? (
				<ApproveDialog
					key={approving.organizationId}
					request={approving}
					onClose={() => {
						setApproving(null);
					}}
					onDone={onReviewed}
				/>
			) : null}
			{noteTarget ? (
				<NoteDialog
					key={`${noteTarget.action}-${noteTarget.request.organizationId}`}
					request={noteTarget.request}
					action={noteTarget.action}
					onClose={() => {
						setNoteTarget(null);
					}}
					onDone={onReviewed}
				/>
			) : null}
		</div>
	);
}

function ApproveDialog({
	request,
	onClose,
	onDone,
}: {
	request: EmailAccessRequest;
	onClose: () => void;
	onDone: () => Promise<void>;
}) {
	const api = useApi();
	const [subdomain, setSubdomain] = useState(request.suggestedSubdomain);
	const [dailyLimit, setDailyLimit] = useState(
		String(request.projectDailyLimit || DEFAULT_DAILY_LIMIT),
	);

	const approve = api.useMutation(
		"post",
		"/admin/email/access/{organizationId}/approve",
		{
			onSuccess: async (result) => {
				toast.success(
					`Approved email for ${result.request.organizationName}${
						result.request.platformDomain
							? ` (${result.request.platformDomain})`
							: ""
					}`,
				);
				onClose();
				await onDone();
			},
		},
	);

	const limit = Number.parseInt(dailyLimit, 10);
	const limitValid =
		Number.isInteger(limit) && limit >= 1 && limit <= MAX_DAILY_LIMIT;
	const label = subdomain.trim().toLowerCase();
	const needsSubdomain = !request.platformDomain;

	return (
		<Dialog
			open={true}
			onOpenChange={(open) => {
				if (!open) {
					onClose();
				}
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{request.status === "suspended" ? "Resume" : "Approve"} email for{" "}
						{request.organizationName}
					</DialogTitle>
					<DialogDescription>
						{needsSubdomain
							? "Approving provisions the organization's ploy.email sending domain. The subdomain cannot be changed later."
							: "The organization keeps its existing ploy.email sending domain."}
					</DialogDescription>
				</DialogHeader>

				<div className="flex flex-col gap-4">
					<div className="flex flex-col gap-2">
						<Label htmlFor="email-subdomain">Sending domain</Label>
						{needsSubdomain ? (
							<>
								<div className="flex items-center gap-2">
									<Input
										id="email-subdomain"
										value={subdomain}
										autoComplete="off"
										onChange={(event) => {
											setSubdomain(event.target.value);
										}}
									/>
									<span className="text-muted-foreground font-mono text-sm whitespace-nowrap">
										.{PLATFORM_DOMAIN_SUFFIX}
									</span>
								</div>
								<p className="text-muted-foreground text-xs">
									Emails will be sent from{" "}
									<span className="font-mono">
										{label || "…"}.{PLATFORM_DOMAIN_SUFFIX}
									</span>
								</p>
							</>
						) : (
							<p className="font-mono text-sm">{request.platformDomain}</p>
						)}
					</div>

					<div className="flex flex-col gap-2">
						<Label htmlFor="email-daily-limit">Daily limit per project</Label>
						<Input
							id="email-daily-limit"
							type="number"
							min={1}
							max={MAX_DAILY_LIMIT}
							value={dailyLimit}
							onChange={(event) => {
								setDailyLimit(event.target.value);
							}}
						/>
						<p className="text-muted-foreground text-xs">
							Emails each project may send per UTC day.
						</p>
					</div>
				</div>

				<DialogFooter>
					<Button
						variant="outline"
						onClick={onClose}
						disabled={approve.isPending}
					>
						Cancel
					</Button>
					<Button
						disabled={
							approve.isPending || !limitValid || (needsSubdomain && !label)
						}
						onClick={() => {
							approve.mutate({
								params: { path: { organizationId: request.organizationId } },
								body: {
									...(needsSubdomain ? { subdomain: label } : {}),
									projectDailyLimit: limit,
								},
							});
						}}
					>
						{approve.isPending ? "Approving…" : "Approve"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

const NOTE_COPY: Record<
	NoteAction,
	{ title: string; description: string; confirm: string; pending: string }
> = {
	reject: {
		title: "Reject email request",
		description:
			"The note is shown to the organization. They can update their use case and request again.",
		confirm: "Reject",
		pending: "Rejecting…",
	},
	suspend: {
		title: "Suspend email sending",
		description:
			"Sending stops immediately for every project in the organization. The note is shown to the organization, and they cannot re-request access.",
		confirm: "Suspend",
		pending: "Suspending…",
	},
};

function NoteDialog({
	request,
	action,
	onClose,
	onDone,
}: {
	request: EmailAccessRequest;
	action: NoteAction;
	onClose: () => void;
	onDone: () => Promise<void>;
}) {
	const api = useApi();
	const [note, setNote] = useState("");
	const copy = NOTE_COPY[action];

	const mutationOptions = {
		onSuccess: async () => {
			toast.success(
				action === "reject"
					? `Rejected ${request.organizationName}`
					: `Suspended email for ${request.organizationName}`,
			);
			onClose();
			await onDone();
		},
	};
	const reject = api.useMutation(
		"post",
		"/admin/email/access/{organizationId}/reject",
		mutationOptions,
	);
	const suspend = api.useMutation(
		"post",
		"/admin/email/access/{organizationId}/suspend",
		mutationOptions,
	);
	const mutation = action === "reject" ? reject : suspend;
	const trimmed = note.trim();

	return (
		<Dialog
			open={true}
			onOpenChange={(open) => {
				if (!open) {
					onClose();
				}
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{copy.title}: {request.organizationName}
					</DialogTitle>
					<DialogDescription>{copy.description}</DialogDescription>
				</DialogHeader>

				<div className="flex flex-col gap-2">
					<Label htmlFor="email-review-note">Note (required)</Label>
					<Textarea
						id="email-review-note"
						rows={4}
						maxLength={1000}
						value={note}
						onChange={(event) => {
							setNote(event.target.value);
						}}
					/>
				</div>

				<DialogFooter>
					<Button
						variant="outline"
						onClick={onClose}
						disabled={mutation.isPending}
					>
						Cancel
					</Button>
					<Button
						variant="destructive"
						disabled={mutation.isPending || !trimmed}
						onClick={() => {
							mutation.mutate({
								params: { path: { organizationId: request.organizationId } },
								body: { note: trimmed },
							});
						}}
					>
						{mutation.isPending ? copy.pending : copy.confirm}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
