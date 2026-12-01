"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	AlertCircle,
	BarChart3,
	CheckCircle2,
	Clock,
	Loader2,
	ShieldCheck,
} from "lucide-react";
import { Fragment } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/ui/copy-button";
import { useApi } from "@/lib/fetch-client";

import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Label,
	Switch,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Tag,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type DmarcReports =
	paths["/orgs/{orgId}/email/domains/{domainId}/dmarc/reports"]["get"]["responses"][200]["content"]["application/json"]["reports"];
type DmarcSource = DmarcReports["summary"]["sources"][number];

const WINDOW_DAYS = 30;
const numberFormatter = new Intl.NumberFormat("en-US");

function percent(value: number | null): string {
	return value === null
		? "—"
		: `${(Math.round(value * 1000) / 10).toString()}%`;
}

function formatDate(value: string): string {
	return new Date(value).toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
	});
}

/** The domain's DMARC reports query, shared with the reject switch. */
export function useDmarcReports(
	orgId: string,
	domainId: string,
	enabled = true,
) {
	const api = useApi();
	const options = {
		params: {
			path: { orgId, domainId },
			query: { days: WINDOW_DAYS },
		},
	};
	return {
		query: api.useQuery(
			"get",
			"/orgs/{orgId}/email/domains/{domainId}/dmarc/reports",
			options,
			{ enabled },
		),
		queryKey: api.queryOptions(
			"get",
			"/orgs/{orgId}/email/domains/{domainId}/dmarc/reports",
			options,
		).queryKey,
	};
}

/** Ploy's DMARC setting for the domain, from the email domain response. */
type EmailDomainDmarc = NonNullable<
	paths["/orgs/{orgId}/email"]["get"]["responses"][200]["content"]["application/json"]["domains"][number]["dmarc"]
>;

/**
 * How a source in the reports did, for the other-senders list: matched by
 * the service name both detections use.
 */
export function reportedSourceStatus(
	reports: DmarcReports | undefined,
	service: string | null,
): DmarcSource | null {
	if (!reports?.enabled || !service) {
		return null;
	}
	return (
		reports.summary.sources.find((source) => source.provider === service) ??
		null
	);
}

export function DmarcReportsSection({
	orgId,
	domainId,
	domain,
	dmarc,
	canManage,
}: {
	orgId: string;
	domainId: string;
	domain: string;
	dmarc: EmailDomainDmarc | null;
	canManage: boolean;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const { query, queryKey } = useDmarcReports(orgId, domainId);
	const toggle = api.useMutation(
		"patch",
		"/orgs/{orgId}/email/domains/{domainId}/dmarc/reports",
		{
			onSuccess: (result) => {
				queryClient.setQueryData(queryKey, result);
				toast.success(
					result.reports.enabled
						? `Collecting DMARC reports for ${domain}`
						: `Stopped collecting DMARC reports for ${domain}`,
				);
			},
		},
	);
	const reports = query.data?.reports;

	return (
		<div className="space-y-3 rounded-md border p-3">
			<div className="flex items-start justify-between gap-4">
				<div className="space-y-0.5">
					<Label className="flex items-center gap-2">
						<BarChart3 className="h-4 w-4" />
						DMARC reports
					</Label>
					<p className="text-sm text-muted-foreground">
						Mailbox providers send daily reports of the mail they received from{" "}
						{domain}. Ploy shows who sends as your domain and when it is safe to
						reject everything else.
						{!canManage && " Only owners and admins can change this."}
					</p>
				</div>
				<Switch
					aria-label="Collect DMARC reports"
					checked={reports?.enabled ?? true}
					disabled={!canManage || !reports || toggle.isPending}
					onCheckedChange={(checked) => {
						toggle.mutate({
							params: { path: { orgId, domainId } },
							body: { enabled: checked },
						});
					}}
				/>
			</div>
			{query.isLoading && (
				<div className="flex items-center gap-2 text-sm text-muted-foreground">
					<Loader2 className="h-4 w-4 animate-spin" />
					Loading reports…
				</div>
			)}
			{query.isError && (
				<p className="text-sm text-destructive">
					DMARC reports could not be loaded.
				</p>
			)}
			{reports?.enabled && (
				<DmarcReportsDetails
					orgId={orgId}
					domainId={domainId}
					reports={reports}
					domain={domain}
					dmarc={dmarc}
					canManage={canManage}
				/>
			)}
		</div>
	);
}

function DmarcReportsDetails({
	orgId,
	domainId,
	reports,
	domain,
	dmarc,
	canManage,
}: {
	orgId: string;
	domainId: string;
	reports: DmarcReports;
	domain: string;
	dmarc: EmailDomainDmarc | null;
	canManage: boolean;
}) {
	const { summary, published } = reports;
	return (
		<div className="space-y-4">
			<RuaStatus reports={reports} domain={domain} dmarc={dmarc} />
			{summary.reports > 0 ? (
				<>
					<div className="grid grid-cols-2 gap-3 md:grid-cols-4">
						<Stat
							label={`Messages, last ${summary.windowDays.toString()} days`}
							value={numberFormatter.format(summary.messages)}
						/>
						<Stat label="DMARC pass rate" value={percent(summary.passRate)} />
						<Stat
							label="Reports"
							value={numberFormatter.format(summary.reports)}
							hint={summary.reporters.slice(0, 3).join(", ")}
						/>
						<Stat
							label="Days covered"
							value={summary.readiness.daysCovered.toString()}
							hint={
								summary.firstReportAt && summary.lastReportAt
									? `${formatDate(summary.firstReportAt)} – ${formatDate(summary.lastReportAt)}`
									: undefined
							}
						/>
					</div>
					<Readiness summary={summary} domain={domain} dmarc={dmarc} />
					{summary.readiness.verdict === "ready" && (
						<SwitchToReject
							orgId={orgId}
							domainId={domainId}
							domain={domain}
							dmarc={dmarc}
							canManage={canManage}
						/>
					)}
					<SourcesTable sources={summary.sources} />
				</>
			) : (
				<p className="text-sm text-muted-foreground">
					{published.ruaPresent
						? "No reports yet. Providers send them once a day, so the first ones arrive within about 24 hours of mail being sent."
						: "No reports yet. They start arriving after the rua tag is in the domain's DMARC record."}
				</p>
			)}
			{reports.lastFailure && (
				<p className="text-xs text-muted-foreground">
					A report received {formatDate(reports.lastFailure.receivedAt)} could
					not be read: {reports.lastFailure.error}
				</p>
			)}
		</div>
	);
}

function RuaStatus({
	reports,
	domain,
	dmarc,
}: {
	reports: DmarcReports;
	domain: string;
	dmarc: EmailDomainDmarc | null;
}) {
	if (!reports.published.ruaPresent && dmarc?.owner === "ploy") {
		return (
			<div className="flex flex-wrap items-center gap-2 text-sm">
				<Tag icon={<Clock className="h-3 w-3" />}>Publishing</Tag>
				<span className="text-muted-foreground">
					Ploy adds <span className="font-mono">{reports.ruaTag}</span> to the
					_dmarc.{domain} record it manages. DNS changes can take a few minutes
					to show up.
				</span>
			</div>
		);
	}
	if (reports.published.ruaPresent) {
		return (
			<div className="flex flex-wrap items-center gap-2 text-sm">
				<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
					Reporting to Ploy
				</Tag>
				<span className="text-muted-foreground">
					The DMARC record sends reports to{" "}
					<span className="font-mono">{reports.address}</span>.
				</span>
			</div>
		);
	}
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center gap-2 text-sm">
				<Tag variant="warning" icon={<Clock className="h-3 w-3" />}>
					Not in DMARC record
				</Tag>
				<span className="text-muted-foreground">
					{reports.published.record
						? `Add this tag to your DMARC record at _dmarc.${domain}, keeping your other tags:`
						: `Publish a DMARC record at _dmarc.${domain} with this tag. The suggested record below includes it.`}
				</span>
			</div>
			<div className="flex items-start gap-1 rounded-md bg-muted p-2">
				<span className="font-mono text-sm break-all">{reports.ruaTag}</span>
				<CopyButton
					value={reports.ruaTag}
					label="Copy rua tag"
					className="h-6 w-6 -mt-0.5"
				/>
			</div>
			{reports.published.record && (
				<p className="text-xs text-muted-foreground">
					Current record:{" "}
					<span className="font-mono break-all">
						{reports.published.record}
					</span>
				</p>
			)}
		</div>
	);
}

function Stat({
	label,
	value,
	hint,
}: {
	label: string;
	value: string;
	hint?: string;
}) {
	return (
		<div className="rounded-md border p-3">
			<div className="text-xs text-muted-foreground">{label}</div>
			<div className="text-xl font-semibold tabular-nums">{value}</div>
			{hint && (
				<div className="truncate text-xs text-muted-foreground">{hint}</div>
			)}
		</div>
	);
}

function Readiness({
	summary,
	domain,
	dmarc,
}: {
	summary: DmarcReports["summary"];
	domain: string;
	dmarc: EmailDomainDmarc | null;
}) {
	const { readiness } = summary;
	const published =
		dmarc?.owner === "customer" ? dmarc.recordPolicy : dmarc?.policy;
	if (readiness.verdict === "enforced" || published === "reject") {
		return (
			<Alert>
				<ShieldCheck />
				<AlertTitle>p=reject is in effect</AlertTitle>
				<AlertDescription>
					Receivers reject mail that fails DMARC for {domain}. Keep an eye on
					the sources below: a service that starts failing loses its mail.
				</AlertDescription>
			</Alert>
		);
	}
	if (readiness.verdict === "ready") {
		return (
			<Alert>
				<CheckCircle2 />
				<AlertTitle>Ready for p=reject</AlertTitle>
				<AlertDescription>
					Every sender with meaningful volume passes DMARC aligned over{" "}
					{readiness.daysCovered} days of reports. Switching the policy to
					reject stops others from sending as this domain.
				</AlertDescription>
			</Alert>
		);
	}
	return (
		<Alert
			variant={readiness.verdict === "not_ready" ? "destructive" : "default"}
		>
			{readiness.verdict === "not_ready" ? <AlertCircle /> : <Clock />}
			<AlertTitle>
				{readiness.verdict === "not_ready"
					? "Not ready for p=reject"
					: "Collecting data"}
			</AlertTitle>
			<AlertDescription>
				<ul className="list-disc space-y-1 pl-4">
					{readiness.issues.map((issue) => (
						<li key={issue}>{issue}</li>
					))}
				</ul>
			</AlertDescription>
		</Alert>
	);
}

function SwitchToReject({
	orgId,
	domainId,
	domain,
	dmarc,
	canManage,
}: {
	orgId: string;
	domainId: string;
	domain: string;
	dmarc: EmailDomainDmarc | null;
	canManage: boolean;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const mutation = api.useMutation(
		"patch",
		"/orgs/{orgId}/email/domains/{domainId}",
		{
			onSuccess: () => {
				void queryClient.invalidateQueries({
					queryKey: api.queryOptions("get", "/orgs/{orgId}/email", {
						params: { path: { orgId } },
					}).queryKey,
				});
				toast.success(`DMARC for ${domain} is now p=reject`);
			},
		},
	);
	if (!dmarc || dmarc.policy === "reject") {
		return null;
	}
	if (dmarc.owner !== "ploy" || dmarc.setting === "quarantine") {
		return (
			<p className="text-sm text-muted-foreground">
				{dmarc.owner === "ploy"
					? "Choose Reject as the DMARC policy above to enforce it."
					: `Change the policy in your _dmarc.${domain} record to p=reject, keeping the rua tag.`}
			</p>
		);
	}
	return (
		<div className="flex flex-wrap items-center gap-3">
			<Button
				size="sm"
				disabled={!canManage || mutation.isPending}
				onClick={() => {
					mutation.mutate({
						params: { path: { orgId, domainId } },
						body: { dmarcPolicy: "reject" },
					});
				}}
			>
				{mutation.isPending ? (
					<Loader2 className="mr-2 h-4 w-4 animate-spin" />
				) : (
					<ShieldCheck className="mr-2 h-4 w-4" />
				)}
				Switch to reject
			</Button>
			<span className="text-xs text-muted-foreground">
				{canManage
					? "Sets the DMARC policy to Reject. You can change it back any time."
					: "Only owners and admins can change the DMARC policy."}
			</span>
		</div>
	);
}

/** A sender found in the zone, as the DMARC reports saw it. */
export function ReportedSourceTag({ source }: { source: DmarcSource | null }) {
	if (!source) {
		return null;
	}
	if (source.status === "pass") {
		return (
			<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
				Passes in reports
			</Tag>
		);
	}
	if (source.status === "fail") {
		return (
			<Tag variant="error" icon={<AlertCircle className="h-3 w-3" />}>
				Fails in reports
			</Tag>
		);
	}
	return <Tag>Low volume in reports</Tag>;
}

function SourceStatusTag({ source }: { source: DmarcSource }) {
	if (
		source.status === "pass" &&
		source.passing < source.messages &&
		source.reasons.every((entry) => entry.reason === "forwarded")
	) {
		return <Tag>Forwarded</Tag>;
	}
	if (source.status === "pass") {
		return (
			<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
				Pass
			</Tag>
		);
	}
	if (source.status === "fail") {
		return (
			<Tag variant="error" icon={<AlertCircle className="h-3 w-3" />}>
				Fail
			</Tag>
		);
	}
	return <Tag>Low volume</Tag>;
}

function SourcesTable({ sources }: { sources: DmarcSource[] }) {
	return (
		<div className="rounded-md border">
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Source</TableHead>
						<TableHead className="text-right">Messages</TableHead>
						<TableHead className="text-right">Pass</TableHead>
						<TableHead className="text-right">DKIM aligned</TableHead>
						<TableHead className="text-right">SPF aligned</TableHead>
						<TableHead>Status</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{sources.map((source) => {
						const showHints =
							source.status !== "pass" && source.hints.length > 0;
						return (
							<Fragment key={source.key}>
								<TableRow className={showHints ? "border-b-0" : undefined}>
									<TableCell className="align-top">
										<div className="font-medium">{source.name}</div>
										<div className="text-xs text-muted-foreground font-mono">
											{source.ips.slice(0, 3).join(", ")}
											{source.ipCount > 3 &&
												` +${(source.ipCount - 3).toString()} more`}
										</div>
									</TableCell>
									<TableCell className="align-top text-right tabular-nums">
										{numberFormatter.format(source.messages)}
									</TableCell>
									<TableCell className="align-top text-right tabular-nums">
										{percent(source.passRate)}
									</TableCell>
									<TableCell className="align-top text-right tabular-nums">
										{percent(source.dkimAligned / source.messages)}
									</TableCell>
									<TableCell className="align-top text-right tabular-nums">
										{percent(source.spfAligned / source.messages)}
									</TableCell>
									<TableCell className="align-top">
										<SourceStatusTag source={source} />
									</TableCell>
								</TableRow>
								{showHints && (
									<TableRow>
										<TableCell colSpan={6} className="pt-0">
											<ul className="bg-muted rounded-md p-3 text-xs space-y-1">
												{source.hints.map((hint) => (
													<li key={hint}>{hint}</li>
												))}
											</ul>
										</TableCell>
									</TableRow>
								)}
							</Fragment>
						);
					})}
				</TableBody>
			</Table>
		</div>
	);
}
