"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	AlertCircle,
	ArrowRightLeft,
	CheckCircle2,
	Clock,
	ExternalLink,
	Globe,
	Loader2,
	Plus,
	Server,
	Trash2,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";

import { DnsImportReview } from "@/components/domains/dns-import-review";
import { useAnalytics } from "@/lib/analytics";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { canManageOrganization } from "@meetploy/shared";
import {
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
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Tag,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";
import type { Organization } from "@/lib/types";

export type DomainsResponse =
	paths["/orgs/{orgId}/domains"]["get"]["responses"][200]["content"]["application/json"];

interface OrganizationDomain {
	id: string;
	domain: string;
	verificationStatus: "pending" | "verified" | "failed";
	verificationToken: string;
	verifiedAt: string | null;
	dnsManagementMode: "ploy_managed" | "third_party";
	nsVerified: boolean;
	nsVerifiedAt: string | null;
	createdAt: string;
	assignedNameservers: string[] | null;
	dnsSyncStatus: "pending" | "synced" | "failed";
	dnsSyncError: string | null;
}

interface Props {
	orgId: string;
	initialDomainsData: DomainsResponse | null;
	moveTargetOrganizations: Organization[];
}

export function DomainsClient({
	orgId,
	initialDomainsData,
	moveTargetOrganizations,
}: Props) {
	const api = useApi();
	const queryClient = useQueryClient();
	const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
	const [newDomain, setNewDomain] = useState("");
	const [dnsMode, setDnsMode] = useState<"ploy_managed" | "third_party">(
		"third_party",
	);
	const [verifyingDomainId, setVerifyingDomainId] = useState<string | null>(
		null,
	);
	const [verifyingNsDomainId, setVerifyingNsDomainId] = useState<string | null>(
		null,
	);
	const [syncingDomainId, setSyncingDomainId] = useState<string | null>(null);
	const [movingDomain, setMovingDomain] = useState<OrganizationDomain | null>(
		null,
	);
	const [moveTargetOrgId, setMoveTargetOrgId] = useState("");
	const [addStep, setAddStep] = useState<"form" | "review" | "nameservers">(
		"form",
	);
	const [addedDomain, setAddedDomain] = useState<{
		id: string;
		domain: string;
		nameservers: string[];
	} | null>(null);

	const { capture } = useAnalytics();
	const { selectedOrganization } = useDashboardContext();
	const canManageDomains = canManageOrganization(
		selectedOrganization?.userRole,
	);

	const { data: domainsData, isLoading } = api.useQuery(
		"get",
		"/orgs/{orgId}/domains",
		{
			params: { path: { orgId } },
		},
		{ enabled: !!orgId, initialData: initialDomainsData ?? undefined },
	);

	const closeAddDialog = () => {
		setIsAddDialogOpen(false);
		setNewDomain("");
		setDnsMode("third_party");
		setAddStep("form");
		setAddedDomain(null);
	};

	const addDomainMutation = api.useMutation("post", "/orgs/{orgId}/domains", {
		onSuccess: (data) => {
			capture("custom_domain_added", { scope: "organization" });
			const queryKey = api.queryOptions("get", "/orgs/{orgId}/domains", {
				params: { path: { orgId } },
			}).queryKey;
			void queryClient.invalidateQueries({ queryKey });
			toast.success("Domain added successfully");
			if (data.domain.dnsManagementMode === "ploy_managed") {
				setAddedDomain({
					id: data.domain.id,
					domain: data.domain.domain,
					nameservers:
						data.nameservers ?? data.domain.assignedNameservers ?? [],
				});
				setAddStep("review");
				return;
			}
			closeAddDialog();
		},
	});

	const deleteDomainMutation = api.useMutation(
		"delete",
		"/orgs/{orgId}/domains/{domainId}",
		{
			onSuccess: () => {
				capture("custom_domain_removed", { scope: "organization" });
				const queryKey = api.queryOptions("get", "/orgs/{orgId}/domains", {
					params: { path: { orgId } },
				}).queryKey;
				void queryClient.invalidateQueries({ queryKey });
				toast.success("Domain deleted successfully");
			},
		},
	);

	const verifyDomainMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/domains/{domainId}/verify",
		{
			onSuccess: (data) => {
				const queryKey = api.queryOptions("get", "/orgs/{orgId}/domains", {
					params: { path: { orgId } },
				}).queryKey;
				void queryClient.invalidateQueries({ queryKey });
				if (data.verified) {
					toast.success("Domain verified successfully");
				} else {
					toast.error(data.message ?? "Domain verification failed");
				}
				setVerifyingDomainId(null);
			},
			onError: () => {
				setVerifyingDomainId(null);
			},
		},
	);

	const verifyNsMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/domains/{domainId}/verify-ns",
		{
			onSuccess: (data) => {
				const queryKey = api.queryOptions("get", "/orgs/{orgId}/domains", {
					params: { path: { orgId } },
				}).queryKey;
				void queryClient.invalidateQueries({ queryKey });
				if (data.verified) {
					toast.success("Nameserver verification successful");
				} else {
					toast.error(data.message ?? "NS verification failed");
				}
				setVerifyingNsDomainId(null);
			},
			onError: () => {
				setVerifyingNsDomainId(null);
			},
		},
	);

	const syncDomainMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/domains/{domainId}/sync",
		{
			onSuccess: () => {
				const queryKey = api.queryOptions("get", "/orgs/{orgId}/domains", {
					params: { path: { orgId } },
				}).queryKey;
				void queryClient.invalidateQueries({ queryKey });
				toast.success("DNS records synced");
				setSyncingDomainId(null);
			},
			onError: () => {
				toast.error("DNS sync failed. Ploy will keep retrying.");
				setSyncingDomainId(null);
			},
		},
	);

	const moveDomainMutation = api.useMutation(
		"patch",
		"/orgs/{orgId}/domains/{domainId}/move",
		{
			onSuccess: () => {
				const queryKey = api.queryOptions("get", "/orgs/{orgId}/domains", {
					params: { path: { orgId } },
				}).queryKey;
				void queryClient.invalidateQueries({ queryKey });
				void queryClient.invalidateQueries({
					queryKey: api.queryOptions("get", "/orgs/{orgId}/domains", {
						params: { path: { orgId: moveTargetOrgId } },
					}).queryKey,
				});
				setMovingDomain(null);
				setMoveTargetOrgId("");
				toast.success("Domain moved successfully");
			},
		},
	);

	const handleMoveDomain = () => {
		if (!movingDomain || !moveTargetOrgId) {
			return;
		}

		moveDomainMutation.mutate({
			params: { path: { orgId, domainId: movingDomain.id } },
			body: { organizationId: moveTargetOrgId },
		});
	};

	const handleAddDomain = () => {
		if (!newDomain.trim()) {
			toast.error("Please enter a domain name");
			return;
		}

		addDomainMutation.mutate({
			params: { path: { orgId } },
			body: {
				domain: newDomain.trim().toLowerCase(),
				dnsManagementMode: dnsMode,
			},
		});
	};

	const handleDeleteDomain = (domainId: string) => {
		if (!confirm("Are you sure you want to delete this domain?")) {
			return;
		}

		deleteDomainMutation.mutate({
			params: { path: { orgId, domainId } },
		});
	};

	const handleVerifyDomain = (domainId: string) => {
		setVerifyingDomainId(domainId);
		verifyDomainMutation.mutate({
			params: { path: { orgId, domainId } },
		});
	};

	const handleSyncDomain = (domainId: string) => {
		setSyncingDomainId(domainId);
		syncDomainMutation.mutate({
			params: { path: { orgId, domainId } },
		});
	};

	const handleVerifyNs = (domainId: string) => {
		setVerifyingNsDomainId(domainId);
		verifyNsMutation.mutate({
			params: { path: { orgId, domainId } },
		});
	};

	const domains = (domainsData?.domains ?? []) as OrganizationDomain[];

	const getStatusBadge = (domain: OrganizationDomain) => {
		// For Ploy-managed DNS, NS verification is the key status
		if (domain.dnsManagementMode === "ploy_managed") {
			if (domain.nsVerified) {
				if (domain.dnsSyncStatus === "failed") {
					return (
						<Tag variant="error" icon={<AlertCircle className="h-3 w-3" />}>
							Sync failed
						</Tag>
					);
				}
				if (domain.dnsSyncStatus === "pending") {
					return (
						<Tag variant="warning" icon={<Clock className="h-3 w-3" />}>
							Propagating
						</Tag>
					);
				}
				return (
					<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
						Active
					</Tag>
				);
			}
			return (
				<Tag variant="warning" icon={<Clock className="h-3 w-3" />}>
					Awaiting NS
				</Tag>
			);
		}
		// For third-party DNS, TXT verification is the key status
		if (domain.verificationStatus === "verified") {
			return (
				<Tag variant="success" icon={<CheckCircle2 className="h-3 w-3" />}>
					Active
				</Tag>
			);
		}
		if (domain.verificationStatus === "failed") {
			return (
				<Tag variant="error" icon={<AlertCircle className="h-3 w-3" />}>
					Failed
				</Tag>
			);
		}
		return <Tag icon={<Clock className="h-3 w-3" />}>Pending</Tag>;
	};

	if (isLoading) {
		return (
			<div className="flex items-center justify-center h-64">
				<Loader2 className="h-8 w-8 animate-spin" />
			</div>
		);
	}

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">Domains</h1>
						<p className="text-sm text-muted-foreground mt-1">
							Manage organization-level domains for DNS management
						</p>
					</div>
					{canManageDomains && (
						<Dialog
							open={isAddDialogOpen}
							onOpenChange={(open) => {
								if (open) {
									setIsAddDialogOpen(true);
								} else {
									closeAddDialog();
								}
							}}
						>
							<DialogTrigger render={<Button />}>
								<Plus className="mr-2 h-4 w-4" />
								Add Domain
							</DialogTrigger>
							{addStep === "review" && addedDomain ? (
								<DialogContent className="sm:max-w-3xl">
									<DialogHeader>
										<DialogTitle>Import existing DNS records</DialogTitle>
										<DialogDescription>
											Once {addedDomain.domain} uses Ploy nameservers, only
											records that exist in Ploy will resolve. Copy the records
											your current DNS provider serves before you switch.
										</DialogDescription>
									</DialogHeader>
									<DnsImportReview
										orgId={orgId}
										domainId={addedDomain.id}
										domainName={addedDomain.domain}
										skipLabel="Skip for now"
										onImported={() => {
											setAddStep("nameservers");
										}}
										onSkip={() => {
											setAddStep("nameservers");
										}}
									/>
								</DialogContent>
							) : addStep === "nameservers" && addedDomain ? (
								<DialogContent>
									<DialogHeader>
										<DialogTitle>Switch to Ploy nameservers</DialogTitle>
										<DialogDescription>
											At your domain registrar, replace the nameservers for{" "}
											{addedDomain.domain} with these Ploy nameservers.
										</DialogDescription>
									</DialogHeader>
									<div className="bg-muted p-4 rounded-lg font-mono text-sm space-y-2">
										{addedDomain.nameservers.map((ns, index) => (
											<div key={ns}>
												<span className="text-muted-foreground">
													NS {index + 1}:{" "}
												</span>
												{ns}
											</div>
										))}
									</div>
									<p className="text-sm text-muted-foreground">
										DNS propagation may take up to 48 hours. You can review or
										import records any time from the domain's DNS page.
									</p>
									<DialogFooter>
										<Link
											prefetch={true}
											href={`/dashboard/${orgId}/domains/${addedDomain.id}/dns`}
										>
											<Button variant="outline">Manage DNS</Button>
										</Link>
										<Button onClick={closeAddDialog}>Done</Button>
									</DialogFooter>
								</DialogContent>
							) : (
								<DialogContent>
									<DialogHeader>
										<DialogTitle>Add Domain</DialogTitle>
										<DialogDescription>
											Add an apex domain to manage DNS records through Ploy.
										</DialogDescription>
									</DialogHeader>
									<div className="space-y-4 py-4">
										<div className="space-y-2">
											<Label htmlFor="domain">Domain Name</Label>
											<Input
												id="domain"
												placeholder="example.com"
												value={newDomain}
												onChange={(e) => {
													setNewDomain(e.target.value);
												}}
											/>
										</div>
										<div className="space-y-2">
											<Label htmlFor="dns-mode">DNS Management</Label>
											<Select
												value={dnsMode}
												onValueChange={(v) => {
													setDnsMode(v as "ploy_managed" | "third_party");
												}}
											>
												<SelectTrigger>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="ploy_managed">
														<div className="flex items-center gap-2">
															<Server className="h-4 w-4" />
															Ploy-managed DNS
														</div>
													</SelectItem>
													<SelectItem value="third_party">
														<div className="flex items-center gap-2">
															<Globe className="h-4 w-4" />
															Third-party DNS
														</div>
													</SelectItem>
												</SelectContent>
											</Select>
											<p className="text-xs text-muted-foreground">
												{dnsMode === "ploy_managed"
													? "Ploy nameservers will answer for this domain. Next, you can import your existing records before updating the nameservers at your registrar."
													: "Continue using your existing DNS provider. Add CNAME records to route traffic to Ploy."}
											</p>
										</div>
									</div>
									<DialogFooter>
										<Button variant="outline" onClick={closeAddDialog}>
											Cancel
										</Button>
										<Button
											onClick={handleAddDomain}
											disabled={addDomainMutation.isPending}
										>
											{addDomainMutation.isPending && (
												<Loader2 className="mr-2 h-4 w-4 animate-spin" />
											)}
											Add Domain
										</Button>
									</DialogFooter>
								</DialogContent>
							)}
						</Dialog>
					)}
				</div>
				{!canManageDomains && (
					<p className="text-muted-foreground text-sm">
						Only organization owners and admins can change domains or DNS.
					</p>
				)}

				{domains.length === 0 ? (
					<Card>
						<CardContent className="flex flex-col items-center justify-center py-12">
							<Globe className="h-12 w-12 text-muted-foreground mb-4" />
							<h3 className="text-lg font-semibold">No domains yet</h3>
							<p className="text-sm text-muted-foreground mt-1">
								{canManageDomains
									? "Add an apex domain to manage DNS records through Ploy."
									: "No organization domains have been configured."}
							</p>
						</CardContent>
					</Card>
				) : (
					<Card>
						<CardHeader>
							<CardTitle>Your Domains</CardTitle>
							<CardDescription>
								Manage DNS for your organization domains
							</CardDescription>
						</CardHeader>
						<CardContent>
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>Domain</TableHead>
										<TableHead>DNS Mode</TableHead>
										<TableHead>Status</TableHead>
										<TableHead>Actions</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{domains.map((domain) => (
										<TableRow key={domain.id}>
											<TableCell className="font-medium">
												{domain.domain}
											</TableCell>
											<TableCell>
												{domain.dnsManagementMode === "ploy_managed" ? (
													<div className="flex items-center gap-1 text-sm">
														<Server className="h-4 w-4" />
														Ploy-managed
													</div>
												) : (
													<div className="flex items-center gap-1 text-sm">
														<Globe className="h-4 w-4" />
														Third-party
													</div>
												)}
											</TableCell>
											<TableCell>{getStatusBadge(domain)}</TableCell>
											<TableCell>
												<div className="flex items-center gap-2">
													{/* For third-party DNS: show TXT verify button */}
													{canManageDomains &&
														domain.dnsManagementMode === "third_party" &&
														domain.verificationStatus !== "verified" && (
															<Button
																variant="outline"
																size="sm"
																onClick={() => {
																	handleVerifyDomain(domain.id);
																}}
																disabled={verifyingDomainId === domain.id}
															>
																{verifyingDomainId === domain.id ? (
																	<Loader2 className="h-4 w-4 animate-spin" />
																) : (
																	"Verify TXT"
																)}
															</Button>
														)}
													{/* For Ploy-managed DNS: show Check NS button or Manage DNS link */}
													{canManageDomains &&
														domain.dnsManagementMode === "ploy_managed" &&
														!domain.nsVerified && (
															<Button
																variant="outline"
																size="sm"
																onClick={() => {
																	handleVerifyNs(domain.id);
																}}
																disabled={verifyingNsDomainId === domain.id}
															>
																{verifyingNsDomainId === domain.id ? (
																	<Loader2 className="h-4 w-4 animate-spin" />
																) : (
																	"Check NS"
																)}
															</Button>
														)}
													{/* Retry a failed zone sync */}
													{canManageDomains &&
														domain.dnsManagementMode === "ploy_managed" &&
														domain.nsVerified &&
														domain.dnsSyncStatus === "failed" && (
															<Button
																variant="outline"
																size="sm"
																onClick={() => {
																	handleSyncDomain(domain.id);
																}}
																disabled={syncingDomainId === domain.id}
																title={domain.dnsSyncError ?? undefined}
															>
																{syncingDomainId === domain.id ? (
																	<Loader2 className="h-4 w-4 animate-spin" />
																) : (
																	"Retry sync"
																)}
															</Button>
														)}
													{/* Records can be prepared before the NS switch */}
													{domain.dnsManagementMode === "ploy_managed" && (
														<Link
															prefetch={true}
															href={`/dashboard/${orgId}/domains/${domain.id}/dns`}
														>
															<Button variant="outline" size="sm">
																<ExternalLink className="mr-1 h-3 w-3" />
																Manage DNS
															</Button>
														</Link>
													)}
													{moveTargetOrganizations.length > 0 && (
														<Button
															variant="ghost"
															size="sm"
															onClick={() => {
																setMovingDomain(domain);
																setMoveTargetOrgId("");
															}}
															disabled={moveDomainMutation.isPending}
															title="Move to another organization"
														>
															<ArrowRightLeft className="h-4 w-4" />
														</Button>
													)}
													{canManageDomains && (
														<Button
															variant="ghost"
															size="sm"
															onClick={() => {
																handleDeleteDomain(domain.id);
															}}
															disabled={deleteDomainMutation.isPending}
														>
															<Trash2 className="h-4 w-4 text-destructive" />
														</Button>
													)}
												</div>
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						</CardContent>
					</Card>
				)}

				{domains.some(
					(d) =>
						d.dnsManagementMode === "third_party" &&
						d.verificationStatus === "pending",
				) && (
					<Card>
						<CardHeader>
							<CardTitle>Verification Instructions</CardTitle>
							<CardDescription>
								Add the following TXT record to verify domain ownership
							</CardDescription>
						</CardHeader>
						<CardContent>
							{domains
								.filter(
									(d) =>
										d.dnsManagementMode === "third_party" &&
										d.verificationStatus === "pending",
								)
								.map((domain) => (
									<div key={domain.id} className="mb-4 last:mb-0">
										<p className="text-sm font-medium mb-2">{domain.domain}</p>
										<div className="bg-muted p-4 rounded-lg font-mono text-sm space-y-2">
											<div>
												<span className="text-muted-foreground">Type: </span>
												TXT
											</div>
											<div>
												<span className="text-muted-foreground">Name: </span>
												_ploy-verification.{domain.domain}
											</div>
											<div>
												<span className="text-muted-foreground">Value: </span>
												{domain.verificationToken}
											</div>
											<div>
												<span className="text-muted-foreground">TTL: </span>
												3600
											</div>
										</div>
									</div>
								))}
						</CardContent>
					</Card>
				)}

				{domains.some(
					(d) => d.dnsManagementMode === "ploy_managed" && !d.nsVerified,
				) && (
					<Card>
						<CardHeader>
							<CardTitle>Nameserver Configuration</CardTitle>
							<CardDescription>
								Update your domain registrar to use your assigned Ploy
								nameservers
							</CardDescription>
						</CardHeader>
						<CardContent className="space-y-6">
							{domains
								.filter(
									(d) =>
										d.dnsManagementMode === "ploy_managed" && !d.nsVerified,
								)
								.map((domain) => (
									<div key={domain.id} className="space-y-3">
										<p className="text-sm font-medium">{domain.domain}</p>
										{domain.assignedNameservers &&
										domain.assignedNameservers.length > 0 ? (
											<div className="bg-muted p-4 rounded-lg font-mono text-sm space-y-2">
												{domain.assignedNameservers.map((ns, index) => (
													<div key={ns}>
														<span className="text-muted-foreground">
															NS {index + 1}:{" "}
														</span>
														{ns}
													</div>
												))}
											</div>
										) : (
											<div className="bg-muted p-4 rounded-lg text-sm text-muted-foreground">
												Loading nameservers...
											</div>
										)}
									</div>
								))}
							<div className="border-t pt-4">
								<p className="text-sm text-muted-foreground">
									<strong>Important:</strong> Each organization is assigned
									unique nameservers for security. Update your domain registrar
									to point to the nameservers shown above. DNS propagation may
									take up to 48 hours.
								</p>
							</div>
						</CardContent>
					</Card>
				)}
			</div>

			<Dialog
				open={movingDomain !== null}
				onOpenChange={(open) => {
					if (!open) {
						setMovingDomain(null);
						setMoveTargetOrgId("");
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Move Domain</DialogTitle>
						<DialogDescription>
							Move "{movingDomain?.domain}" to another organization you belong
							to.
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-4 py-4">
						<div className="rounded-md border border-destructive/20 bg-destructive/5 p-4">
							<h4 className="text-sm font-medium text-destructive">
								This affects who can manage the domain
							</h4>
							<p className="text-sm text-muted-foreground mt-1">
								Moving this domain transfers it and all of its DNS records to
								the selected organization. Routing records pointing to projects
								of the current organization will be disconnected
								{movingDomain?.dnsManagementMode === "ploy_managed"
									? ", and the domain will use the target organization's nameservers, which may require updating your registrar and re-verifying"
									: ""}
								.
							</p>
						</div>
						<div className="space-y-2">
							<Label htmlFor="move-target-org">Target Organization</Label>
							<Select
								value={moveTargetOrgId}
								onValueChange={setMoveTargetOrgId}
								disabled={moveDomainMutation.isPending}
							>
								<SelectTrigger id="move-target-org" className="w-full">
									<SelectValue placeholder="Select target organization" />
								</SelectTrigger>
								<SelectContent>
									{moveTargetOrganizations.map((org) => (
										<SelectItem key={org.id} value={org.id}>
											{org.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					</div>
					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => {
								setMovingDomain(null);
								setMoveTargetOrgId("");
							}}
							disabled={moveDomainMutation.isPending}
						>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={handleMoveDomain}
							disabled={moveDomainMutation.isPending || !moveTargetOrgId}
						>
							{moveDomainMutation.isPending && (
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							)}
							Move Domain
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
