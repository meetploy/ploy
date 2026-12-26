"use client";

import { keepPreviousData, useQueryClient } from "@tanstack/react-query";
import {
	AlertCircle,
	AlertTriangle,
	CheckCircle2,
	ChevronDown,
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
import { useState, type ReactNode } from "react";
import { toast } from "sonner";

import { AnalyticsMetricCard } from "@/components/analytics";
import {
	OrganizationLogsOffNote,
	RequestLogsOffNote,
} from "@/components/request-logs/request-logs-off-notes";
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
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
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
	const searchParams = useSearchParams();
	const projectParam = searchParams.get("project");
	const projectId =
		projectParam && projectParam !== "all" ? projectParam : undefined;
	const projects = api.useQuery(
		"get",
		"/orgs/{id}/projects",
		{ params: { path: { id: orgId } } },
		{ enabled: !!orgId },
	);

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
			<div className="flex-1 space-y-6 pt-6">
				<div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">Email</h1>
						<p className="text-sm text-muted-foreground mt-1">
							Send and receive email in your projects
						</p>
					</div>
					<ProjectFilter orgId={orgId} projectId={projectId} />
				</div>

				<OrganizationLogsOffNote
					place="email"
					projects={projects.data?.projects ?? []}
					selectedId={projectId}
				/>

				{access?.status === "approved" ? (
					<SendingEnabledCard access={access} />
				) : (
					<AccessSection orgId={orgId} access={access} canManage={canManage} />
				)}
				<EmailOverview orgId={orgId} projectId={projectId} />
				<EmailTabs
					orgId={orgId}
					projectId={projectId}
					organization
					canManage={canManage}
					sendingDomains={
						access?.status === "approved" && (
							<SendingDomainsSection
								orgId={orgId}
								domains={data?.domains ?? []}
								canManage={canManage}
							/>
						)
					}
				/>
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
			<Alert variant="destructive">
				<PauseCircle />
				<AlertTitle>Email sending is paused</AlertTitle>
				<AlertDescription>
					{access.reviewNote && (
						<p className="whitespace-pre-wrap">{access.reviewNote}</p>
					)}
					<p>
						Your projects cannot send email right now. Check bounce and spam
						rates and blocked addresses under Settings below, fix the cause,
						then contact support to resume sending.
					</p>
				</AlertDescription>
			</Alert>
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

function SendingEnabledCard({ access }: { access: EmailAccess }) {
	return (
		<Card className="py-4">
			<CardContent className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
					Sending enabled
				</Tag>
				<p className="text-sm text-muted-foreground">
					Each project can send up to{" "}
					<span className="font-medium text-foreground">
						{numberFormatter.format(access.projectDailyLimit)}
					</span>{" "}
					emails per day. Contact support if you need a higher limit.
				</p>
			</CardContent>
		</Card>
	);
}

function SendingDomainsSection({
	orgId,
	domains,
	canManage,
}: {
	orgId: string;
	domains: EmailDomain[];
	canManage: boolean;
}) {
	const platformDomains = domains.filter((d) => d.kind === "platform");
	const customDomains = domains.filter((d) => d.kind === "custom");

	return (
		<section className="space-y-4">
			<div className="flex flex-col md:flex-row md:items-center justify-between gap-2">
				<div>
					<h2 className="text-xl font-semibold tracking-tight">
						Sending domains
					</h2>
					<p className="text-sm text-muted-foreground mt-1">
						{canManage
							? "Domains your projects can send email from"
							: "Domains your projects can send email from. Only organization owners and admins can add, check, or remove them."}
					</p>
				</div>
				{canManage && <AddDomainDialog orgId={orgId} />}
			</div>

			{platformDomains.map((domain) => (
				<Card key={domain.id} className="py-4">
					<CardContent className="space-y-1">
						<div className="flex flex-wrap items-center gap-2">
							<span className="font-mono text-sm font-medium">
								{domain.domain}
							</span>
							<DomainStatusTag status={domain.status} />
							<Tag variant="blue" icon={<ShieldCheck className="h-3 w-3" />}>
								Managed by Ploy
							</Tag>
							<ReceivingTag />
						</div>
						<p className="text-sm text-muted-foreground">
							Built-in domain. Ploy manages its DNS records, so sending and
							receiving work without any setup.
						</p>
					</CardContent>
				</Card>
			))}

			{customDomains.length === 0 ? (
				<p className="text-sm text-muted-foreground">
					{canManage
						? "Add your own domain to send email from addresses like hello@mail.example.com."
						: "No custom sending domains have been added."}
				</p>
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
		</section>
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

const BLOCKED_PAGE_SIZE = 10;

/** Bounce rates (organization page only) and blocked addresses. */
function DeliverabilitySection({
	orgId,
	projectId,
	organization,
	canManage,
}: {
	orgId: string;
	projectId?: string;
	organization: boolean;
	canManage: boolean;
}) {
	const api = useApi();
	const [blockedOffset, setBlockedOffset] = useState(0);
	const { data, isLoading, isError, isPlaceholderData, refetch } = api.useQuery(
		"get",
		"/orgs/{orgId}/email/deliverability",
		{
			params: {
				path: { orgId },
				query: { projectId, blockedOffset, blockedLimit: BLOCKED_PAGE_SIZE },
			},
		},
		{ placeholderData: keepPreviousData },
	);

	return (
		<Card>
			<CardHeader className="flex-col items-start gap-1.5">
				<CardTitle>Deliverability</CardTitle>
				<CardDescription>
					{organization &&
						"Sending pauses automatically when too many of your emails bounce or are marked as spam, and owners and admins get a warning email before that happens. "}
					Addresses that bounced permanently or reported spam are blocked, and
					every later email to them is refused before it is sent.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				{isLoading ? (
					<QueryLoading label="Loading deliverability…" />
				) : isError || !data ? (
					<QueryError
						title="Unable to load deliverability"
						onRetry={() => void refetch()}
					/>
				) : (
					<>
						{organization && <ReputationDetails reputation={data.reputation} />}
						<BlockedAddresses
							orgId={orgId}
							canManage={canManage}
							blocked={data.blocked}
							offset={blockedOffset}
							loading={isPlaceholderData}
							onOffsetChange={setBlockedOffset}
						/>
						{canManage && <LiftedBlocks orgId={orgId} projectId={projectId} />}
					</>
				)}
			</CardContent>
		</Card>
	);
}

function ReputationDetails({
	reputation,
}: {
	reputation: Deliverability["reputation"];
}) {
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
		</>
	);
}

type BlockedAddress = Deliverability["blocked"]["addresses"][number];

function BlockedAddresses({
	orgId,
	canManage,
	blocked,
	offset,
	loading,
	onOffsetChange,
}: {
	orgId: string;
	canManage: boolean;
	blocked: Deliverability["blocked"];
	offset: number;
	loading: boolean;
	onOffsetChange: (offset: number) => void;
}) {
	const [lifting, setLifting] = useState<BlockedAddress | null>(null);
	return (
		<div className="space-y-2">
			<h3 className="text-sm font-medium">
				Blocked addresses ({numberFormatter.format(blocked.total)})
			</h3>
			{blocked.total === 0 ? (
				<p className="text-sm text-muted-foreground">
					No address is blocked. Addresses appear here after an email to them
					bounces permanently or is marked as spam.
				</p>
			) : (
				<>
					<p className="text-sm text-muted-foreground">
						{canManage
							? "Lift a block once the mailbox exists or works again."
							: "Only organization owners and admins can lift a block."}
					</p>
					<ul
						className={`divide-y rounded-md border text-xs ${loading ? "opacity-60" : ""}`}
					>
						{blocked.addresses.map((address) => (
							<li
								key={`${address.email}:${address.reason}`}
								className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
							>
								<div className="min-w-0 space-y-0.5">
									<p className="break-all font-mono">{address.email}</p>
									<p className="text-muted-foreground">
										{BLOCK_REASONS[address.reason]} ·{" "}
										{formatDateTime(address.createdAt)}
									</p>
									{address.detail && (
										<p className="break-words text-muted-foreground">
											{address.detail}
										</p>
									)}
								</div>
								{canManage && (
									<BlockLiftAction
										address={address}
										disabled={loading}
										onLift={() => setLifting(address)}
									/>
								)}
							</li>
						))}
					</ul>
					<Pager
						offset={offset}
						count={blocked.addresses.length}
						total={blocked.total}
						pageSize={BLOCKED_PAGE_SIZE}
						disabled={loading}
						onOffsetChange={onOffsetChange}
					/>
				</>
			)}
			{lifting && (
				<LiftBlockDialog
					orgId={orgId}
					email={lifting.email}
					onClose={() => setLifting(null)}
					onLifted={() => {
						setLifting(null);
						// The last address of a later page is gone: show the page before.
						if (blocked.addresses.length === 1 && offset > 0) {
							onOffsetChange(Math.max(0, offset - BLOCKED_PAGE_SIZE));
						}
					}}
				/>
			)}
		</div>
	);
}

function BlockLiftAction({
	address,
	disabled,
	onLift,
}: {
	address: BlockedAddress;
	disabled: boolean;
	onLift: () => void;
}) {
	if (address.lift.status === "available") {
		return (
			<Button
				variant="outline"
				size="sm"
				className="self-start sm:self-center"
				aria-label={`Lift block of ${address.email}`}
				disabled={disabled}
				onClick={onLift}
			>
				Lift block
			</Button>
		);
	}
	return (
		<p className="shrink-0 text-muted-foreground sm:max-w-56 sm:text-right">
			{address.lift.availableAt
				? `Bounced again. Possible from ${formatDateTime(address.lift.availableAt)}`
				: "Only Ploy support can lift this block."}
		</p>
	);
}

function LiftBlockDialog({
	orgId,
	email,
	onClose,
	onLifted,
}: {
	orgId: string;
	email: string;
	onClose: () => void;
	onLifted: () => void;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const mutation = api.useMutation("post", "/orgs/{orgId}/email/blocked/lift", {
		onSuccess: () => {
			toast.success(`${email} can receive email again`);
			onLifted();
		},
		onSettled: () => {
			for (const path of [
				"/orgs/{orgId}/email/deliverability",
				"/orgs/{orgId}/email/blocked/lifts",
			]) {
				void queryClient.invalidateQueries({ queryKey: ["get", path] });
			}
		},
	});
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !mutation.isPending) {
					onClose();
				}
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Lift block</DialogTitle>
					<DialogDescription className="break-words">
						Allow email to <span className="break-all">{email}</span> again? Do
						this only if the mailbox was created or repaired. Nothing is sent
						now, and refused emails are not sent again.
					</DialogDescription>
				</DialogHeader>
				<p className="text-sm text-muted-foreground">
					If an email bounces again, the address is blocked for longer: 7 days
					after the second bounce, 30 days after the third. After that only Ploy
					support can lift the block.
				</p>
				<DialogFooter>
					<Button
						variant="outline"
						disabled={mutation.isPending}
						onClick={onClose}
					>
						Cancel
					</Button>
					<Button
						disabled={mutation.isPending}
						onClick={() => {
							mutation.mutate({
								params: { path: { orgId } },
								body: { email },
							});
						}}
					>
						{mutation.isPending && (
							<Loader2 className="mr-2 h-4 w-4 animate-spin" />
						)}
						{mutation.isPending ? "Lifting…" : "Lift block"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** Who lifted which block, for owners and admins. */
function LiftedBlocks({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId?: string;
}) {
	const api = useApi();
	const [offset, setOffset] = useState(0);
	const { data, isError, isPlaceholderData, refetch } = api.useQuery(
		"get",
		"/orgs/{orgId}/email/blocked/lifts",
		{
			params: {
				path: { orgId },
				query: { projectId, offset, limit: BLOCKED_PAGE_SIZE },
			},
		},
		{ placeholderData: keepPreviousData },
	);
	if (isError) {
		return (
			<QueryError
				title="Unable to load lifted blocks"
				onRetry={() => void refetch()}
			/>
		);
	}
	if (!data || data.total === 0) {
		return null;
	}
	return (
		<div className="space-y-2">
			<h3 className="text-sm font-medium">
				Lifted blocks ({numberFormatter.format(data.total)})
			</h3>
			<ul
				className={`divide-y rounded-md border text-xs ${isPlaceholderData ? "opacity-60" : ""}`}
			>
				{data.lifts.map((lift) => (
					<li key={lift.id} className="space-y-0.5 px-3 py-2">
						<p className="break-all font-mono">{lift.email}</p>
						<p className="break-words text-muted-foreground">
							Lifted {formatDateTime(lift.liftedAt)} by{" "}
							{lift.admin
								? "Ploy support"
								: (lift.liftedBy ?? "a deleted user")}
							{lift.viaToken && !lift.admin && " with an API token"} ·{" "}
							{BLOCK_REASONS[lift.reason]} {formatDateTime(lift.blockedAt)}
						</p>
					</li>
				))}
			</ul>
			<Pager
				offset={offset}
				count={data.lifts.length}
				total={data.total}
				pageSize={BLOCKED_PAGE_SIZE}
				disabled={isPlaceholderData}
				onOffsetChange={setOffset}
			/>
		</div>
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
function RoutesCard({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId?: string;
}) {
	const api = useApi();
	const routes = api.useQuery("get", "/orgs/{orgId}/email/routes", {
		params: { path: { orgId }, query: { projectId } },
	});
	const routeList = routes.data?.routes ?? [];
	return (
		<Card>
			<CardHeader className="flex-col items-start gap-1.5">
				<CardTitle>Receiving routes</CardTitle>
				<CardDescription>
					Projects receive email in an email() handler, at the addresses listed
					under email.receive in their ploy.yaml. With email.inbox: true a
					project also gets a private inbox address, which works without email
					access. Routes come from each project’s production deployment.
				</CardDescription>
			</CardHeader>
			<CardContent>
				{routes.isLoading ? (
					<QueryLoading label="Loading routes…" />
				) : routes.isError ? (
					<QueryError
						title="Unable to load routes"
						onRetry={() => void routes.refetch()}
					/>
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
									{!projectId && <TableHead>Project</TableHead>}
								</TableRow>
							</TableHeader>
							<TableBody>
								{routeList.map((route) => (
									<TableRow key={route.id}>
										<TableCell className="font-mono text-sm">
											<div className="flex flex-wrap items-center gap-2">
												<span className="break-all">{route.pattern}</span>
												{route.inbox && (
													<Tag icon={<Inbox className="h-3 w-3" />}>Inbox</Tag>
												)}
											</div>
										</TableCell>
										{!projectId && (
											<TableCell className="text-sm">
												<Link
													href={`/dashboard/${orgId}/${route.projectId}/email`}
													className="font-medium hover:underline underline-offset-4"
												>
													{route.projectName}
												</Link>
											</TableCell>
										)}
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				)}
			</CardContent>
		</Card>
	);
}

type EmailTab = "sending" | "receiving" | "settings";
const EMAIL_TABS: EmailTab[] = ["sending", "receiving", "settings"];

function EmailTabs({
	orgId,
	projectId,
	organization = false,
	canManage,
	sendingDomains,
}: {
	orgId: string;
	projectId?: string;
	organization?: boolean;
	canManage: boolean;
	sendingDomains?: ReactNode;
}) {
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const requestedTab = searchParams.get("tab");
	const tab: EmailTab =
		EMAIL_TABS.find((candidate) => candidate === requestedTab) ?? "sending";
	const setTab = (next: EmailTab) => {
		const query = new URLSearchParams(searchParams.toString());
		if (next === "sending") {
			query.delete("tab");
		} else {
			query.set("tab", next);
		}
		const search = query.toString();
		router.replace(search ? `${pathname}?${search}` : pathname, {
			scroll: false,
		});
	};
	return (
		<Tabs
			value={tab}
			onValueChange={(value) => setTab(value as EmailTab)}
			className="gap-4"
		>
			<TabsList>
				<TabsTrigger value="sending">Sending</TabsTrigger>
				<TabsTrigger value="receiving">Receiving</TabsTrigger>
				<TabsTrigger value="settings">Settings</TabsTrigger>
			</TabsList>
			<TabsContent value="sending">
				{tab === "sending" && (
					<OutboundCard
						key={projectId ?? "all"}
						orgId={orgId}
						projectId={projectId}
					/>
				)}
			</TabsContent>
			<TabsContent value="receiving">
				{tab === "receiving" && (
					<InboundCard
						key={projectId ?? "all"}
						orgId={orgId}
						projectId={projectId}
					/>
				)}
			</TabsContent>
			<TabsContent value="settings" className="space-y-4">
				{tab === "settings" && (
					<>
						{sendingDomains}
						{!organization && (
							<p className="text-sm text-muted-foreground">
								Sending access, sending domains, and bounce rates are shared
								across your organization and managed in{" "}
								<Link
									href={`/dashboard/${orgId}/email?tab=settings`}
									className="font-medium text-foreground underline underline-offset-4"
								>
									organization email settings
								</Link>
								.
							</p>
						)}
						<RoutesCard orgId={orgId} projectId={projectId} />
						<DeliverabilitySection
							key={projectId ?? "all"}
							orgId={orgId}
							projectId={projectId}
							organization={organization}
							canManage={canManage}
						/>
					</>
				)}
			</TabsContent>
		</Tabs>
	);
}

type StatsDays = "7" | "30";

function EmailOverview({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId?: string;
}) {
	const api = useApi();
	const [days, setDays] = useState<StatsDays>("7");
	const stats = api.useQuery("get", "/orgs/{orgId}/email/stats", {
		params: { path: { orgId }, query: { projectId, days } },
	});
	const data = stats.data;
	const share = (count: number) =>
		formatRate(data && data.sent > 0 ? count / data.sent : null, 1);
	const emails = (count: number) =>
		`${numberFormatter.format(count)} ${count === 1 ? "email" : "emails"}`;
	return (
		<section className="space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 className="text-xl font-semibold tracking-tight">Overview</h2>
				<Select
					value={days}
					onValueChange={(value) => setDays(value as StatsDays)}
				>
					<SelectTrigger className="w-40" aria-label="Period">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="7">Last 7 days</SelectItem>
						<SelectItem value="30">Last 30 days</SelectItem>
					</SelectContent>
				</Select>
			</div>
			{stats.isError ? (
				<QueryError
					title="Unable to load email statistics"
					onRetry={() => void stats.refetch()}
				/>
			) : (
				<div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
					<AnalyticsMetricCard
						title="Sent"
						value={numberFormatter.format(data?.sent ?? 0)}
						description="One per recipient"
						icon={Send}
						isLoading={stats.isLoading}
					/>
					<AnalyticsMetricCard
						title="Delivered"
						value={share(data?.delivered ?? 0)}
						description={emails(data?.delivered ?? 0)}
						icon={CheckCircle2}
						iconColor="text-green-600"
						isLoading={stats.isLoading}
					/>
					<AnalyticsMetricCard
						title="Bounced"
						value={share(data?.bounced ?? 0)}
						description={
							data && data.failed > 0
								? `${emails(data.bounced)} · ${numberFormatter.format(data.failed)} failed`
								: emails(data?.bounced ?? 0)
						}
						icon={XCircle}
						iconColor="text-red-500"
						isLoading={stats.isLoading}
					/>
					<AnalyticsMetricCard
						title="Marked as spam"
						value={share(data?.complained ?? 0)}
						description={emails(data?.complained ?? 0)}
						icon={AlertTriangle}
						iconColor="text-amber-500"
						isLoading={stats.isLoading}
					/>
					<AnalyticsMetricCard
						title="Received"
						value={numberFormatter.format(data?.received ?? 0)}
						description="In email() handlers"
						icon={Inbox}
						isLoading={stats.isLoading}
					/>
				</div>
			)}
		</section>
	);
}

function OutboundCard({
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
	return (
		<MessagesCard
			orgId={orgId}
			showProject={!projectId}
			query={outbound}
			description={
				projectId
					? "The latest 100 emails this project sent, one row per recipient. The status updates as the receiving server delivers, bounces, or reports each email as spam."
					: "The latest 100 emails your projects sent, one row per recipient. The status updates as the receiving server delivers, bounces, or reports each email as spam."
			}
			timeLabel="Sent"
			errorTitle="Unable to load sent email"
			emptyText={
				projectId
					? "This project has not sent any email yet."
					: "No email sent yet."
			}
			rows={(outbound.data?.messages ?? []).map((message) => ({
				id: message.id,
				createdAt: message.createdAt,
				subject: message.subject,
				from: message.from,
				to: message.to,
				projectId: message.projectId,
				projectName: message.projectName,
				tag:
					message.purpose === "auth" ? (
						<Tag icon={<ShieldCheck className="h-3 w-3" />}>Auth</Tag>
					) : null,
				status: (
					<div className="flex max-w-64 flex-col items-start gap-1">
						<OutboundStatusTag status={message.status} />
						{message.error && (
							<span className="text-xs text-muted-foreground">
								{message.error}
							</span>
						)}
					</div>
				),
			}))}
		/>
	);
}

function InboundCard({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId?: string;
}) {
	const api = useApi();
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);
	const inbound = api.useQuery("get", "/orgs/{orgId}/email/inbound", {
		params: { path: { orgId }, query: { projectId } },
	});
	return (
		<MessagesCard
			orgId={orgId}
			showProject={!projectId}
			query={inbound}
			description={
				projectId
					? "The latest 100 emails this project received in its email() handler."
					: "The latest 100 emails your projects received in their email() handlers."
			}
			timeLabel="Received"
			errorTitle="Unable to load received email"
			emptyText={
				projectId
					? "This project has not received any email yet."
					: "No email received yet."
			}
			rows={(inbound.data?.messages ?? []).map((message) => ({
				id: message.id,
				createdAt: message.createdAt,
				subject: message.subject,
				from: message.from,
				to: message.recipient,
				projectId: message.projectId,
				projectName: message.projectName,
				tag: null,
				status: (
					<InboundStatus
						orgId={orgId}
						message={message}
						canManage={canManage}
					/>
				),
			}))}
		/>
	);
}

const MESSAGES_PAGE_SIZE = 20;

interface MessageRow {
	id: string;
	createdAt: string;
	subject: string;
	from: string;
	to: string;
	projectId: string | null;
	projectName: string | null;
	tag: ReactNode;
	status: ReactNode;
}

function QueryError({
	title,
	onRetry,
}: {
	title: string;
	onRetry: () => void;
}) {
	return (
		<Alert variant="destructive">
			<AlertCircle />
			<AlertTitle>{title}</AlertTitle>
			<AlertDescription>
				<Button size="sm" variant="outline" onClick={onRetry}>
					Try again
				</Button>
			</AlertDescription>
		</Alert>
	);
}

function QueryLoading({ label }: { label: string }) {
	return (
		<div
			role="status"
			className="flex items-center gap-2 text-sm text-muted-foreground"
		>
			<Loader2 className="h-5 w-5 animate-spin" />
			{label}
		</div>
	);
}

function MessagesCard({
	orgId,
	showProject,
	query,
	description,
	timeLabel,
	errorTitle,
	emptyText,
	rows,
}: {
	orgId: string;
	showProject: boolean;
	query: { isLoading: boolean; isError: boolean; refetch: () => unknown };
	description: string;
	timeLabel: string;
	errorTitle: string;
	emptyText: string;
	rows: MessageRow[];
}) {
	const [page, setPage] = useState(0);
	const pageCount = Math.max(1, Math.ceil(rows.length / MESSAGES_PAGE_SIZE));
	const current = Math.min(page, pageCount - 1);
	const start = current * MESSAGES_PAGE_SIZE;
	const visible = rows.slice(start, start + MESSAGES_PAGE_SIZE);
	return (
		<Card>
			<CardHeader>
				<CardDescription>{description}</CardDescription>
			</CardHeader>
			<CardContent>
				{query.isLoading ? (
					<QueryLoading label="Loading messages…" />
				) : query.isError ? (
					<QueryError title={errorTitle} onRetry={() => void query.refetch()} />
				) : rows.length === 0 ? (
					<p className="text-sm text-muted-foreground">{emptyText}</p>
				) : (
					<div className="overflow-x-auto rounded-md border">
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead className="hidden sm:table-cell">
										{timeLabel}
									</TableHead>
									<TableHead>Message</TableHead>
									{showProject && (
										<TableHead className="hidden sm:table-cell">
											Project
										</TableHead>
									)}
									<TableHead className="hidden sm:table-cell">Status</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{visible.map((row) => {
									const project = row.projectId ? (
										<Link
											href={`/dashboard/${orgId}/${row.projectId}/email`}
											className="font-medium hover:underline underline-offset-4"
										>
											{row.projectName ?? "Project"}
										</Link>
									) : (
										"—"
									);
									return (
										<TableRow key={row.id}>
											<TableCell className="hidden align-top whitespace-nowrap text-xs text-muted-foreground sm:table-cell">
												{formatDateTime(row.createdAt)}
											</TableCell>
											<TableCell className="align-top whitespace-normal">
												<div className="flex flex-wrap items-center gap-2 text-sm">
													<span>{row.subject || "—"}</span>
													{row.tag}
												</div>
												<div className="text-xs text-muted-foreground break-all">
													{row.from} →{" "}
													<span className="font-mono">{row.to}</span>
												</div>
												<div className="mt-3 space-y-3 sm:hidden">
													<div className="text-xs text-muted-foreground">
														{formatDateTime(row.createdAt)}
														{showProject && <> · {project}</>}
													</div>
													{row.status}
												</div>
											</TableCell>
											{showProject && (
												<TableCell className="hidden align-top text-sm sm:table-cell">
													{project}
												</TableCell>
											)}
											<TableCell className="hidden align-top whitespace-normal sm:table-cell">
												{row.status}
											</TableCell>
										</TableRow>
									);
								})}
							</TableBody>
						</Table>
					</div>
				)}
				<Pager
					offset={start}
					count={visible.length}
					total={rows.length}
					pageSize={MESSAGES_PAGE_SIZE}
					onOffsetChange={(offset) => {
						setPage(offset / MESSAGES_PAGE_SIZE);
					}}
				/>
			</CardContent>
		</Card>
	);
}

function Pager({
	offset,
	count,
	total,
	pageSize,
	disabled = false,
	onOffsetChange,
}: {
	offset: number;
	count: number;
	total: number;
	pageSize: number;
	disabled?: boolean;
	onOffsetChange: (offset: number) => void;
}) {
	if (total <= pageSize) {
		return null;
	}
	return (
		<div className="mt-4 flex flex-wrap items-center justify-between gap-2">
			<p className="text-xs text-muted-foreground">
				{numberFormatter.format(offset + 1)}–
				{numberFormatter.format(offset + count)} of{" "}
				{numberFormatter.format(total)}
			</p>
			<div className="flex items-center gap-2">
				<Button
					variant="outline"
					size="sm"
					disabled={disabled || offset === 0}
					onClick={() => {
						onOffsetChange(Math.max(0, offset - pageSize));
					}}
				>
					Previous
				</Button>
				<Button
					variant="outline"
					size="sm"
					disabled={disabled || offset + pageSize >= total}
					onClick={() => {
						onOffsetChange(offset + pageSize);
					}}
				>
					Next
				</Button>
			</div>
		</div>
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
	const [expanded, setExpanded] = useState(domain.status !== "verified");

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
					<div className="flex items-center gap-2">
						<Button
							variant="ghost"
							size="sm"
							aria-expanded={expanded}
							onClick={() => {
								setExpanded(!expanded);
							}}
						>
							<ChevronDown
								className={`mr-2 h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`}
							/>
							{expanded ? "Hide settings" : "Settings"}
						</Button>
						{canManage && (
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
						)}
						{canManage && (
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
						)}
					</div>
				</div>
			</CardHeader>
			<CardContent
				className={
					expanded || (domain.lastError && domain.status !== "verified")
						? "space-y-4"
						: "hidden"
				}
			>
				{domain.lastError && domain.status !== "verified" && (
					<Alert variant="destructive">
						<AlertCircle />
						<AlertTitle>Verification problem</AlertTitle>
						<AlertDescription>{domain.lastError}</AlertDescription>
					</Alert>
				)}
				{expanded && domain.status === "verified" && (
					<ReceivingToggle
						orgId={orgId}
						domain={domain}
						canManage={canManage}
					/>
				)}
				{expanded && domain.dmarc && (
					<DmarcSettings
						orgId={orgId}
						domain={domain}
						dmarc={domain.dmarc}
						canManage={canManage}
					/>
				)}
				{expanded && domain.status === "verified" && (
					<DmarcReportsSection
						orgId={orgId}
						domainId={domain.id}
						domain={domain.domain}
						dmarc={domain.dmarc}
						canManage={canManage}
					/>
				)}
				{!expanded ? null : domain.managedDns ? (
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
function ProjectFilter({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId?: string;
}) {
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projects = api.useQuery("get", "/orgs/{id}/projects", {
		params: { path: { id: orgId } },
	});
	const projectList = projects.data?.projects ?? [];
	return (
		<div className="space-y-2">
			<Label htmlFor="email-project-filter" className="sr-only">
				Project
			</Label>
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
				<QueryError
					title="Unable to load projects"
					onRetry={() => void projects.refetch()}
				/>
			)}
		</div>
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
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);
	const project = api.useQuery("get", "/projects/{id}", {
		params: { path: { id: projectId } },
	});
	return (
		<div className="space-y-6 pt-6">
			<div>
				<h1 className="text-3xl font-bold tracking-tight">
					{project.data?.project.name
						? `${project.data.project.name} · Email`
						: "Project email"}
				</h1>
				<p className="text-sm text-muted-foreground mt-1">
					Email sent and received by this project. Sending access and domains
					are managed in{" "}
					<Link
						href={`/dashboard/${orgId}/email`}
						className="font-medium text-foreground underline underline-offset-4"
					>
						organization email settings
					</Link>
					.
				</p>
			</div>
			{project.isLoading ? (
				<QueryLoading label="Loading project…" />
			) : project.isError ? (
				<QueryError
					title="Unable to load project"
					onRetry={() => void project.refetch()}
				/>
			) : (
				<>
					<RequestLogsOffNote
						place="email"
						project={project.data?.project ?? null}
					/>
					<EmailOverview orgId={orgId} projectId={projectId} />
					<EmailTabs
						orgId={orgId}
						projectId={projectId}
						canManage={canManage}
					/>
				</>
			)}
		</div>
	);
}
