"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	AlertCircle,
	AlertTriangle,
	CheckCircle2,
	Clock,
	Inbox,
	Loader2,
	Mail,
	PauseCircle,
	Plus,
	RefreshCw,
	Reply,
	Send,
	Server,
	ShieldCheck,
	Trash2,
	XCircle,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/ui/copy-button";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import {
	canManageOrganization,
	describeDmarcSender,
	DMARC_SETTING_LABELS,
	dmarcOtherSendersAdvice,
	EMAIL_INBOUND_MANUAL_RETRIES,
} from "@meetploy/shared";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
	Input,
	Label,
	Switch,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Tag,
	Textarea,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@meetploy/storybook";

import {
	DmarcReportsSection,
	reportedSourceStatus,
	ReportedSourceTag,
	useDmarcReports,
} from "./dmarc-reports-section";

import type { paths } from "@/lib/api/v1";

export type EmailResponse =
	paths["/orgs/{orgId}/email"]["get"]["responses"][200]["content"]["application/json"];
type EmailAccess = NonNullable<EmailResponse["access"]>;
type EmailDomain = EmailResponse["domains"][number];
type EmailDnsRecord = EmailDomain["records"][number];
type RecordCheck = NonNullable<EmailDnsRecord["check"]>;
type EmailInbound =
	paths["/orgs/{orgId}/email/inbound"]["get"]["responses"][200]["content"]["application/json"]["messages"][number];
type EmailOutbound =
	paths["/orgs/{orgId}/email/outbound"]["get"]["responses"][200]["content"]["application/json"]["messages"][number];

const USE_CASE_MIN = 20;
const USE_CASE_MAX = 2000;

const numberFormatter = new Intl.NumberFormat("en-US");

function formatDateTime(value: string) {
	return new Date(value).toLocaleString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

interface Props {
	orgId: string;
	initialEmailData: EmailResponse | null;
}

export function EmailClient({ orgId, initialEmailData }: Props) {
	const api = useApi();
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);

	const { data, isLoading, isError, refetch } = api.useQuery(
		"get",
		"/orgs/{orgId}/email",
		{ params: { path: { orgId } } },
		{ enabled: !!orgId, initialData: initialEmailData ?? undefined },
	);

	if (isLoading) {
		return (
			<div className="flex items-center justify-center h-64">
				<Loader2 className="h-8 w-8 animate-spin" />
			</div>
		);
	}

	const access = data?.access ?? null;
	if (isError) {
		return (
			<Alert variant="destructive">
				<AlertCircle />
				<AlertTitle>Unable to load email settings</AlertTitle>
				<AlertDescription>
					<Button variant="outline" size="sm" onClick={() => void refetch()}>
						Try again
					</Button>
				</AlertDescription>
			</Alert>
		);
	}

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div>
					<h1 className="text-3xl font-bold tracking-tight">Email</h1>
					<p className="text-sm text-muted-foreground mt-1">
						Send and receive email in your projects
					</p>
				</div>

				{access?.status === "approved" ? (
					<ApprovedSection
						orgId={orgId}
						access={access}
						domains={data?.domains ?? []}
						canManage={canManage}
					/>
				) : (
					<>
						<AccessSection
							orgId={orgId}
							access={access}
							canManage={canManage}
						/>
					</>
				)}
				<OrganizationMessagesSection orgId={orgId} />
			</div>
		</div>
	);
}

function useInvalidateEmail(orgId: string) {
	const api = useApi();
	const queryClient = useQueryClient();
	const queryKey = api.queryOptions("get", "/orgs/{orgId}/email", {
		params: { path: { orgId } },
	}).queryKey;

	return {
		queryKey,
		invalidate: () => queryClient.invalidateQueries({ queryKey }),
		update: (updater: (current: EmailResponse) => EmailResponse) => {
			queryClient.setQueryData<EmailResponse>(queryKey, (current) =>
				current ? updater(current) : current,
			);
		},
	};
}

function AccessSection({
	orgId,
	access,
	canManage,
}: {
	orgId: string;
	access: EmailAccess | null;
	canManage: boolean;
}) {
	if (access?.status === "requested") {
		return (
			<Card>
				<CardHeader>
					<div className="flex flex-wrap items-center gap-2">
						<CardTitle>Under review</CardTitle>
						<Tag variant="warning" icon={<Clock className="h-3 w-3" />}>
							Requested
						</Tag>
					</div>
					<CardDescription>
						We review every request by hand and enable email for your
						organization once it is approved. Submitted{" "}
						{formatDateTime(access.createdAt)}.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-2">
					<Label>Your use case</Label>
					<p className="bg-muted rounded-md p-4 text-sm whitespace-pre-wrap break-words">
						{access.useCase}
					</p>
				</CardContent>
			</Card>
		);
	}

	if (access?.status === "suspended") {
		return (
			<>
				<Alert variant="destructive">
					<PauseCircle />
					<AlertTitle>Email sending is paused</AlertTitle>
					<AlertDescription>
						{access.reviewNote && (
							<p className="whitespace-pre-wrap">{access.reviewNote}</p>
						)}
						<p>
							Your projects cannot send email right now. Fix the cause below,
							then contact support to resume sending.
						</p>
					</AlertDescription>
				</Alert>
				<DeliverabilitySection orgId={orgId} />
			</>
		);
	}

	return (
		<>
			{access?.status === "rejected" && (
				<Alert variant="destructive">
					<XCircle />
					<AlertTitle>Your request was not approved</AlertTitle>
					<AlertDescription>
						{access.reviewNote && (
							<p className="whitespace-pre-wrap">{access.reviewNote}</p>
						)}
						<p>You can update your use case and request access again.</p>
					</AlertDescription>
				</Alert>
			)}
			<RequestAccessCard
				orgId={orgId}
				canManage={canManage}
				previousUseCase={access?.useCase ?? ""}
				isRetry={access?.status === "rejected"}
			/>
		</>
	);
}

function RequestAccessCard({
	orgId,
	canManage,
	previousUseCase,
	isRetry,
}: {
	orgId: string;
	canManage: boolean;
	previousUseCase: string;
	isRetry: boolean;
}) {
	const api = useApi();
	const { invalidate } = useInvalidateEmail(orgId);
	const [useCase, setUseCase] = useState(previousUseCase);

	const requestMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/email/access",
		{
			onSuccess: () => {
				void invalidate();
				toast.success("Request submitted. We'll review it shortly.");
			},
		},
	);

	const length = useCase.trim().length;
	const valid = length >= USE_CASE_MIN && length <= USE_CASE_MAX;

	return (
		<Card>
			<CardHeader>
				<div className="flex items-center gap-2">
					<Mail className="h-5 w-5 text-muted-foreground" />
					<CardTitle>
						{isRetry ? "Request email sending again" : "Enable email sending"}
					</CardTitle>
				</div>
				<CardDescription>
					Email sending is enabled per organization after a manual review, which
					keeps deliverability high for everyone. Tell us what your projects
					will send and to whom, for example sign-up confirmations, password
					resets, or receipts.
				</CardDescription>
			</CardHeader>
			<CardContent>
				{canManage ? (
					<form
						className="space-y-4"
						onSubmit={(event) => {
							event.preventDefault();
							if (!valid) {
								return;
							}
							requestMutation.mutate({
								params: { path: { orgId } },
								body: { useCase: useCase.trim() },
							});
						}}
					>
						<div className="space-y-2">
							<Label htmlFor="email-use-case">Use case</Label>
							<Textarea
								id="email-use-case"
								rows={6}
								maxLength={USE_CASE_MAX}
								placeholder="We send account verification and password reset emails to users who sign up for our app, around 200 per day."
								value={useCase}
								onChange={(event) => {
									setUseCase(event.target.value);
								}}
							/>
							<p className="text-xs text-muted-foreground">
								{length < USE_CASE_MIN
									? `At least ${USE_CASE_MIN} characters (${length}/${USE_CASE_MIN}).`
									: `${length}/${USE_CASE_MAX} characters.`}
							</p>
						</div>
						<Button
							type="submit"
							disabled={!valid || requestMutation.isPending}
						>
							{requestMutation.isPending && (
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							)}
							Request access
						</Button>
					</form>
				) : (
					<p className="text-sm text-muted-foreground">
						Only organization owners and admins can request email sending. Ask
						one of them to submit a request.
					</p>
				)}
			</CardContent>
		</Card>
	);
}

function ApprovedSection({
	orgId,
	access,
	domains,
	canManage,
}: {
	orgId: string;
	access: EmailAccess;
	domains: EmailDomain[];
	canManage: boolean;
}) {
	const platformDomains = domains.filter((d) => d.kind === "platform");
	const customDomains = domains.filter((d) => d.kind === "custom");

	return (
		<>
			<Card>
				<CardHeader>
					<div className="flex flex-wrap items-center gap-2">
						<CardTitle>Email sending enabled</CardTitle>
						<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
							Approved
						</Tag>
					</div>
					<CardDescription>
						Each project can send up to{" "}
						<span className="font-medium text-foreground">
							{numberFormatter.format(access.projectDailyLimit)}
						</span>{" "}
						emails per day. Contact support if you need a higher limit.
					</CardDescription>
				</CardHeader>
			</Card>

			<DeliverabilitySection orgId={orgId} />

			<div className="flex flex-col md:flex-row md:items-center justify-between gap-2 pt-2">
				<div>
					<h2 className="text-xl font-semibold tracking-tight">
						Sending domains
					</h2>
					<p className="text-sm text-muted-foreground mt-1">
						Domains your projects can send email from
					</p>
				</div>
				{canManage && <AddDomainDialog orgId={orgId} />}
			</div>
			{!canManage && (
				<p className="text-muted-foreground text-sm">
					Only organization owners and admins can add, check, or remove sending
					domains.
				</p>
			)}

			{platformDomains.map((domain) => (
				<Card key={domain.id}>
					<CardHeader>
						<div className="flex flex-wrap items-center gap-2">
							<CardTitle className="font-mono text-base">
								{domain.domain}
							</CardTitle>
							<DomainStatusTag status={domain.status} />
							<Tag variant="blue" icon={<ShieldCheck className="h-3 w-3" />}>
								Managed by Ploy
							</Tag>
							<ReceivingTag />
						</div>
						<CardDescription>
							Your organization's built-in email domain. Ploy manages its DNS
							records, so sending and receiving work without any setup.
						</CardDescription>
					</CardHeader>
				</Card>
			))}

			{customDomains.length === 0 ? (
				<Card>
					<CardContent className="flex flex-col items-center justify-center py-12">
						<Mail className="h-12 w-12 text-muted-foreground mb-4" />
						<h3 className="text-lg font-semibold">No custom domains yet</h3>
						<p className="text-sm text-muted-foreground mt-1 text-center">
							{canManage
								? "Add your own domain to send email from addresses like hello@mail.example.com."
								: "No custom sending domains have been added."}
						</p>
					</CardContent>
				</Card>
			) : (
				customDomains.map((domain) => (
					<CustomDomainCard
						key={domain.id}
						orgId={orgId}
						domain={domain}
						canManage={canManage}
					/>
				))
			)}
		</>
	);
}

type Deliverability =
	paths["/orgs/{orgId}/email/deliverability"]["get"]["responses"][200]["content"]["application/json"];

function formatRate(rate: number | null, digits: number) {
	return rate === null ? "–" : `${(rate * 100).toFixed(digits)}%`;
}

const BLOCK_REASONS: Record<
	Deliverability["blocked"]["addresses"][number]["reason"],
	string
> = {
	bounce: "Bounced",
	complaint: "Marked as spam",
	manual: "Blocked",
};

function RateStat({
	label,
	rate,
	count,
	limit,
	digits,
	measured,
}: {
	label: string;
	rate: number | null;
	count: number;
	limit: number;
	digits: number;
	measured: boolean;
}) {
	// Red only when this rate would pause sending; amber when it is close, or
	// above the limit with too few emails to count yet.
	const over = measured && rate !== null && rate > limit;
	const near = rate !== null && !over && rate > limit / 2;
	return (
		<div className="rounded-md border p-4">
			<p className="text-sm text-muted-foreground">{label}</p>
			<p
				className={`mt-1 text-2xl font-semibold tabular-nums ${over ? "text-destructive" : near ? "text-amber-600 dark:text-amber-400" : ""}`}
			>
				{formatRate(rate, digits)}
			</p>
			<p className="mt-1 text-xs text-muted-foreground">
				{numberFormatter.format(count)} {count === 1 ? "email" : "emails"} ·
				pauses above {formatRate(limit, digits)}
			</p>
		</div>
	);
}

function DeliverabilitySection({ orgId }: { orgId: string }) {
	const api = useApi();
	const { data, isLoading, isError, refetch } = api.useQuery(
		"get",
		"/orgs/{orgId}/email/deliverability",
		{ params: { path: { orgId } } },
	);

	return (
		<Card>
			<CardHeader>
				<CardTitle>Deliverability</CardTitle>
				<CardDescription>
					Sending pauses automatically when too many of your emails bounce or
					are marked as spam, and owners and admins get a warning email before
					that happens. Addresses that bounced permanently or reported spam are
					blocked, and every later email to them is refused before it is sent.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				{isLoading ? (
					<div
						role="status"
						className="flex items-center gap-2 text-sm text-muted-foreground"
					>
						<Loader2 className="h-5 w-5 animate-spin" />
						Loading deliverability…
					</div>
				) : isError || !data ? (
					<Alert variant="destructive">
						<AlertCircle />
						<AlertTitle>Unable to load deliverability</AlertTitle>
						<AlertDescription>
							<Button
								size="sm"
								variant="outline"
								onClick={() => void refetch()}
							>
								Try again
							</Button>
						</AlertDescription>
					</Alert>
				) : (
					<DeliverabilityDetails data={data} />
				)}
			</CardContent>
		</Card>
	);
}

function DeliverabilityDetails({ data }: { data: Deliverability }) {
	const { reputation, blocked } = data;
	const measured = reputation.sent >= reputation.minSendsForBounceRate;
	return (
		<>
			<div className="grid gap-4 sm:grid-cols-3">
				<div className="rounded-md border p-4">
					<p className="text-sm text-muted-foreground">Sent</p>
					<p className="mt-1 text-2xl font-semibold tabular-nums">
						{numberFormatter.format(reputation.sent)}
					</p>
					<p className="mt-1 text-xs text-muted-foreground">
						Since {formatDateTime(reputation.since)}
					</p>
				</div>
				<RateStat
					label="Bounce rate"
					rate={reputation.bounceRate}
					count={reputation.bounced}
					limit={reputation.maxBounceRate}
					digits={1}
					measured={measured}
				/>
				<RateStat
					label="Spam rate"
					rate={reputation.complaintRate}
					count={reputation.complained}
					limit={reputation.maxComplaintRate}
					digits={2}
					measured={reputation.complained > 1}
				/>
			</div>
			<p className="text-xs text-muted-foreground">
				Rates cover the last {reputation.windowDays} days, or the time since
				sending was last approved. The bounce rate counts once at least{" "}
				{numberFormatter.format(reputation.minSendsForBounceRate)} emails were
				sent; a week with fewer is measured over the last 30 days. Mistyped or
				invented addresses in sign-up forms are the most common cause of
				bounces.
			</p>
			<div className="space-y-2">
				<h3 className="text-sm font-medium">
					Blocked addresses ({numberFormatter.format(blocked.total)})
				</h3>
				{blocked.addresses.length === 0 ? (
					<p className="text-sm text-muted-foreground">
						No address is blocked. Addresses appear here after an email to them
						bounces permanently or is marked as spam.
					</p>
				) : (
					<div className="overflow-x-auto rounded-md border">
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Address</TableHead>
									<TableHead>Reason</TableHead>
									<TableHead>Since</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{blocked.addresses.map((address) => (
									<TableRow key={`${address.email}:${address.reason}`}>
										<TableCell className="font-mono text-sm break-all">
											{address.email}
											{address.detail && (
												<p className="font-sans text-xs text-muted-foreground">
													{address.detail}
												</p>
											)}
										</TableCell>
										<TableCell className="text-sm whitespace-nowrap">
											{BLOCK_REASONS[address.reason]}
										</TableCell>
										<TableCell className="text-sm text-muted-foreground whitespace-nowrap">
											{formatDateTime(address.createdAt)}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				)}
				{blocked.total > blocked.addresses.length && (
					<p className="text-xs text-muted-foreground">
						Showing the {numberFormatter.format(blocked.addresses.length)} most
						recent.
					</p>
				)}
			</div>
		</>
	);
}

function ReceivingTag() {
	return (
		<Tag variant="success" icon={<Inbox className="h-3 w-3" />}>
			Receiving
		</Tag>
	);
}

function InboundStatusTag({ status }: { status: EmailInbound["status"] }) {
	switch (status) {
		case "delivered":
			return (
				<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
					Delivered
				</Tag>
			);
		case "relayed":
			return (
				<Tag variant="success" icon={<Reply className="h-3 w-3" />}>
					Relayed
				</Tag>
			);
		case "rejected":
			return <Tag icon={<XCircle className="h-3 w-3" />}>Rejected</Tag>;
		case "failed":
			return (
				<Tag variant="error" icon={<AlertCircle className="h-3 w-3" />}>
					Failed
				</Tag>
			);
		case "dropped":
			return <Tag icon={<XCircle className="h-3 w-3" />}>Dropped</Tag>;
		default:
			return <Tag icon={<Clock className="h-3 w-3" />}>Delivering</Tag>;
	}
}

function OutboundStatusTag({ status }: { status: EmailOutbound["status"] }) {
	switch (status) {
		case "delivered":
			return (
				<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
					Delivered
				</Tag>
			);
		case "bounced":
			return (
				<Tag variant="error" icon={<XCircle className="h-3 w-3" />}>
					Bounced
				</Tag>
			);
		case "complained":
			return (
				<Tag variant="warning" icon={<AlertCircle className="h-3 w-3" />}>
					Marked as spam
				</Tag>
			);
		case "rejected":
			return (
				<Tag variant="error" icon={<XCircle className="h-3 w-3" />}>
					Rejected
				</Tag>
			);
		case "failed":
			return (
				<Tag variant="error" icon={<AlertCircle className="h-3 w-3" />}>
					Failed
				</Tag>
			);
		default:
			return <Tag icon={<Send className="h-3 w-3" />}>Sent</Tag>;
	}
}

/** A received email's status, its error or next attempt, and the retry action. */
function InboundStatus({
	orgId,
	message,
	canManage,
}: {
	orgId: string;
	message: EmailInbound;
	canManage: boolean;
}) {
	return (
		<div className="flex max-w-64 flex-col items-start gap-1">
			<InboundStatusTag status={message.status} />
			{(message.rejectReason ?? message.error) && (
				<span className="text-xs text-muted-foreground">
					{message.rejectReason ?? message.error}
				</span>
			)}
			{message.status === "received" &&
				message.error &&
				message.nextAttemptAt && (
					<span className="text-xs text-muted-foreground">
						Next attempt {formatDateTime(message.nextAttemptAt)}
					</span>
				)}
			{message.status === "failed" && (
				<InboundRetryButton
					orgId={orgId}
					message={message}
					canManage={canManage}
				/>
			)}
		</div>
	);
}

/** Delivers a failed received email to the project's email() handler again. */
function InboundRetryButton({
	orgId,
	message,
	canManage,
}: {
	orgId: string;
	message: EmailInbound;
	canManage: boolean;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const mutation = api.useMutation(
		"post",
		"/orgs/{orgId}/email/inbound/{id}/retry",
		{
			onSuccess: async () => {
				await queryClient.invalidateQueries({
					queryKey: ["get", "/orgs/{orgId}/email/inbound"],
				});
				toast.success("Delivery will be retried shortly");
			},
		},
	);
	const unavailable = !canManage
		? "Only owners and admins can retry delivery."
		: message.retryable
			? null
			: message.manualRetriesRemaining === 0
				? `Delivery has already been retried ${String(EMAIL_INBOUND_MANUAL_RETRIES)} times.`
				: "The stored copy has expired, so it can't be delivered again.";
	return (
		<div className="flex flex-col items-start gap-1">
			<Button
				variant="outline"
				size="sm"
				disabled={unavailable !== null || mutation.isPending}
				onClick={() => {
					mutation.mutate({
						params: { path: { orgId, id: message.id } },
					});
				}}
			>
				{mutation.isPending ? (
					<Loader2 className="mr-2 h-4 w-4 animate-spin" />
				) : (
					<RefreshCw className="mr-2 h-4 w-4" />
				)}
				{mutation.isPending ? "Retrying…" : "Retry delivery"}
			</Button>
			<span className="text-xs text-muted-foreground">
				{unavailable ??
					`${String(message.manualRetriesRemaining)} ${message.manualRetriesRemaining === 1 ? "retry" : "retries"} left`}
			</span>
		</div>
	);
}

/** Where received email goes, and what arrived recently. */
function ReceivingSection({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId?: string;
}) {
	const api = useApi();
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);
	const params = { path: { orgId }, query: { projectId } };
	const routes = api.useQuery("get", "/orgs/{orgId}/email/routes", { params });
	const inbound = api.useQuery("get", "/orgs/{orgId}/email/inbound", {
		params,
	});
	const routeList = routes.data?.routes ?? [];
	const messages = inbound.data?.messages ?? [];
	return (
		<>
			<div className="pt-2">
				<h2 className="text-xl font-semibold tracking-tight">Receiving</h2>
				<p className="text-sm text-muted-foreground mt-1">
					Projects receive email in an email() handler, at the addresses listed
					under email.receive in their ploy.yaml. With email.inbox: true a
					project also gets a private inbox address, which works without email
					access.
				</p>
			</div>
			<Card>
				<CardHeader>
					<CardTitle>Routes</CardTitle>
					<CardDescription>
						{projectId
							? "Addresses and domains delivering email to this project’s production deployment."
							: "Addresses and domains that deliver email to a project, from each project’s production deployment."}
					</CardDescription>
				</CardHeader>
				<CardContent>
					{routes.isLoading ? (
						<div
							role="status"
							className="flex items-center gap-2 text-sm text-muted-foreground"
						>
							<Loader2 className="h-5 w-5 animate-spin" />
							Loading routes…
						</div>
					) : routes.isError ? (
						<Alert variant="destructive">
							<AlertCircle />
							<AlertTitle>Unable to load routes</AlertTitle>
							<AlertDescription>
								<Button
									size="sm"
									variant="outline"
									onClick={() => void routes.refetch()}
								>
									Try again
								</Button>
							</AlertDescription>
						</Alert>
					) : routeList.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							{projectId
								? "This project has no email routes. Configure email.receive or email.inbox in ploy.yaml and deploy to production."
								: "No project receives email yet. Configure email.receive or email.inbox in a project’s ploy.yaml and deploy to production."}
						</p>
					) : (
						<div className="overflow-x-auto rounded-md border">
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>Address</TableHead>
										<TableHead>Project</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{routeList.map((route) => (
										<TableRow key={route.id}>
											<TableCell className="font-mono text-sm">
												<div className="flex flex-wrap items-center gap-2">
													<span className="break-all">{route.pattern}</span>
													{route.inbox && (
														<Tag icon={<Inbox className="h-3 w-3" />}>
															Inbox
														</Tag>
													)}
												</div>
											</TableCell>
											<TableCell className="text-sm">
												<Link
													href={`/dashboard/${orgId}/${route.projectId}/email`}
													className="font-medium hover:underline underline-offset-4"
												>
													{route.projectName}
												</Link>
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						</div>
					)}
				</CardContent>
			</Card>
			<Card>
				<CardHeader>
					<CardTitle>Inbound</CardTitle>
					<CardDescription>
						{projectId
							? "The latest 100 emails received by this project."
							: "The latest 100 received emails across all projects."}
					</CardDescription>
				</CardHeader>
				<CardContent>
					{inbound.isLoading ? (
						<div
							role="status"
							className="flex items-center gap-2 text-sm text-muted-foreground"
						>
							<Loader2 className="h-5 w-5 animate-spin" />
							Loading messages…
						</div>
					) : inbound.isError ? (
						<Alert variant="destructive">
							<AlertCircle />
							<AlertTitle>Unable to load received email</AlertTitle>
							<AlertDescription>
								<Button
									size="sm"
									variant="outline"
									onClick={() => void inbound.refetch()}
								>
									Try again
								</Button>
							</AlertDescription>
						</Alert>
					) : messages.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							{projectId
								? "This project has not received any email yet."
								: "No email received yet."}
						</p>
					) : (
						<div className="overflow-x-auto rounded-md border">
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead className="hidden sm:table-cell">
											Received
										</TableHead>
										<TableHead>Message</TableHead>
										<TableHead className="hidden sm:table-cell">
											Project
										</TableHead>
										<TableHead className="hidden sm:table-cell">
											Status
										</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{messages.map((message) => {
										const project = message.projectId ? (
											<Link
												href={`/dashboard/${orgId}/${message.projectId}/email`}
												className="font-medium hover:underline underline-offset-4"
											>
												{message.projectName ?? "Project"}
											</Link>
										) : (
											"—"
										);
										const status = (
											<InboundStatus
												orgId={orgId}
												message={message}
												canManage={canManage}
											/>
										);
										return (
											<TableRow key={message.id}>
												<TableCell className="hidden align-top whitespace-nowrap text-xs text-muted-foreground sm:table-cell">
													{formatDateTime(message.createdAt)}
												</TableCell>
												<TableCell className="align-top whitespace-normal">
													<div className="text-sm">
														{message.subject || "—"}
													</div>
													<div className="text-xs text-muted-foreground break-all">
														{message.from} →{" "}
														<span className="font-mono">
															{message.recipient}
														</span>
													</div>
													<div className="mt-3 space-y-3 sm:hidden">
														<div className="text-xs text-muted-foreground">
															{formatDateTime(message.createdAt)} · {project}
														</div>
														{status}
													</div>
												</TableCell>
												<TableCell className="hidden align-top text-sm sm:table-cell">
													{project}
												</TableCell>
												<TableCell className="hidden align-top whitespace-normal sm:table-cell">
													{status}
												</TableCell>
											</TableRow>
										);
									})}
								</TableBody>
							</Table>
						</div>
					)}
				</CardContent>
			</Card>
		</>
	);
}

function SendingSection({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId?: string;
}) {
	const api = useApi();
	const outbound = api.useQuery("get", "/orgs/{orgId}/email/outbound", {
		params: { path: { orgId }, query: { projectId } },
	});
	const messages = outbound.data?.messages ?? [];
	return (
		<>
			<div className="pt-2">
				<h2 className="text-xl font-semibold tracking-tight">Sending</h2>
				<p className="text-sm text-muted-foreground mt-1">
					Email sent by workers and Ploy Auth, one row per recipient. The status
					updates as the receiving server delivers, bounces, or reports it as
					spam.
				</p>
			</div>
			<Card>
				<CardHeader>
					<CardTitle>Outbound</CardTitle>
					<CardDescription>
						{projectId
							? "The latest 100 emails sent by this project."
							: "The latest 100 emails sent across all projects."}
					</CardDescription>
				</CardHeader>
				<CardContent>
					{outbound.isLoading ? (
						<div
							role="status"
							className="flex items-center gap-2 text-sm text-muted-foreground"
						>
							<Loader2 className="h-5 w-5 animate-spin" />
							Loading messages…
						</div>
					) : outbound.isError ? (
						<Alert variant="destructive">
							<AlertCircle />
							<AlertTitle>Unable to load sent email</AlertTitle>
							<AlertDescription>
								<Button
									size="sm"
									variant="outline"
									onClick={() => void outbound.refetch()}
								>
									Try again
								</Button>
							</AlertDescription>
						</Alert>
					) : messages.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							{projectId
								? "This project has not sent any email yet."
								: "No email sent yet."}
						</p>
					) : (
						<div className="overflow-x-auto rounded-md border">
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead className="hidden sm:table-cell">Sent</TableHead>
										<TableHead>Message</TableHead>
										<TableHead className="hidden sm:table-cell">
											Project
										</TableHead>
										<TableHead className="hidden sm:table-cell">
											Status
										</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{messages.map((message) => {
										const project = message.projectId ? (
											<Link
												href={`/dashboard/${orgId}/${message.projectId}/email`}
												className="font-medium hover:underline underline-offset-4"
											>
												{message.projectName ?? "Project"}
											</Link>
										) : (
											"—"
										);
										const status = (
											<div className="flex max-w-64 flex-col items-start gap-1">
												<OutboundStatusTag status={message.status} />
												{message.error && (
													<span className="text-xs text-muted-foreground">
														{message.error}
													</span>
												)}
											</div>
										);
										return (
											<TableRow key={message.id}>
												<TableCell className="hidden align-top whitespace-nowrap text-xs text-muted-foreground sm:table-cell">
													{formatDateTime(message.createdAt)}
												</TableCell>
												<TableCell className="align-top whitespace-normal">
													<div className="flex flex-wrap items-center gap-2 text-sm">
														<span>{message.subject || "—"}</span>
														{message.purpose === "auth" && (
															<Tag icon={<ShieldCheck className="h-3 w-3" />}>
																Auth
															</Tag>
														)}
													</div>
													<div className="text-xs text-muted-foreground break-all">
														{message.from} →{" "}
														<span className="font-mono">{message.to}</span>
													</div>
													<div className="mt-3 space-y-3 sm:hidden">
														<div className="text-xs text-muted-foreground">
															{formatDateTime(message.createdAt)} · {project}
														</div>
														{status}
													</div>
												</TableCell>
												<TableCell className="hidden align-top text-sm sm:table-cell">
													{project}
												</TableCell>
												<TableCell className="hidden align-top whitespace-normal sm:table-cell">
													{status}
												</TableCell>
											</TableRow>
										);
									})}
								</TableBody>
							</Table>
						</div>
					)}
				</CardContent>
			</Card>
		</>
	);
}

/** Turns receiving on or off for a custom domain (owners and admins). */
function ReceivingToggle({
	orgId,
	domain,
	canManage,
}: {
	orgId: string;
	domain: EmailDomain;
	canManage: boolean;
}) {
	const api = useApi();
	const { update } = useInvalidateEmail(orgId);
	const mutation = api.useMutation(
		"patch",
		"/orgs/{orgId}/email/domains/{domainId}",
		{
			onSuccess: (result) => {
				update((current) => ({
					...current,
					domains: current.domains.map((d) =>
						d.id === result.domain.id ? result.domain : d,
					),
				}));
				toast.success(
					result.domain.receivingEnabled
						? `${result.domain.domain} now receives email`
						: `${result.domain.domain} no longer receives email`,
				);
			},
		},
	);

	return (
		<div className="flex items-start justify-between gap-4 rounded-md border p-3">
			<div className="space-y-0.5">
				<Label>Receive email</Label>
				<p className="text-sm text-muted-foreground">
					Routes all mail for {domain.domain} to your projects with an MX
					record. Use a subdomain such as in.example.com, so the mailboxes on
					your main domain keep working.
					{!canManage && " Only owners and admins can change this."}
				</p>
			</div>
			<Switch
				aria-label="Receive email"
				checked={domain.receivingEnabled}
				disabled={!canManage || mutation.isPending}
				onCheckedChange={(checked) => {
					mutation.mutate({
						params: { path: { orgId, domainId: domain.id } },
						body: { receivingEnabled: checked },
					});
				}}
			/>
		</div>
	);
}

type EmailDomainDmarc = NonNullable<EmailDomain["dmarc"]>;
type DmarcSetting = EmailDomainDmarc["setting"];

const DMARC_SETTINGS: DmarcSetting[] = ["auto", "none", "quarantine", "reject"];

function dmarcSummary(domain: EmailDomain, dmarc: EmailDomainDmarc): string {
	if (dmarc.owner === "customer") {
		return "Your own _dmarc record is in effect, so Ploy leaves it alone.";
	}
	if (dmarc.owner === "external") {
		return `Ploy suggests p=${dmarc.policy}. This domain is not on Ploy DNS, so Ploy can't check it for other email senders. Publish the record at your DNS provider.`;
	}
	if (dmarc.setting !== "auto") {
		return `Ploy publishes p=${dmarc.policy} as set. Choose Automatic to let Ploy pick the policy from the senders in this zone.`;
	}
	if (dmarc.policy === "reject") {
		return `Ploy found no email senders other than Ploy in this zone, so it published p=reject: receivers refuse mail that claims to be from ${domain.domain} but was not sent through Ploy. Only DNS records in this zone are checked, so add the DNS records of any other service that sends as this domain.`;
	}
	return "Ploy published p=none (monitor only), because this zone has other email senders whose mail would otherwise be rejected. To tighten it, choose a policy here or edit the _dmarc record in Ploy DNS, which then becomes yours.";
}

function DmarcSettings({
	orgId,
	domain,
	dmarc,
	canManage,
}: {
	orgId: string;
	domain: EmailDomain;
	dmarc: EmailDomainDmarc;
	canManage: boolean;
}) {
	const api = useApi();
	const { update } = useInvalidateEmail(orgId);
	const [confirmRestore, setConfirmRestore] = useState(false);
	const replaceDomain = (next: EmailDomain) => {
		update((current) => ({
			...current,
			domains: current.domains.map((d) => (d.id === next.id ? next : d)),
		}));
	};

	const policyMutation = api.useMutation(
		"patch",
		"/orgs/{orgId}/email/domains/{domainId}",
		{
			onSuccess: (result) => {
				replaceDomain(result.domain);
				toast.success(
					`DMARC for ${result.domain.domain} is now p=${result.domain.dmarc?.policy ?? "none"}`,
				);
			},
		},
	);
	const restoreMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/email/domains/{domainId}/dmarc/restore",
		{
			onSuccess: (result) => {
				replaceDomain(result.domain);
				setConfirmRestore(false);
				toast.success(`Ploy manages DMARC for ${result.domain.domain} again`);
			},
		},
	);

	const params = { path: { orgId, domainId: domain.id } };
	const senders = dmarc.otherSenders ?? [];
	const reports = useDmarcReports(
		orgId,
		domain.id,
		senders.length > 0 && domain.status === "verified",
	).query.data?.reports;
	const ownPolicy = dmarc.recordPolicy ?? "none";
	const selectId = `dmarc-policy-${domain.id}`;

	return (
		<div className="space-y-3 rounded-md border p-3">
			<div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
				<div className="min-w-0 space-y-1">
					<div className="flex flex-wrap items-center gap-2">
						<Label htmlFor={selectId}>DMARC policy</Label>
						{dmarc.owner === "customer" ? (
							<Tag variant="blue">Managed by your own record</Tag>
						) : (
							<Tag
								variant={dmarc.policy === "none" ? "warning" : "success"}
								icon={<ShieldCheck className="h-3 w-3" />}
							>
								p={dmarc.policy}
							</Tag>
						)}
					</div>
					<p className="text-sm text-muted-foreground">
						{dmarcSummary(domain, dmarc)}
						{!canManage && " Only owners and admins can change this."}
					</p>
					{dmarc.record && (
						<p className="font-mono text-xs break-all text-muted-foreground">
							_dmarc.{domain.domain} {dmarc.record}
						</p>
					)}
				</div>
				{dmarc.owner === "customer" ? (
					<Button
						variant="outline"
						size="sm"
						className="shrink-0"
						disabled={!canManage || restoreMutation.isPending}
						onClick={() => {
							setConfirmRestore(true);
						}}
					>
						Let Ploy manage DMARC
					</Button>
				) : (
					<Select
						value={dmarc.setting}
						disabled={!canManage || policyMutation.isPending}
						onValueChange={(value) => {
							const setting = DMARC_SETTINGS.find(
								(candidate) => candidate === value,
							);
							if (setting && setting !== dmarc.setting) {
								policyMutation.mutate({
									params,
									body: { dmarcPolicy: setting },
								});
							}
						}}
					>
						<SelectTrigger id={selectId} className="w-full shrink-0 sm:w-56">
							<SelectValue>{DMARC_SETTING_LABELS[dmarc.setting]}</SelectValue>
						</SelectTrigger>
						<SelectContent>
							{DMARC_SETTINGS.map((setting) => (
								<SelectItem key={setting} value={setting}>
									{DMARC_SETTING_LABELS[setting]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				)}
			</div>

			{senders.length > 0 && (
				<Alert>
					<AlertTriangle />
					<AlertTitle>Other email senders found in this zone</AlertTitle>
					<AlertDescription className="space-y-2">
						<ul className="list-disc space-y-0.5 pl-4">
							{senders.map((sender) => (
								<li key={`${sender.name} ${sender.kind} ${sender.detail}`}>
									<span className="font-medium text-foreground">
										{sender.service ?? "Unknown service"}
									</span>
									:{" "}
									<span className="font-mono text-xs break-all">
										{describeDmarcSender(sender)}
									</span>{" "}
									<ReportedSourceTag
										source={reportedSourceStatus(reports, sender.service)}
									/>
								</li>
							))}
						</ul>
						<p>
							{dmarc.owner === "customer"
								? dmarcOtherSendersAdvice(ownPolicy, ownPolicy)
								: dmarcOtherSendersAdvice(dmarc.setting, dmarc.policy)}
						</p>
						{reports && reports.summary.reports > 0 && (
							<p>
								DMARC reports below show which of these services send mail as
								your domain and whether it passes.
							</p>
						)}
					</AlertDescription>
				</Alert>
			)}

			<Dialog open={confirmRestore} onOpenChange={setConfirmRestore}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Let Ploy manage DMARC</DialogTitle>
						<DialogDescription>
							This deletes your own _dmarc.{domain.domain} record (
							{dmarc.record}) from Ploy DNS and publishes Ploy&apos;s record
							instead, with the policy chosen by the setting (
							{DMARC_SETTING_LABELS[dmarc.setting]}).
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							variant="outline"
							disabled={restoreMutation.isPending}
							onClick={() => {
								setConfirmRestore(false);
							}}
						>
							Cancel
						</Button>
						<Button
							disabled={restoreMutation.isPending}
							onClick={() => {
								restoreMutation.mutate({ params });
							}}
						>
							{restoreMutation.isPending && (
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							)}
							Replace my record
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}

function DomainStatusTag({ status }: { status: EmailDomain["status"] }) {
	if (status === "verified") {
		return (
			<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
				Verified
			</Tag>
		);
	}
	if (status === "failed") {
		return (
			<Tag variant="error" icon={<AlertCircle className="h-3 w-3" />}>
				Failed
			</Tag>
		);
	}
	return <Tag icon={<Clock className="h-3 w-3" />}>Pending</Tag>;
}

function AddDomainDialog({ orgId }: { orgId: string }) {
	const api = useApi();
	const { invalidate } = useInvalidateEmail(orgId);
	const [open, setOpen] = useState(false);
	const [domain, setDomain] = useState("");

	const addMutation = api.useMutation("post", "/orgs/{orgId}/email/domains", {
		onSuccess: (result) => {
			void invalidate();
			setOpen(false);
			setDomain("");
			toast.success(
				result.domain.managedDns
					? `${result.domain.domain} added. Ploy is adding its DNS records.`
					: `${result.domain.domain} added. Add the DNS records shown to verify it.`,
			);
		},
	});

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger render={<Button />}>
				<Plus className="mr-2 h-4 w-4" />
				Add domain
			</DialogTrigger>
			<DialogContent>
				<form
					onSubmit={(event) => {
						event.preventDefault();
						const value = domain.trim().toLowerCase();
						if (!value) {
							toast.error("Please enter a domain name");
							return;
						}
						addMutation.mutate({
							params: { path: { orgId } },
							body: { domain: value },
						});
					}}
				>
					<DialogHeader>
						<DialogTitle>Add sending domain</DialogTitle>
						<DialogDescription>
							We recommend a subdomain like mail.example.com, so its email
							reputation is kept separate from your main domain. Sending email
							does not change your existing MX records, so the mail you receive
							keeps working.
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-2 py-4">
						<Label htmlFor="email-domain">Domain</Label>
						<Input
							id="email-domain"
							placeholder="mail.example.com"
							autoComplete="off"
							value={domain}
							onChange={(event) => {
								setDomain(event.target.value);
							}}
						/>
					</div>
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => {
								setOpen(false);
							}}
						>
							Cancel
						</Button>
						<Button type="submit" disabled={addMutation.isPending}>
							{addMutation.isPending && (
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							)}
							Add domain
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function CustomDomainCard({
	orgId,
	domain,
	canManage,
}: {
	orgId: string;
	domain: EmailDomain;
	canManage: boolean;
}) {
	const api = useApi();
	const { invalidate, update } = useInvalidateEmail(orgId);
	const [confirmRemove, setConfirmRemove] = useState(false);

	const verifyMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/email/domains/{domainId}/verify",
		{
			onSuccess: (result) => {
				update((current) => ({
					...current,
					domains: current.domains.map((d) =>
						d.id === result.domain.id ? result.domain : d,
					),
				}));
				if (result.domain.status === "verified") {
					toast.success(`${result.domain.domain} is verified`);
				} else {
					toast.error(
						result.domain.lastError ??
							"Some DNS records are not set up yet. DNS changes can take a while to show up.",
					);
				}
			},
		},
	);

	const removeMutation = api.useMutation(
		"delete",
		"/orgs/{orgId}/email/domains/{domainId}",
		{
			onSuccess: () => {
				setConfirmRemove(false);
				void invalidate();
				toast.success(`${domain.domain} removed`);
			},
		},
	);

	return (
		<Card>
			<CardHeader>
				<div className="flex flex-col md:flex-row md:items-start justify-between gap-3">
					<div className="space-y-1.5">
						<div className="flex flex-wrap items-center gap-2">
							<CardTitle className="font-mono text-base">
								{domain.domain}
							</CardTitle>
							<DomainStatusTag status={domain.status} />
							{domain.managedDns && (
								<Tag variant="blue" icon={<Server className="h-3 w-3" />}>
									Records managed by Ploy DNS
								</Tag>
							)}
							{domain.receivingEnabled && <ReceivingTag />}
						</div>
						<CardDescription>
							{domain.lastCheckedAt
								? `Last checked ${formatDateTime(domain.lastCheckedAt)}`
								: "Not checked yet"}
							{domain.verifiedAt &&
								` · Verified ${formatDateTime(domain.verifiedAt)}`}
						</CardDescription>
					</div>
					{canManage && (
						<div className="flex items-center gap-2">
							<Button
								variant="outline"
								size="sm"
								disabled={verifyMutation.isPending}
								onClick={() => {
									verifyMutation.mutate({
										params: { path: { orgId, domainId: domain.id } },
									});
								}}
							>
								{verifyMutation.isPending ? (
									<Loader2 className="mr-2 h-4 w-4 animate-spin" />
								) : (
									<RefreshCw className="mr-2 h-4 w-4" />
								)}
								Check now
							</Button>
							<Button
								variant="ghost"
								size="sm"
								aria-label={`Remove ${domain.domain}`}
								title="Remove domain"
								disabled={removeMutation.isPending}
								onClick={() => {
									setConfirmRemove(true);
								}}
							>
								<Trash2 className="h-4 w-4 text-destructive" />
							</Button>
						</div>
					)}
				</div>
			</CardHeader>
			<CardContent className="space-y-4">
				{domain.lastError && domain.status !== "verified" && (
					<Alert variant="destructive">
						<AlertCircle />
						<AlertTitle>Verification problem</AlertTitle>
						<AlertDescription>{domain.lastError}</AlertDescription>
					</Alert>
				)}
				{domain.status === "verified" && (
					<ReceivingToggle
						orgId={orgId}
						domain={domain}
						canManage={canManage}
					/>
				)}
				{domain.dmarc && (
					<DmarcSettings
						orgId={orgId}
						domain={domain}
						dmarc={domain.dmarc}
						canManage={canManage}
					/>
				)}
				{domain.status === "verified" && (
					<DmarcReportsSection
						orgId={orgId}
						domainId={domain.id}
						domain={domain.domain}
						dmarc={domain.dmarc}
						canManage={canManage}
					/>
				)}
				{domain.managedDns ? (
					<p className="text-sm text-muted-foreground">
						This domain uses Ploy DNS, so Ploy adds and maintains the DNS
						records it needs for sending and receiving.
					</p>
				) : (
					<>
						<p className="text-sm text-muted-foreground">
							Add these records at your DNS provider. Names are shown in full;
							if your provider appends the domain automatically, enter only the
							part before it.
						</p>
						<DnsRecordsTable records={domain.records} />
						{domain.recordsCheckedAt && (
							<p className="text-xs text-muted-foreground">
								Record status checked against public DNS{" "}
								{formatDateTime(domain.recordsCheckedAt)}
							</p>
						)}
					</>
				)}
			</CardContent>

			<Dialog open={confirmRemove} onOpenChange={setConfirmRemove}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Remove sending domain</DialogTitle>
						<DialogDescription>
							Remove "{domain.domain}"? Your projects will no longer be able to
							send email from addresses on this domain. You can add it again
							later, but it will need to be verified again.
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							variant="outline"
							disabled={removeMutation.isPending}
							onClick={() => {
								setConfirmRemove(false);
							}}
						>
							Cancel
						</Button>
						<Button
							variant="destructive"
							disabled={removeMutation.isPending}
							onClick={() => {
								removeMutation.mutate({
									params: { path: { orgId, domainId: domain.id } },
								});
							}}
						>
							{removeMutation.isPending && (
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							)}
							Remove domain
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</Card>
	);
}

function DnsRecordsTable({ records }: { records: EmailDnsRecord[] }) {
	const hasChecks = records.some((record) => record.check);
	const columns = hasChecks ? 5 : 4;

	return (
		<div className="rounded-md border">
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Type</TableHead>
						<TableHead>Name</TableHead>
						<TableHead>Value</TableHead>
						<TableHead>Priority</TableHead>
						{hasChecks && <TableHead>Status</TableHead>}
					</TableRow>
				</TableHeader>
				<TableBody>
					{records.map((record) => (
						<DnsRecordRow
							key={`${record.purpose}-${record.name}-${record.value}`}
							record={record}
							hasChecks={hasChecks}
							columns={columns}
						/>
					))}
				</TableBody>
			</Table>
		</div>
	);
}

function DnsRecordRow({
	record,
	hasChecks,
	columns,
}: {
	record: EmailDnsRecord;
	hasChecks: boolean;
	columns: number;
}) {
	const check = record.check;
	const showDetails = check && check.status !== "ok";

	return (
		<>
			<TableRow className={showDetails ? "border-b-0" : undefined}>
				<TableCell className="align-top">
					<div className="flex flex-col items-start gap-1">
						<span className="font-mono text-sm">{record.type}</span>
						{record.optional && <Tag>Optional</Tag>}
					</div>
				</TableCell>
				<TableCell className="align-top">
					<CopyableValue value={record.name} label="Copy name" />
				</TableCell>
				<TableCell className="align-top">
					<CopyableValue value={record.value} label="Copy value" />
				</TableCell>
				<TableCell className="align-top font-mono text-sm">
					{record.priority ?? "—"}
				</TableCell>
				{hasChecks && (
					<TableCell className="align-top">
						{check ? <RecordCheckTag check={check} /> : "—"}
					</TableCell>
				)}
			</TableRow>
			{showDetails && (
				<TableRow>
					<TableCell colSpan={columns} className="pt-0">
						<div className="bg-muted rounded-md p-3 text-xs space-y-1">
							{check.found.length > 0 ? (
								<div>
									<span className="text-muted-foreground">Found: </span>
									<span className="font-mono break-all">
										{check.found.join(", ")}
									</span>
								</div>
							) : (
								<div className="text-muted-foreground">
									No record found at this name yet.
								</div>
							)}
							{check.hint && <div>{check.hint}</div>}
						</div>
					</TableCell>
				</TableRow>
			)}
		</>
	);
}

function CopyableValue({ value, label }: { value: string; label: string }) {
	return (
		<div className="flex items-start gap-1">
			<span className="font-mono text-sm break-all whitespace-normal">
				{value}
			</span>
			<CopyButton value={value} label={label} className="h-6 w-6 -mt-0.5" />
		</div>
	);
}

function RecordCheckTag({ check }: { check: RecordCheck }) {
	if (check.status === "ok") {
		return (
			<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
				OK
			</Tag>
		);
	}
	if (check.status === "mismatch") {
		return (
			<Tag variant="error" icon={<AlertCircle className="h-3 w-3" />}>
				Mismatch
			</Tag>
		);
	}
	return (
		<Tag variant="warning" icon={<Clock className="h-3 w-3" />}>
			Missing
		</Tag>
	);
}
function OrganizationMessagesSection({ orgId }: { orgId: string }) {
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectParam = searchParams.get("project");
	const projectId =
		projectParam && projectParam !== "all" ? projectParam : undefined;
	const projects = api.useQuery("get", "/orgs/{id}/projects", {
		params: { path: { id: orgId } },
	});
	const projectList = projects.data?.projects ?? [];
	return (
		<>
			<div className="space-y-2 pt-2">
				<Label htmlFor="email-project-filter">Project</Label>
				<Select
					value={projectId ?? "all"}
					disabled={projects.isLoading || projects.isError}
					onValueChange={(value) => {
						const params = new URLSearchParams(searchParams.toString());
						if (value === "all") {
							params.delete("project");
						} else {
							params.set("project", value);
						}
						const query = params.toString();
						router.push(query ? `${pathname}?${query}` : pathname, {
							scroll: false,
						});
					}}
				>
					<SelectTrigger id="email-project-filter" className="w-full sm:w-64">
						<SelectValue
							placeholder={
								projects.isLoading ? "Loading projects…" : "All projects"
							}
						/>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="all">All projects</SelectItem>
						{projectId &&
							!projectList.some((project) => project.id === projectId) && (
								<SelectItem value={projectId}>Selected project</SelectItem>
							)}
						{projectList.map((project) => (
							<SelectItem key={project.id} value={project.id}>
								{project.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				{projects.isError && (
					<Alert variant="destructive">
						<AlertCircle />
						<AlertTitle>Unable to load projects</AlertTitle>
						<AlertDescription>
							<Button
								variant="outline"
								size="sm"
								onClick={() => void projects.refetch()}
							>
								Try again
							</Button>
						</AlertDescription>
					</Alert>
				)}
			</div>
			<SendingSection orgId={orgId} projectId={projectId} />
			<ReceivingSection orgId={orgId} projectId={projectId} />
		</>
	);
}
export function ProjectEmailClient({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId: string;
}) {
	const api = useApi();
	const project = api.useQuery("get", "/projects/{id}", {
		params: { path: { id: projectId } },
	});
	return (
		<div className="space-y-4 pt-6">
			<div>
				<h1 className="text-3xl font-bold tracking-tight">
					{project.data?.project.name
						? `${project.data.project.name} · Email`
						: "Project email"}
				</h1>
				<p className="text-sm text-muted-foreground mt-1">
					Email sent and received by this project.
				</p>
			</div>
			<Alert>
				<Mail />
				<AlertTitle>Organization email settings</AlertTitle>
				<AlertDescription>
					<p>
						Sending access and domains are shared across your organization.
						Manage sending domains, DNS records, and receiving access in{" "}
						<Link
							href={`/dashboard/${orgId}/email`}
							className="font-medium underline underline-offset-4"
						>
							organization email settings
						</Link>
						.
					</p>
				</AlertDescription>
			</Alert>
			{project.isLoading ? (
				<div
					role="status"
					className="flex items-center gap-2 py-8 text-sm text-muted-foreground"
				>
					<Loader2 className="h-5 w-5 animate-spin" />
					Loading project…
				</div>
			) : project.isError ? (
				<Alert variant="destructive">
					<AlertCircle />
					<AlertTitle>Unable to load project</AlertTitle>
					<AlertDescription>
						<Button
							variant="outline"
							size="sm"
							onClick={() => void project.refetch()}
						>
							Try again
						</Button>
					</AlertDescription>
				</Alert>
			) : (
				<>
					<SendingSection orgId={orgId} projectId={projectId} />
					<ReceivingSection orgId={orgId} projectId={projectId} />
				</>
			)}
		</div>
	);
}
