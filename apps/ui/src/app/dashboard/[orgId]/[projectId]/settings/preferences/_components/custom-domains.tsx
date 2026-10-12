"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	Trash2,
	Plus,
	Info,
	AlertCircle,
	ArrowRight,
	Pencil,
	RefreshCw,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { ProPlanRequiredCard } from "@/components/shared/pro-plan-required-card";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi, useFetchClient } from "@/lib/fetch-client";

import { canManageOrganization, isPaidPlan } from "@meetploy/shared";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
	RadioGroup,
	RadioGroupItem,
	Tag,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type CustomDomain =
	paths["/custom-domains/{projectId}"]["get"]["responses"][200]["content"]["application/json"]["domains"][number];

type DomainTls = NonNullable<CustomDomain["tls"]>;

/** Status pill for a domain, preferring the edge certificate state when known. */
function domainStatus(domain: CustomDomain): {
	label: string;
	tone: "green" | "yellow" | "red";
} {
	const tls: DomainTls | null = domain.tls;
	if (!tls) {
		return domain.verified
			? { label: "Verified", tone: "green" }
			: { label: "Pending", tone: "yellow" };
	}
	switch (tls.state) {
		case "synced":
			return { label: "Verified", tone: "green" };
		case "issuing":
			return { label: "Issuing certificate", tone: "yellow" };
		case "failed":
			return { label: "Certificate error", tone: "red" };
		case "waiting_dns":
			return { label: "Waiting for DNS", tone: "yellow" };
	}
}

const STATUS_CLASSES = {
	green: "bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300",
	yellow:
		"bg-yellow-100 text-yellow-700 dark:bg-yellow-900 dark:text-yellow-300",
	red: "bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-300",
} as const;

/** Which half of an apex/www pair serves the deployment. */
type PairPrimary = "apex" | "www";

interface PairChoice {
	apex: string;
	www: string;
	/** The half the user typed, used as the default selection. */
	given: PairPrimary;
}

/** "a.com", "a.com and b.com", "a.com, b.com and c.com" */
function formatDuplicateDomains(duplicates: CustomDomain[]): string {
	const names = duplicates.map((duplicate) => duplicate.domain);

	if (names.length <= 1) {
		return names.join("");
	}

	return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

interface CustomDomainsSettingsProps {
	projectId: string;
	orgId: string;
	initialDomains: CustomDomain[];
	defaultBranch: string;
	customDomainTarget: string;
	organizationPlan: string;
}

export function CustomDomainsSettings({
	projectId,
	orgId,
	initialDomains,
	defaultBranch,
	customDomainTarget,
	organizationPlan,
}: CustomDomainsSettingsProps) {
	const [newDomain, setNewDomain] = useState("");
	const [newBranch, setNewBranch] = useState(defaultBranch);
	const [newRedirectTo, setNewRedirectTo] = useState("");
	const [mode, setMode] = useState<"serve" | "redirect">("serve");
	const [isDialogOpen, setIsDialogOpen] = useState(false);
	const [selectedDomain, setSelectedDomain] = useState<CustomDomain | null>(
		null,
	);

	const [pairChoice, setPairChoice] = useState<PairChoice | null>(null);
	const [pairPrimary, setPairPrimary] = useState<PairPrimary>("apex");
	const [pairSkipped, setPairSkipped] = useState(false);
	const [isChecking, setIsChecking] = useState(false);

	const [editingDomain, setEditingDomain] = useState<CustomDomain | null>(null);
	const [editRedirectTo, setEditRedirectTo] = useState("");
	const [editBranch, setEditBranch] = useState("");

	// Several domains may serve the same branch, so a duplicate is a warning the
	// user can accept rather than an error from the API.
	const [duplicateBranchPrompt, setDuplicateBranchPrompt] = useState<
		string | null
	>(null);

	const api = useApi();
	const fetchClient = useFetchClient();
	const queryClient = useQueryClient();
	const { selectedOrganization } = useDashboardContext();
	const canManageDomains = canManageOrganization(
		selectedOrganization?.userRole,
	);

	const domainsQueryOptions = api.queryOptions(
		"get",
		"/custom-domains/{projectId}",
		{
			params: { path: { projectId } },
		},
	);

	const invalidateDomains = () =>
		queryClient.invalidateQueries({ queryKey: domainsQueryOptions.queryKey });

	const domainsQuery = api.useQuery(
		"get",
		"/custom-domains/{projectId}",
		{
			params: { path: { projectId } },
		},
		{
			initialData: {
				domains: initialDomains,
				cnameTarget: customDomainTarget,
			},
		},
	);

	const domains = domainsQuery.data?.domains ?? [];
	// The API knows the current edge target; the prop is only the first paint.
	const cnameTarget = domainsQuery.data?.cnameTarget ?? customDomainTarget;

	/** Domains of this project that already serve `branch`, excluding one row. */
	const domainsServingBranch = (branch: string, ignoreDomainId?: string) =>
		domains.filter(
			(domain) =>
				!domain.redirectTo &&
				domain.branch === branch &&
				domain.id !== ignoreDomainId,
		);

	/**
	 * Same check against a freshly fetched list, so a domain added from another
	 * tab or by a teammate still triggers the warning before the write.
	 */
	const fetchDomainsServingBranch = async (branch: string) => {
		const refetched = await domainsQuery.refetch();

		return (refetched.data?.domains ?? domains).filter(
			(domain) => !domain.redirectTo && domain.branch === branch,
		);
	};

	const createDomainMutation = api.useMutation(
		"post",
		"/custom-domains/{projectId}",
		{ onSuccess: invalidateDomains },
	);
	const createPairMutation = api.useMutation(
		"post",
		"/custom-domains/{projectId}/pair",
		{ onSuccess: invalidateDomains },
	);
	const updateDomainMutation = api.useMutation(
		"patch",
		"/custom-domains/{projectId}/{domainId}",
		{ onSuccess: invalidateDomains },
	);
	const deleteDomainMutation = api.useMutation(
		"delete",
		"/custom-domains/{projectId}/{domainId}",
		{ onSuccess: invalidateDomains },
	);
	const checkDomainMutation = api.useMutation(
		"post",
		"/custom-domains/{projectId}/{domainId}/check",
		{ onSuccess: invalidateDomains },
	);

	const isSubmitting =
		createDomainMutation.isPending ||
		createPairMutation.isPending ||
		isChecking;

	const validateDomain = (domain: string): boolean => {
		if (domain.startsWith("http://") || domain.startsWith("https://")) {
			toast.error("Domain must not include http:// or https:// protocol");
			return false;
		}

		if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}$/.test(domain)) {
			toast.error(
				"Invalid domain format. Domain must contain only letters, numbers, dots, and hyphens",
			);
			return false;
		}

		return true;
	};

	const handleDomainChange = (value: string) => {
		let cleanedValue = value.trim();

		if (cleanedValue.startsWith("http://")) {
			cleanedValue = cleanedValue.substring(7);
		} else if (cleanedValue.startsWith("https://")) {
			cleanedValue = cleanedValue.substring(8);
		}

		cleanedValue = cleanedValue.toLowerCase();

		setNewDomain(cleanedValue);
	};

	const resetForm = () => {
		setNewDomain("");
		setNewBranch(defaultBranch);
		setNewRedirectTo("");
		setMode("serve");
		setPairChoice(null);
		setPairSkipped(false);
	};

	const createSingleDomain = async (domain: string) => {
		const response = await createDomainMutation.mutateAsync({
			params: { path: { projectId } },
			body:
				mode === "redirect"
					? { domain, redirectTo: newRedirectTo.trim() }
					: { domain, branch: newBranch.trim() },
		});

		if (response.domain) {
			setSelectedDomain({ ...response.domain, tls: null });
			resetForm();
			toast.success("Custom domain added successfully");
		}
	};

	const submitNewDomain = async (allowDuplicateBranch = false) => {
		const domain = newDomain.trim().toLowerCase();

		if (!domain) {
			toast.error("Domain cannot be empty");
			return;
		}

		if (!validateDomain(domain)) {
			return;
		}

		if (mode === "redirect" && !newRedirectTo.trim()) {
			toast.error("Enter the URL this domain should redirect to");
			return;
		}

		const targetBranch = newBranch.trim();

		if (mode === "serve" && !targetBranch) {
			toast.error("Enter the branch this domain should serve");
			return;
		}

		// Warn before the request rather than letting the API reject it, so the
		// user can knowingly point a second domain at the same branch.
		if (mode === "serve" && !allowDuplicateBranch) {
			setIsChecking(true);
			const duplicates = await fetchDomainsServingBranch(targetBranch);
			setIsChecking(false);

			if (duplicates.length > 0) {
				setDuplicateBranchPrompt(targetBranch);
				return;
			}
		}

		try {
			// A serving root (or www) domain gets the pairing offer first, so both
			// halves can be created together with the redirect pointing the right way.
			if (mode === "serve" && !pairSkipped) {
				setIsChecking(true);
				const suggestion = await fetchClient.GET(
					"/custom-domains/{projectId}/pair-suggestion",
					{
						params: { path: { projectId }, query: { domain } },
					},
				);
				setIsChecking(false);

				const data = suggestion.data;
				if (
					data?.pairable &&
					data.apex &&
					data.www &&
					data.given &&
					!data.apexTaken &&
					!data.wwwTaken
				) {
					setPairChoice({ apex: data.apex, www: data.www, given: data.given });
					setPairPrimary(data.given);
					return;
				}
			}

			await createSingleDomain(domain);
		} catch {
			setIsChecking(false);
			// Error toast is handled by the global mutation error handler
		}
	};

	const handleCreatePair = async () => {
		if (!pairChoice) {
			return;
		}

		try {
			await createPairMutation.mutateAsync({
				params: { path: { projectId } },
				body: {
					domain: newDomain.trim().toLowerCase(),
					primary: pairPrimary,
					branch: newBranch.trim(),
				},
			});

			resetForm();
			toast.success("Both domains added successfully");
		} catch {
			// Error toast is handled by the global mutation error handler
		}
	};

	const handleSkipPair = async () => {
		setPairChoice(null);
		setPairSkipped(true);

		try {
			await createSingleDomain(newDomain.trim().toLowerCase());
		} catch {
			// Error toast is handled by the global mutation error handler
		}
	};

	const handleSaveEdit = async () => {
		if (!editingDomain) {
			return;
		}

		const isRedirect = editingDomain.redirectTo !== null;

		if (isRedirect && !editRedirectTo.trim()) {
			toast.error("Enter the URL this domain should redirect to");
			return;
		}

		if (!isRedirect && !editBranch.trim()) {
			toast.error("Enter the branch this domain should serve");
			return;
		}

		try {
			await updateDomainMutation.mutateAsync({
				params: { path: { projectId, domainId: editingDomain.id } },
				body: isRedirect
					? { redirectTo: editRedirectTo.trim() }
					: { branch: editBranch.trim() },
			});

			setEditingDomain(null);
			toast.success(
				isRedirect
					? "Redirect updated successfully"
					: "Branch updated successfully",
			);
		} catch {
			// Error toast is handled by the global mutation error handler
		}
	};

	const handleDeleteDomain = async (domainId: string) => {
		if (!confirm("Are you sure you want to delete this custom domain?")) {
			return;
		}

		try {
			await deleteDomainMutation.mutateAsync({
				params: {
					path: {
						projectId,
						domainId,
					},
				},
			});

			if (selectedDomain?.id === domainId) {
				setSelectedDomain(null);
			}
			toast.success("Custom domain deleted successfully");
		} catch {
			// Error toast is handled by the global mutation error handler
		}
	};

	const handleCheckDomain = async (domainId: string) => {
		try {
			await checkDomainMutation.mutateAsync({
				params: {
					path: {
						projectId,
						domainId,
					},
				},
			});
			toast.success("DNS check scheduled — this usually takes a minute");
		} catch {
			// Error toast is handled by the global mutation error handler
		}
	};

	const isProPlan = isPaidPlan(organizationPlan);

	const servingDomain =
		pairChoice && (pairPrimary === "apex" ? pairChoice.apex : pairChoice.www);
	const redirectingDomain =
		pairChoice && (pairPrimary === "apex" ? pairChoice.www : pairChoice.apex);

	const isEditingRedirect =
		editingDomain !== null && editingDomain.redirectTo !== null;
	const editBranchDuplicates =
		editingDomain && !isEditingRedirect
			? domainsServingBranch(editBranch.trim(), editingDomain.id)
			: [];
	const newBranchDuplicates =
		mode === "serve" ? domainsServingBranch(newBranch.trim()) : [];
	const promptedDuplicates = duplicateBranchPrompt
		? domainsServingBranch(duplicateBranchPrompt)
		: [];

	return (
		<div className="space-y-4">
			{!canManageDomains && (
				<p className="text-muted-foreground text-sm">
					Only organization owners and admins can change custom domains.
				</p>
			)}

			{canManageDomains && !isProPlan && (
				<ProPlanRequiredCard
					orgId={orgId}
					feature="Custom domains"
					description="Custom domains are available on the Pro plan. Upgrade your organization to add custom domains to your projects."
				/>
			)}

			{domains.length === 0 ? (
				<p className="text-muted-foreground text-sm">
					{canManageDomains
						? "No custom domains configured. Add one to get started."
						: "No custom domains configured."}
				</p>
			) : (
				<div className="space-y-2">
					{domains.map((domain) => (
						<div key={domain.id} className="rounded-lg border">
							<div className="flex items-center justify-between p-3">
								<div className="flex-1">
									<div className="flex items-center gap-2">
										<p className="font-mono text-sm font-medium">
											{domain.domain}
										</p>
										{domain.redirectTo && <Tag variant="blue">Redirect</Tag>}
										<span
											className={`rounded-full px-2 py-0.5 text-xs ${STATUS_CLASSES[domainStatus(domain).tone]}`}
										>
											{domainStatus(domain).label}
										</span>
									</div>
									{domain.redirectTo ? (
										<p className="text-muted-foreground flex items-center gap-1 text-xs">
											<ArrowRight className="h-3 w-3 shrink-0" />
											<code className="rounded bg-muted px-1 py-0.5 break-all">
												{domain.redirectTo}
											</code>
										</p>
									) : (
										<p className="text-muted-foreground text-xs">
											Branch:{" "}
											<code className="rounded bg-muted px-1 py-0.5">
												{domain.branch}
											</code>
										</p>
									)}
								</div>
								<div className="flex items-center gap-2">
									{canManageDomains &&
										domain.tls &&
										domain.tls.state !== "synced" && (
											<Button
												variant="outline"
												size="sm"
												onClick={() => handleCheckDomain(domain.id)}
												disabled={checkDomainMutation.isPending}
												aria-label="Check DNS again"
											>
												<RefreshCw className="h-4 w-4" />
											</Button>
										)}
									{canManageDomains && (
										<Button
											variant="outline"
											size="sm"
											onClick={() => {
												setEditingDomain(domain);
												setEditRedirectTo(domain.redirectTo ?? "");
												setEditBranch(domain.branch ?? defaultBranch);
											}}
											aria-label={
												domain.redirectTo ? "Edit redirect" : "Edit branch"
											}
										>
											<Pencil className="h-4 w-4" />
										</Button>
									)}
									<Button
										variant="outline"
										size="sm"
										onClick={() => {
											setSelectedDomain(domain);
											setIsDialogOpen(true);
										}}
									>
										<Info className="h-4 w-4" />
									</Button>
									{canManageDomains && (
										<Button
											variant="destructive"
											size="sm"
											onClick={() => handleDeleteDomain(domain.id)}
											disabled={deleteDomainMutation.isPending}
										>
											<Trash2 className="h-4 w-4" />
										</Button>
									)}
								</div>
							</div>
							{!domain.verified && (
								<div className="border-t bg-muted/30 p-3">
									<div className="mb-2 flex items-start gap-2">
										<AlertCircle className="text-muted-foreground mt-0.5 h-4 w-4 shrink-0" />
										<div className="flex-1">
											<p className="text-sm font-medium">
												DNS Configuration Required
											</p>
											<p className="text-muted-foreground text-xs mt-0.5">
												Add this CNAME record to your DNS provider to verify
												your domain:
											</p>
											{domain.tls?.lastError && (
												<p className="mt-1 text-xs text-red-600 dark:text-red-400">
													{domain.tls.lastError}
												</p>
											)}
										</div>
									</div>
									<div className="mt-3 space-y-1.5 rounded-md bg-muted p-3 font-mono text-xs">
										<div className="flex gap-2">
											<span className="text-muted-foreground w-16 shrink-0 font-semibold">
												TYPE:
											</span>
											<span>CNAME</span>
										</div>
										<div className="flex gap-2">
											<span className="text-muted-foreground w-16 shrink-0 font-semibold">
												NAME:
											</span>
											<span className="break-all">{domain.domain}</span>
										</div>
										<div className="flex gap-2">
											<span className="text-muted-foreground w-16 shrink-0 font-semibold">
												VALUE:
											</span>
											<span className="break-all">{cnameTarget}</span>
										</div>
										<div className="flex gap-2">
											<span className="text-muted-foreground w-16 shrink-0 font-semibold">
												TTL:
											</span>
											<span>3600</span>
										</div>
									</div>
									{!domain.domain.startsWith("www.") && (
										<p className="text-muted-foreground mt-2 text-xs">
											This is a root domain. Not every DNS provider allows a
											CNAME at the root — if yours does not, use its ALIAS,
											ANAME or CNAME flattening option instead.
										</p>
									)}
									<p className="text-muted-foreground mt-2 text-xs">
										DNS propagation can take up to 48 hours. Your domain will be
										automatically verified once configured.
									</p>
								</div>
							)}
						</div>
					))}
				</div>
			)}

			{canManageDomains && (
				<form
					onSubmit={(e) => {
						e.preventDefault();
						void submitNewDomain();
					}}
					className="space-y-4 border-t pt-4"
				>
					<div className="space-y-2">
						<Label htmlFor="domain">Domain</Label>
						<Input
							id="domain"
							value={newDomain}
							onChange={(e) => {
								handleDomainChange(e.target.value);
								setPairSkipped(false);
							}}
							onPaste={(e) => {
								e.preventDefault();
								const pastedText = e.clipboardData.getData("text");
								handleDomainChange(pastedText);
								setPairSkipped(false);
							}}
							placeholder="example.com"
							className="font-mono"
							disabled={!isProPlan || isSubmitting}
						/>
						<p className="text-muted-foreground text-xs">
							Enter your domain without http:// or https://. Protocol will be
							removed automatically.
						</p>
					</div>

					<div className="space-y-2">
						<Label>What should this domain do?</Label>
						<RadioGroup
							value={mode}
							onValueChange={(value) => {
								setMode(value as "serve" | "redirect");
							}}
							disabled={!isProPlan || isSubmitting}
							className="gap-2"
						>
							<div className="flex items-center gap-2">
								<RadioGroupItem value="serve" id="mode-serve" />
								<Label htmlFor="mode-serve" className="font-normal">
									Serve a branch of this project
								</Label>
							</div>
							<div className="flex items-center gap-2">
								<RadioGroupItem value="redirect" id="mode-redirect" />
								<Label htmlFor="mode-redirect" className="font-normal">
									Redirect to another domain or URL
								</Label>
							</div>
						</RadioGroup>
					</div>

					{mode === "serve" ? (
						<div className="space-y-2">
							<Label htmlFor="branch">Branch</Label>
							<Input
								id="branch"
								value={newBranch}
								onChange={(e) => {
									setNewBranch(e.target.value);
								}}
								placeholder={defaultBranch}
								disabled={!isProPlan || isSubmitting}
							/>
							<p className="text-muted-foreground text-xs">
								The branch that will be deployed to this domain. Defaults to the
								repository's default branch ({defaultBranch}).
							</p>
							{newBranchDuplicates.length > 0 && (
								<p className="text-xs text-yellow-700 dark:text-yellow-500">
									{formatDuplicateDomains(newBranchDuplicates)} already{" "}
									{newBranchDuplicates.length === 1 ? "serves" : "serve"} this
									branch. Adding this domain will serve the same deployment from
									both.
								</p>
							)}
						</div>
					) : (
						<div className="space-y-2">
							<Label htmlFor="redirectTo">Redirect to</Label>
							<Input
								id="redirectTo"
								value={newRedirectTo}
								onChange={(e) => {
									setNewRedirectTo(e.target.value);
								}}
								placeholder="example.com"
								className="font-mono"
								disabled={!isProPlan || isSubmitting}
							/>
							<p className="text-muted-foreground text-xs">
								Visitors are permanently redirected here. The path and query
								string are preserved, and https:// is assumed if you omit it.
							</p>
						</div>
					)}

					<Button
						type="submit"
						disabled={!isProPlan || isSubmitting}
						className="w-full"
					>
						<Plus className="mr-2 h-4 w-4" />
						{isSubmitting ? "Adding..." : "Add Custom Domain"}
					</Button>
				</form>
			)}

			<Dialog
				open={pairChoice !== null}
				onOpenChange={(open) => {
					if (!open) {
						setPairChoice(null);
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Set up www as well?</DialogTitle>
						<DialogDescription>
							Most sites serve one of these and permanently redirect the other.
							Choose which one visitors should end up on.
						</DialogDescription>
					</DialogHeader>

					{pairChoice && (
						<RadioGroup
							value={pairPrimary}
							onValueChange={(value) => {
								setPairPrimary(value as PairPrimary);
							}}
							className="gap-3"
						>
							<div className="flex items-start gap-2">
								<RadioGroupItem value="apex" id="pair-apex" className="mt-1" />
								<Label htmlFor="pair-apex" className="font-normal">
									Serve{" "}
									<code className="rounded bg-muted px-1 py-0.5">
										{pairChoice.apex}
									</code>{" "}
									and redirect{" "}
									<code className="rounded bg-muted px-1 py-0.5">
										{pairChoice.www}
									</code>{" "}
									to it
								</Label>
							</div>
							<div className="flex items-start gap-2">
								<RadioGroupItem value="www" id="pair-www" className="mt-1" />
								<Label htmlFor="pair-www" className="font-normal">
									Serve{" "}
									<code className="rounded bg-muted px-1 py-0.5">
										{pairChoice.www}
									</code>{" "}
									and redirect{" "}
									<code className="rounded bg-muted px-1 py-0.5">
										{pairChoice.apex}
									</code>{" "}
									to it
								</Label>
							</div>
						</RadioGroup>
					)}

					{servingDomain && redirectingDomain && (
						<Alert>
							<AlertCircle className="h-4 w-4" />
							<AlertTitle>Both domains need DNS records</AlertTitle>
							<AlertDescription>
								Point {servingDomain} and {redirectingDomain} at {cnameTarget}.
								Certificates are issued automatically once they resolve.
							</AlertDescription>
						</Alert>
					)}

					<DialogFooter>
						<Button
							variant="outline"
							onClick={handleSkipPair}
							disabled={isSubmitting}
						>
							Just add {newDomain}
						</Button>
						<Button onClick={handleCreatePair} disabled={isSubmitting}>
							{createPairMutation.isPending ? "Adding..." : "Add both"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog
				open={duplicateBranchPrompt !== null}
				onOpenChange={(open) => {
					if (!open) {
						setDuplicateBranchPrompt(null);
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>This branch already has a custom domain</DialogTitle>
						<DialogDescription>
							{formatDuplicateDomains(promptedDuplicates)} already{" "}
							{promptedDuplicates.length === 1 ? "serves" : "serve"} the{" "}
							<code className="rounded bg-muted px-1 py-0.5">
								{duplicateBranchPrompt}
							</code>{" "}
							branch of this project. Adding {newDomain} would be a duplicate:
							both domains will serve the same deployment.
						</DialogDescription>
					</DialogHeader>

					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => {
								setDuplicateBranchPrompt(null);
							}}
							disabled={isSubmitting}
						>
							Cancel
						</Button>
						<Button
							onClick={() => {
								setDuplicateBranchPrompt(null);
								void submitNewDomain(true);
							}}
							disabled={isSubmitting}
						>
							Still Add Anyway
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog
				open={editingDomain !== null}
				onOpenChange={(open) => {
					if (!open) {
						setEditingDomain(null);
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{isEditingRedirect ? "Edit redirect" : "Edit branch"}
						</DialogTitle>
						<DialogDescription>
							{isEditingRedirect
								? `Where should ${editingDomain?.domain} send visitors?`
								: `Which branch should ${editingDomain?.domain} serve?`}
						</DialogDescription>
					</DialogHeader>

					{isEditingRedirect ? (
						<div className="space-y-2">
							<Label htmlFor="editRedirectTo">Redirect to</Label>
							<Input
								id="editRedirectTo"
								value={editRedirectTo}
								onChange={(e) => {
									setEditRedirectTo(e.target.value);
								}}
								placeholder="example.com"
								className="font-mono"
								disabled={updateDomainMutation.isPending}
							/>
						</div>
					) : (
						<div className="space-y-2">
							<Label htmlFor="editBranch">Branch</Label>
							<Input
								id="editBranch"
								value={editBranch}
								onChange={(e) => {
									setEditBranch(e.target.value);
								}}
								placeholder={defaultBranch}
								disabled={updateDomainMutation.isPending}
							/>
						</div>
					)}

					{editBranchDuplicates.length > 0 && (
						<Alert>
							<AlertCircle className="h-4 w-4" />
							<AlertTitle>This branch already has a custom domain</AlertTitle>
							<AlertDescription>
								{formatDuplicateDomains(editBranchDuplicates)} already{" "}
								{editBranchDuplicates.length === 1 ? "serves" : "serve"}{" "}
								{editBranch.trim()}. Saving this would be a duplicate: both
								domains will serve the same deployment.
							</AlertDescription>
						</Alert>
					)}

					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => {
								setEditingDomain(null);
							}}
						>
							Cancel
						</Button>
						<Button
							onClick={handleSaveEdit}
							disabled={updateDomainMutation.isPending}
						>
							{updateDomainMutation.isPending
								? "Saving..."
								: editBranchDuplicates.length > 0
									? "Still Edit Anyway"
									: "Save"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
				<DialogContent className="max-w-2xl!">
					<DialogHeader>
						<DialogTitle>DNS Configuration</DialogTitle>
						<DialogDescription>
							Configure your DNS settings to point to your deployment
						</DialogDescription>
					</DialogHeader>

					{selectedDomain && (
						<div className="space-y-4">
							<Alert>
								<AlertCircle className="h-4 w-4" />
								<AlertTitle>DNS Records</AlertTitle>
								<AlertDescription>
									Add the following CNAME record to your DNS provider to point
									your domain to Ploy.
								</AlertDescription>
							</Alert>

							<div className="space-y-2">
								<div className="grid grid-cols-4 gap-4 rounded-lg bg-muted p-4 font-mono text-sm">
									<div>
										<p className="text-muted-foreground mb-1 text-xs font-semibold">
											TYPE
										</p>
										<p>CNAME</p>
									</div>
									<div>
										<p className="text-muted-foreground mb-1 text-xs font-semibold">
											NAME
										</p>
										<p className="break-all">{selectedDomain.domain}</p>
									</div>
									<div>
										<p className="text-muted-foreground mb-1 text-xs font-semibold">
											VALUE
										</p>
										<p className="break-all">{cnameTarget}</p>
									</div>
									<div>
										<p className="text-muted-foreground mb-1 text-xs font-semibold">
											TTL
										</p>
										<p>3600</p>
									</div>
								</div>
							</div>

							{selectedDomain.redirectTo && (
								<Alert>
									<ArrowRight className="h-4 w-4" />
									<AlertTitle>This domain redirects</AlertTitle>
									<AlertDescription>
										Requests are permanently redirected to{" "}
										{selectedDomain.redirectTo}, preserving the path and query
										string. It still needs the DNS record above so Ploy can
										answer for it and issue a certificate.
									</AlertDescription>
								</Alert>
							)}

							{!selectedDomain.domain.startsWith("www.") && (
								<Alert>
									<AlertCircle className="h-4 w-4" />
									<AlertTitle>Root domain</AlertTitle>
									<AlertDescription>
										Not every DNS provider allows a CNAME at the root of a
										domain. If yours does not, use its ALIAS, ANAME or CNAME
										flattening option pointing at the same value.
									</AlertDescription>
								</Alert>
							)}

							<div className="space-y-2">
								<h4 className="text-sm font-semibold">Instructions</h4>
								<ol className="text-muted-foreground list-decimal space-y-1 pl-5 text-sm">
									<li>
										Log in to your DNS provider (e.g., Cloudflare, Namecheap)
									</li>
									<li>Navigate to your domain's DNS settings</li>
									<li>Add a new CNAME record with the values shown above</li>
									<li>Wait for DNS propagation (can take up to 48 hours)</li>
									<li>
										Your domain will be automatically verified once the DNS
										changes propagate
									</li>
								</ol>
							</div>

							{!selectedDomain.verified && (
								<Alert>
									<AlertCircle className="h-4 w-4" />
									<AlertTitle>Verification Pending</AlertTitle>
									<AlertDescription>
										Your domain is not yet verified. Please ensure the DNS
										records are properly configured and wait for propagation.
									</AlertDescription>
								</Alert>
							)}
						</div>
					)}

					<DialogFooter>
						<Button
							onClick={() => {
								setIsDialogOpen(false);
							}}
						>
							Close
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
