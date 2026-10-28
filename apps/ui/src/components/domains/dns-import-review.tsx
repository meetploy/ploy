"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	AlertTriangle,
	FileText,
	Loader2,
	Mail,
	RefreshCw,
	Upload,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Checkbox,
	Input,
	Label,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Tag,
	Textarea,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type DnsImportCandidate =
	paths["/orgs/{orgId}/domains/{domainId}/records/import/scan"]["post"]["responses"][200]["content"]["application/json"]["records"][number];

interface DnsImportReviewProps {
	orgId: string;
	domainId: string;
	domainName: string;
	/** Review these records instead of scanning the current nameservers. */
	initialRecords?: DnsImportCandidate[];
	skipLabel?: string;
	onImported: (count: number) => void;
	onSkip: () => void;
}

function candidateKey(record: DnsImportCandidate): string {
	return [record.name, record.type, record.priority ?? "", record.content].join(
		"|",
	);
}

function displayName(name: string, domainName: string): string {
	return name === "@" ? domainName : `${name}.${domainName}`;
}

const ZONE_FILE_PLACEHOLDER = `$ORIGIN example.com.
$TTL 3600
@     IN  MX     10 mail.example.com.
@     IN  TXT    "v=spf1 include:_spf.example.net ~all"
www   IN  CNAME  example.com.`;

export function DnsImportReview({
	orgId,
	domainId,
	domainName,
	initialRecords,
	skipLabel = "Skip",
	onImported,
	onSkip,
}: DnsImportReviewProps) {
	const api = useApi();
	const queryClient = useQueryClient();
	const [deselected, setDeselected] = useState<Set<string>>(new Set());
	const [showZoneFile, setShowZoneFile] = useState(false);
	const [zoneFileText, setZoneFileText] = useState("");
	const [zoneFileResult, setZoneFileResult] = useState<{
		records: DnsImportCandidate[];
		warnings: string[];
	} | null>(null);

	const path = { orgId, domainId };

	const scanQuery = api.useQuery(
		"post",
		"/orgs/{orgId}/domains/{domainId}/records/import/scan",
		{ params: { path } },
		{ enabled: !initialRecords, staleTime: Infinity },
	);

	const parseZoneFileMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/domains/{domainId}/records/import/zone-file",
		{
			onSuccess: (data) => {
				setZoneFileResult(data);
				setDeselected(new Set());
				setShowZoneFile(false);
				if (data.records.length === 0) {
					toast.error("No importable records found in the zone file");
				}
			},
		},
	);

	const importMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/domains/{domainId}/records/import",
		{
			onSuccess: (data) => {
				for (const route of [
					"/orgs/{orgId}/domains/{domainId}/records",
					"/orgs/{orgId}/domains/{domainId}/records/import/missing",
				] as const) {
					void queryClient.invalidateQueries({
						queryKey: api.queryOptions("get", route, { params: { path } })
							.queryKey,
					});
				}
				toast.success(
					`Imported ${data.created.length} DNS record${data.created.length === 1 ? "" : "s"}`,
				);
				onImported(data.created.length);
			},
		},
	);

	const records =
		zoneFileResult?.records ?? initialRecords ?? scanQuery.data?.records ?? [];
	const warnings = zoneFileResult?.warnings ?? scanQuery.data?.warnings ?? [];
	const importable = records.filter((record) => record.status === "new");
	const selected = importable.filter(
		(record) => !deselected.has(candidateKey(record)),
	);
	const mxRecords = importable.filter((record) => record.type === "mx");
	const skippedMx = mxRecords.filter((record) =>
		deselected.has(candidateKey(record)),
	);
	const isScanning = !zoneFileResult && !initialRecords && scanQuery.isLoading;

	const toggle = (record: DnsImportCandidate, checked: boolean) => {
		setDeselected((current) => {
			const next = new Set(current);
			if (checked) {
				next.delete(candidateKey(record));
			} else {
				next.add(candidateKey(record));
			}
			return next;
		});
	};

	const toggleAll = (checked: boolean) => {
		setDeselected(
			checked ? new Set() : new Set(importable.map((r) => candidateKey(r))),
		);
	};

	const handleImport = () => {
		importMutation.mutate({
			params: { path },
			body: {
				records: selected.map((record) => ({
					name: record.name,
					type: record.type,
					content: record.content,
					ttl: record.ttl,
					priority: record.priority,
				})),
			},
		});
	};

	const handleZoneFileUpload = async (file: File | undefined) => {
		if (file) {
			setZoneFileText(await file.text());
		}
	};

	return (
		<div className="min-w-0 space-y-4">
			{isScanning ? (
				<div className="flex items-center gap-3 border p-6 text-sm text-muted-foreground">
					<Loader2 className="h-4 w-4 animate-spin" />
					Looking up the records your current nameservers serve for {domainName}
					…
				</div>
			) : (
				<>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<p className="text-sm text-muted-foreground">
							{zoneFileResult
								? `${records.length} record${records.length === 1 ? "" : "s"} found in the zone file.`
								: initialRecords
									? `${records.length} record${records.length === 1 ? "" : "s"} still answered only by your previous nameservers.`
									: scanQuery.data && scanQuery.data.nameservers.length > 0
										? `Found ${records.length} record${records.length === 1 ? "" : "s"} at ${scanQuery.data.nameservers.join(", ")}.`
										: `Found ${records.length} record${records.length === 1 ? "" : "s"}.`}
						</p>
						<div className="flex items-center gap-2">
							{zoneFileResult && !initialRecords && (
								<Button
									variant="ghost"
									size="sm"
									onClick={() => {
										setZoneFileResult(null);
										setDeselected(new Set());
									}}
								>
									Back to scan results
								</Button>
							)}
							{!zoneFileResult && !initialRecords && (
								<Button
									variant="ghost"
									size="sm"
									onClick={() => {
										void scanQuery.refetch();
									}}
									disabled={scanQuery.isFetching}
								>
									<RefreshCw
										className={`mr-1 h-3 w-3 ${scanQuery.isFetching ? "animate-spin" : ""}`}
									/>
									Scan again
								</Button>
							)}
							<Button
								variant="outline"
								size="sm"
								onClick={() => {
									setShowZoneFile((open) => !open);
								}}
							>
								<FileText className="mr-1 h-3 w-3" />
								Use a zone file
							</Button>
						</div>
					</div>

					{showZoneFile && (
						<div className="space-y-3 border p-4">
							<div className="space-y-1">
								<Label htmlFor="zone-file">Zone file</Label>
								<p className="text-xs text-muted-foreground">
									Paste or upload a BIND zone file exported from your current
									DNS provider. Nothing is saved until you import.
								</p>
							</div>
							<Textarea
								id="zone-file"
								className="max-h-48 font-mono text-xs"
								placeholder={ZONE_FILE_PLACEHOLDER}
								value={zoneFileText}
								onChange={(e) => {
									setZoneFileText(e.target.value);
								}}
							/>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<Input
									type="file"
									accept=".txt,.zone,.db,.bind,text/plain"
									className="max-w-xs"
									aria-label="Upload zone file"
									onChange={(e) => {
										void handleZoneFileUpload(e.target.files?.[0]);
									}}
								/>
								<Button
									size="sm"
									disabled={
										!zoneFileText.trim() || parseZoneFileMutation.isPending
									}
									onClick={() => {
										parseZoneFileMutation.mutate({
											params: { path },
											body: { zoneFile: zoneFileText },
										});
									}}
								>
									{parseZoneFileMutation.isPending ? (
										<Loader2 className="mr-1 h-3 w-3 animate-spin" />
									) : (
										<Upload className="mr-1 h-3 w-3" />
									)}
									Read zone file
								</Button>
							</div>
						</div>
					)}

					{mxRecords.length > 0 && (
						<Alert variant={skippedMx.length > 0 ? "destructive" : "default"}>
							<Mail />
							<AlertTitle>
								{skippedMx.length > 0
									? `${skippedMx.length} MX record${skippedMx.length === 1 ? " is" : "s are"} not selected`
									: "This domain receives email"}
							</AlertTitle>
							<AlertDescription>
								Email will stop working if you skip these MX records. Keep them
								selected so mail for {domainName} keeps arriving after you
								switch to Ploy nameservers.
							</AlertDescription>
						</Alert>
					)}

					{warnings.length > 0 && (
						<Alert>
							<AlertTriangle />
							<AlertTitle>Some records may be missing</AlertTitle>
							<AlertDescription>
								<ul className="list-disc space-y-1 pl-4">
									{warnings.map((warning) => (
										<li key={warning}>{warning}</li>
									))}
								</ul>
							</AlertDescription>
						</Alert>
					)}

					{records.length === 0 ? (
						<div className="border p-6 text-center text-sm text-muted-foreground">
							No existing records were found. If your domain already has
							records, upload a zone file instead.
						</div>
					) : (
						<div className="max-h-[45vh] overflow-auto border">
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead className="w-10">
											<Checkbox
												aria-label="Select all records"
												checked={
													importable.length > 0 &&
													selected.length === importable.length
												}
												indeterminate={
													selected.length > 0 &&
													selected.length < importable.length
												}
												disabled={importable.length === 0}
												onCheckedChange={(checked) => {
													toggleAll(checked);
												}}
											/>
										</TableHead>
										<TableHead>Name</TableHead>
										<TableHead>Type</TableHead>
										<TableHead>Value</TableHead>
										<TableHead>TTL</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{records.map((record) => {
										const key = candidateKey(record);
										const isNew = record.status === "new";
										return (
											<TableRow key={key}>
												<TableCell>
													<Checkbox
														aria-label={`Import ${record.type.toUpperCase()} ${displayName(record.name, domainName)}`}
														checked={isNew && !deselected.has(key)}
														disabled={!isNew}
														onCheckedChange={(checked) => {
															toggle(record, checked);
														}}
													/>
												</TableCell>
												<TableCell className="font-mono text-xs">
													{displayName(record.name, domainName)}
												</TableCell>
												<TableCell>
													<div className="flex flex-wrap items-center gap-1">
														<Tag>{record.type.toUpperCase()}</Tag>
														{!isNew && (
															<Tag
																variant={
																	record.status === "exists"
																		? "success"
																		: "warning"
																}
																title={record.reason ?? undefined}
															>
																{record.status === "exists"
																	? "Already in Ploy"
																	: record.status === "conflict"
																		? "Conflict"
																		: "Invalid"}
															</Tag>
														)}
													</div>
												</TableCell>
												<TableCell
													className="max-w-xs truncate font-mono text-xs"
													title={record.content}
												>
													{record.priority !== null && (
														<span className="mr-1 text-muted-foreground">
															{record.priority}
														</span>
													)}
													{record.content}
												</TableCell>
												<TableCell className="text-xs">{record.ttl}s</TableCell>
											</TableRow>
										);
									})}
								</TableBody>
							</Table>
						</div>
					)}
				</>
			)}

			<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
				<Button
					variant="outline"
					onClick={onSkip}
					disabled={importMutation.isPending}
				>
					{skipLabel}
				</Button>
				<Button
					onClick={handleImport}
					disabled={
						isScanning || selected.length === 0 || importMutation.isPending
					}
				>
					{importMutation.isPending && (
						<Loader2 className="mr-2 h-4 w-4 animate-spin" />
					)}
					Import {selected.length} record{selected.length === 1 ? "" : "s"}
				</Button>
			</div>
		</div>
	);
}
