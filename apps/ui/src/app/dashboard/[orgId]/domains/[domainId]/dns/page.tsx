"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	AlertTriangle,
	ArrowLeft,
	Download,
	Globe,
	Loader2,
	Pencil,
	Plus,
	Server,
	Trash2,
} from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import {
	DnsImportReview,
	type DnsImportCandidate,
} from "@/components/domains/dns-import-review";
import { useAnalytics } from "@/lib/analytics";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { canManageOrganization } from "@meetploy/shared";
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

interface DnsRecord {
	id: string;
	name: string;
	type: string;
	content: string;
	ttl: number;
	priority: number | null;
	flattenCname: boolean;
	ployRouting: boolean;
	projectId: string | null;
	branch: string | null;
	proxied: boolean;
	emailDomainId: string | null;
}

interface OrganizationDomain {
	id: string;
	domain: string;
	verificationStatus: string;
	dnsManagementMode: string;
	nsVerified: boolean;
	assignedNameservers: string[] | null;
	previousNameservers: string[] | null;
}

const DNS_RECORD_TYPES = [
	{ value: "a", label: "A" },
	{ value: "aaaa", label: "AAAA" },
	{ value: "cname", label: "CNAME" },
	{ value: "txt", label: "TXT" },
	{ value: "mx", label: "MX" },
	{ value: "ns", label: "NS" },
	{ value: "srv", label: "SRV" },
	{ value: "caa", label: "CAA" },
];

export default function DnsRecordsPage() {
	const params = useParams();
	const orgId = params.orgId as string;
	const domainId = params.domainId as string;

	const api = useApi();
	const { capture } = useAnalytics();
	const queryClient = useQueryClient();
	const { selectedOrganization } = useDashboardContext();
	const canManageDns = canManageOrganization(selectedOrganization?.userRole);

	const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
	const [editingRecord, setEditingRecord] = useState<DnsRecord | null>(null);
	const [importRecords, setImportRecords] = useState<
		"scan" | DnsImportCandidate[] | null
	>(null);

	// Form state
	const [recordName, setRecordName] = useState("@");
	const [recordType, setRecordType] = useState("a");
	const [recordContent, setRecordContent] = useState("");
	const [recordTtl, setRecordTtl] = useState("3600");
	const [recordPriority, setRecordPriority] = useState("");
	const [flattenCname, setFlattenCname] = useState(false);

	// Fetch domain info
	const { data: domainData, isLoading: isDomainLoading } = api.useQuery(
		"get",
		"/orgs/{orgId}/domains/{domainId}",
		{
			params: { path: { orgId, domainId } },
		},
		{ enabled: !!orgId && !!domainId },
	);

	// Fetch DNS records
	const { data: recordsData, isLoading: isRecordsLoading } = api.useQuery(
		"get",
		"/orgs/{orgId}/domains/{domainId}/records",
		{
			params: { path: { orgId, domainId } },
		},
		{ enabled: !!orgId && !!domainId },
	);

	const domainInfo = domainData?.domain as OrganizationDomain | undefined;
	const { data: missingData } = api.useQuery(
		"get",
		"/orgs/{orgId}/domains/{domainId}/records/import/missing",
		{
			params: { path: { orgId, domainId } },
		},
		{
			enabled:
				!!domainInfo?.nsVerified &&
				(domainInfo.previousNameservers?.length ?? 0) > 0,
		},
	);
	const missingRecords = (missingData?.missing ?? []).filter(
		(record) => record.status === "new",
	);

	const createRecordMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/domains/{domainId}/records",
		{
			onSuccess: () => {
				capture("dns_record_created", { record_type: recordType });
				const queryKey = api.queryOptions(
					"get",
					"/orgs/{orgId}/domains/{domainId}/records",
					{
						params: { path: { orgId, domainId } },
					},
				).queryKey;
				void queryClient.invalidateQueries({ queryKey });
				setIsAddDialogOpen(false);
				resetForm();
				toast.success("DNS record created successfully");
			},
		},
	);

	const updateRecordMutation = api.useMutation(
		"patch",
		"/orgs/{orgId}/domains/{domainId}/records/{recordId}",
		{
			onSuccess: () => {
				const queryKey = api.queryOptions(
					"get",
					"/orgs/{orgId}/domains/{domainId}/records",
					{
						params: { path: { orgId, domainId } },
					},
				).queryKey;
				void queryClient.invalidateQueries({ queryKey });
				setEditingRecord(null);
				resetForm();
				toast.success("DNS record updated successfully");
			},
		},
	);

	const deleteRecordMutation = api.useMutation(
		"delete",
		"/orgs/{orgId}/domains/{domainId}/records/{recordId}",
		{
			onSuccess: () => {
				const queryKey = api.queryOptions(
					"get",
					"/orgs/{orgId}/domains/{domainId}/records",
					{
						params: { path: { orgId, domainId } },
					},
				).queryKey;
				void queryClient.invalidateQueries({ queryKey });
				toast.success("DNS record deleted successfully");
			},
		},
	);

	const resetForm = () => {
		setRecordName("@");
		setRecordType("a");
		setRecordContent("");
		setRecordTtl("3600");
		setRecordPriority("");
		setFlattenCname(false);
	};

	const handleCreateRecord = () => {
		if (!recordContent.trim()) {
			toast.error("Please enter a value for the record");
			return;
		}

		createRecordMutation.mutate({
			params: { path: { orgId, domainId } },
			body: {
				name: recordName.trim() || "@",
				type: recordType as
					| "a"
					| "aaaa"
					| "cname"
					| "txt"
					| "mx"
					| "ns"
					| "srv"
					| "caa",
				content: recordContent.trim(),
				ttl: parseInt(recordTtl, 10) || 3600,
				priority: recordPriority ? parseInt(recordPriority, 10) : undefined,
				flattenCname:
					recordType === "cname" && recordName === "@" && flattenCname,
			},
		});
	};

	const handleUpdateRecord = () => {
		if (!editingRecord || !recordContent.trim()) {
			return;
		}

		updateRecordMutation.mutate({
			params: { path: { orgId, domainId, recordId: editingRecord.id } },
			body: {
				content: recordContent.trim(),
				ttl: parseInt(recordTtl, 10) || 3600,
				priority: recordPriority ? parseInt(recordPriority, 10) : undefined,
				flattenCname:
					editingRecord.type === "cname" &&
					editingRecord.name === "@" &&
					flattenCname,
			},
		});
	};

	const handleDeleteRecord = (recordId: string) => {
		if (!confirm("Are you sure you want to delete this DNS record?")) {
			return;
		}

		deleteRecordMutation.mutate({
			params: { path: { orgId, domainId, recordId } },
		});
	};

	const openEditDialog = (record: DnsRecord) => {
		setEditingRecord(record);
		setRecordName(record.name);
		setRecordType(record.type);
		setRecordContent(record.content);
		setRecordTtl(record.ttl.toString());
		setRecordPriority(record.priority?.toString() ?? "");
		setFlattenCname(record.flattenCname);
	};

	const domain = domainInfo;
	const records = (recordsData?.records ?? []) as DnsRecord[];

	const isLoading = isDomainLoading || isRecordsLoading;

	if (isLoading) {
		return (
			<div className="flex items-center justify-center h-64">
				<Loader2 className="h-8 w-8 animate-spin" />
			</div>
		);
	}

	if (!domain) {
		return (
			<div className="flex flex-col items-center justify-center h-64">
				<p className="text-muted-foreground">Domain not found</p>
				<Link prefetch={true} href={`/dashboard/${orgId}/domains`}>
					<Button variant="outline" className="mt-4">
						<ArrowLeft className="mr-2 h-4 w-4" />
						Back to Domains
					</Button>
				</Link>
			</div>
		);
	}

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
					<div>
						<div className="flex items-center gap-2 mb-2">
							<Link prefetch={true} href={`/dashboard/${orgId}/domains`}>
								<Button variant="ghost" size="sm">
									<ArrowLeft className="mr-1 h-4 w-4" />
									Domains
								</Button>
							</Link>
						</div>
						<h1 className="text-3xl font-bold tracking-tight">DNS Records</h1>
						<p className="text-sm text-muted-foreground mt-1 flex items-center gap-2">
							<Globe className="h-4 w-4" />
							{domain.domain}
							{domain.nsVerified && <Tag variant="success">Active</Tag>}
						</p>
					</div>
					{canManageDns && (
						<div className="flex items-center gap-2">
							<Button
								variant="outline"
								onClick={() => {
									setImportRecords("scan");
								}}
							>
								<Download className="mr-2 h-4 w-4" />
								Import records
							</Button>
							<Dialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen}>
								<DialogTrigger
									render={
										<Button
											onClick={() => {
												resetForm();
											}}
										/>
									}
								>
									<Plus className="mr-2 h-4 w-4" />
									Add Record
								</DialogTrigger>
								<DialogContent>
									<DialogHeader>
										<DialogTitle>Add DNS Record</DialogTitle>
										<DialogDescription>
											Create a new DNS record for {domain.domain}
										</DialogDescription>
									</DialogHeader>
									<div className="space-y-4 py-4">
										<div className="grid grid-cols-2 gap-4">
											<div className="space-y-2">
												<Label htmlFor="name">Name</Label>
												<Input
													id="name"
													placeholder="@ or subdomain"
													value={recordName}
													onChange={(e) => {
														setRecordName(e.target.value);
													}}
												/>
												<p className="text-xs text-muted-foreground">
													Use @ for apex domain
												</p>
											</div>
											<div className="space-y-2">
												<Label htmlFor="type">Type</Label>
												<Select
													value={recordType}
													onValueChange={setRecordType}
												>
													<SelectTrigger>
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														{DNS_RECORD_TYPES.map((type) => (
															<SelectItem key={type.value} value={type.value}>
																{type.label}
															</SelectItem>
														))}
													</SelectContent>
												</Select>
											</div>
										</div>
										<div className="space-y-2">
											<Label htmlFor="content">Value</Label>
											<Input
												id="content"
												placeholder={
													recordType === "a"
														? "192.0.2.1"
														: recordType === "aaaa"
															? "2001:db8::1"
															: recordType === "cname"
																? "target.example.com"
																: recordType === "mx"
																	? "mail.example.com"
																	: "Value"
												}
												value={recordContent}
												onChange={(e) => {
													setRecordContent(e.target.value);
												}}
											/>
										</div>
										<div className="grid grid-cols-2 gap-4">
											<div className="space-y-2">
												<Label htmlFor="ttl">TTL (seconds)</Label>
												<Input
													id="ttl"
													type="number"
													min="60"
													max="86400"
													value={recordTtl}
													onChange={(e) => {
														setRecordTtl(e.target.value);
													}}
												/>
											</div>
											{recordType === "mx" && (
												<div className="space-y-2">
													<Label htmlFor="priority">Priority</Label>
													<Input
														id="priority"
														type="number"
														min="0"
														placeholder="10"
														value={recordPriority}
														onChange={(e) => {
															setRecordPriority(e.target.value);
														}}
													/>
												</div>
											)}
										</div>
										{recordType === "cname" && recordName === "@" && (
											<div className="flex items-center space-x-2">
												<input
													type="checkbox"
													id="flattenCname"
													checked={flattenCname}
													onChange={(e) => {
														setFlattenCname(e.target.checked);
													}}
													className="rounded border-gray-300"
												/>
												<Label htmlFor="flattenCname" className="text-sm">
													Flatten CNAME (resolve to A/AAAA at query time)
												</Label>
											</div>
										)}
									</div>
									<DialogFooter>
										<Button
											variant="outline"
											onClick={() => {
												setIsAddDialogOpen(false);
											}}
										>
											Cancel
										</Button>
										<Button
											onClick={handleCreateRecord}
											disabled={createRecordMutation.isPending}
										>
											{createRecordMutation.isPending && (
												<Loader2 className="mr-2 h-4 w-4 animate-spin" />
											)}
											Create Record
										</Button>
									</DialogFooter>
								</DialogContent>
							</Dialog>
						</div>
					)}
				</div>
				{!canManageDns && (
					<p className="text-muted-foreground text-sm">
						Only organization owners and admins can change DNS records.
					</p>
				)}

				{missingRecords.length > 0 && (
					<Alert variant="destructive">
						<AlertTriangle />
						<AlertTitle>
							{missingRecords.length} record
							{missingRecords.length === 1 ? " is" : "s are"} missing from Ploy
							nameservers
						</AlertTitle>
						<AlertDescription>
							<p>
								Your previous nameservers (
								{missingData?.previousNameservers.join(", ")}) still answer for{" "}
								{missingRecords
									.slice(0, 5)
									.map(
										(record) =>
											`${record.type.toUpperCase()} ${record.name === "@" ? domain.domain : `${record.name}.${domain.domain}`}`,
									)
									.join(", ")}
								{missingRecords.length > 5
									? ` and ${missingRecords.length - 5} more`
									: ""}
								, but Ploy nameservers don&apos;t. Anything that relied on them
								stopped resolving when you switched.
							</p>
							{canManageDns && (
								<Button
									size="sm"
									variant="outline"
									className="mt-2"
									onClick={() => {
										setImportRecords(missingRecords);
									}}
								>
									Review missing records
								</Button>
							)}
						</AlertDescription>
					</Alert>
				)}

				<Dialog
					open={importRecords !== null}
					onOpenChange={(open) => {
						if (!open) {
							setImportRecords(null);
						}
					}}
				>
					<DialogContent className="sm:max-w-3xl">
						<DialogHeader>
							<DialogTitle>Import DNS records</DialogTitle>
							<DialogDescription>
								Copy records from your current DNS provider or a zone file into
								Ploy nameservers for {domain.domain}. Records already in Ploy
								are left untouched.
							</DialogDescription>
						</DialogHeader>
						{importRecords !== null && (
							<DnsImportReview
								orgId={orgId}
								domainId={domainId}
								domainName={domain.domain}
								initialRecords={
									importRecords === "scan" ? undefined : importRecords
								}
								skipLabel="Cancel"
								onImported={() => {
									setImportRecords(null);
								}}
								onSkip={() => {
									setImportRecords(null);
								}}
							/>
						)}
					</DialogContent>
				</Dialog>

				{/* Nameservers Info */}
				{domain.assignedNameservers &&
					domain.assignedNameservers.length > 0 && (
						<Card>
							<CardHeader className="pb-3">
								<CardTitle className="text-base flex items-center gap-2">
									<Server className="h-4 w-4" />
									Nameservers
								</CardTitle>
							</CardHeader>
							<CardContent>
								<div className="flex flex-wrap gap-2">
									{domain.assignedNameservers.map((ns) => (
										<Tag key={ns} className="font-mono">
											{ns}
										</Tag>
									))}
								</div>
							</CardContent>
						</Card>
					)}

				{/* DNS Records Table */}
				{records.length === 0 ? (
					<Card>
						<CardContent className="flex flex-col items-center justify-center py-12">
							<Globe className="h-12 w-12 text-muted-foreground mb-4" />
							<h3 className="text-lg font-semibold">No DNS records yet</h3>
							<p className="text-sm text-muted-foreground mt-1">
								{canManageDns
									? "Add DNS records or import the ones your current DNS provider serves."
									: "No DNS records have been configured for this domain."}
							</p>
							{canManageDns && (
								<Button
									variant="outline"
									className="mt-4"
									onClick={() => {
										setImportRecords("scan");
									}}
								>
									<Download className="mr-2 h-4 w-4" />
									Import existing records
								</Button>
							)}
						</CardContent>
					</Card>
				) : (
					<Card>
						<CardHeader>
							<CardTitle>DNS Records</CardTitle>
							<CardDescription>
								{records.length} record{records.length !== 1 ? "s" : ""}{" "}
								configured
							</CardDescription>
						</CardHeader>
						<CardContent>
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>Name</TableHead>
										<TableHead>Type</TableHead>
										<TableHead>Value</TableHead>
										<TableHead>TTL</TableHead>
										{canManageDns && <TableHead>Actions</TableHead>}
									</TableRow>
								</TableHeader>
								<TableBody>
									{records.map((record) => (
										<TableRow key={record.id}>
											<TableCell className="font-mono">
												{record.name === "@"
													? domain.domain
													: `${record.name}.${domain.domain}`}
											</TableCell>
											<TableCell>
												<Tag>{record.type.toUpperCase()}</Tag>
												{record.ployRouting && <Tag className="ml-1">Ploy</Tag>}
												{record.emailDomainId && (
													<span title="Managed by Ploy Email. Ploy rewrites this record; editing a DMARC record makes it yours.">
														<Tag className="ml-1">Email</Tag>
													</span>
												)}
												{record.flattenCname && (
													<Tag className="ml-1">Flattened</Tag>
												)}
											</TableCell>
											<TableCell className="font-mono max-w-xs truncate">
												{record.priority !== null && (
													<span className="text-muted-foreground mr-1">
														{record.priority}
													</span>
												)}
												{record.content}
											</TableCell>
											<TableCell>{record.ttl}s</TableCell>
											{canManageDns && (
												<TableCell>
													<div className="flex items-center gap-1">
														<Button
															variant="ghost"
															size="sm"
															onClick={() => {
																openEditDialog(record);
															}}
														>
															<Pencil className="h-4 w-4" />
														</Button>
														<Button
															variant="ghost"
															size="sm"
															onClick={() => {
																handleDeleteRecord(record.id);
															}}
															disabled={deleteRecordMutation.isPending}
														>
															<Trash2 className="h-4 w-4 text-destructive" />
														</Button>
													</div>
												</TableCell>
											)}
										</TableRow>
									))}
								</TableBody>
							</Table>
						</CardContent>
					</Card>
				)}

				{/* Edit Dialog */}
				<Dialog
					open={!!editingRecord}
					onOpenChange={(open) => !open && setEditingRecord(null)}
				>
					<DialogContent>
						<DialogHeader>
							<DialogTitle>Edit DNS Record</DialogTitle>
							<DialogDescription>
								Update the DNS record for{" "}
								{editingRecord?.name === "@"
									? domain.domain
									: `${editingRecord?.name}.${domain.domain}`}
							</DialogDescription>
						</DialogHeader>
						<div className="space-y-4 py-4">
							<div className="space-y-2">
								<Label>Type</Label>
								<Tag>{editingRecord?.type.toUpperCase()}</Tag>
							</div>
							<div className="space-y-2">
								<Label htmlFor="edit-content">Value</Label>
								<Input
									id="edit-content"
									value={recordContent}
									onChange={(e) => {
										setRecordContent(e.target.value);
									}}
								/>
							</div>
							<div className="grid grid-cols-2 gap-4">
								<div className="space-y-2">
									<Label htmlFor="edit-ttl">TTL (seconds)</Label>
									<Input
										id="edit-ttl"
										type="number"
										min="60"
										max="86400"
										value={recordTtl}
										onChange={(e) => {
											setRecordTtl(e.target.value);
										}}
									/>
								</div>
								{editingRecord?.type === "mx" && (
									<div className="space-y-2">
										<Label htmlFor="edit-priority">Priority</Label>
										<Input
											id="edit-priority"
											type="number"
											min="0"
											value={recordPriority}
											onChange={(e) => {
												setRecordPriority(e.target.value);
											}}
										/>
									</div>
								)}
							</div>
							{editingRecord?.type === "cname" &&
								editingRecord?.name === "@" && (
									<div className="flex items-center space-x-2">
										<input
											type="checkbox"
											id="edit-flattenCname"
											checked={flattenCname}
											onChange={(e) => {
												setFlattenCname(e.target.checked);
											}}
											className="rounded border-gray-300"
										/>
										<Label htmlFor="edit-flattenCname" className="text-sm">
											Flatten CNAME
										</Label>
									</div>
								)}
						</div>
						<DialogFooter>
							<Button
								variant="outline"
								onClick={() => {
									setEditingRecord(null);
								}}
							>
								Cancel
							</Button>
							<Button
								onClick={handleUpdateRecord}
								disabled={updateRecordMutation.isPending}
							>
								{updateRecordMutation.isPending && (
									<Loader2 className="mr-2 h-4 w-4 animate-spin" />
								)}
								Save Changes
							</Button>
						</DialogFooter>
					</DialogContent>
				</Dialog>
			</div>
		</div>
	);
}
