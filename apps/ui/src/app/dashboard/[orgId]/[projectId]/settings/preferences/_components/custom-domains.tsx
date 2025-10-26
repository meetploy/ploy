"use client";

import { Trash2, Plus, Info, AlertCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { ProPlanRequiredCard } from "@/components/shared/pro-plan-required-card";
import { Alert, AlertDescription, AlertTitle } from "@/lib/components/alert";
import { Button } from "@/lib/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/lib/components/dialog";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";
import { useApi } from "@/lib/fetch-client";

interface CustomDomain {
	id: string;
	createdAt: string;
	updatedAt: string;
	projectId: string;
	domain: string;
	branch: string;
	verified: boolean;
	verifiedAt: string | null;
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
	const [domains, setDomains] = useState<CustomDomain[]>(initialDomains);
	const [newDomain, setNewDomain] = useState("");
	const [newBranch, setNewBranch] = useState(defaultBranch);
	const [isDialogOpen, setIsDialogOpen] = useState(false);
	const [selectedDomain, setSelectedDomain] = useState<CustomDomain | null>(
		null,
	);

	const api = useApi();
	const createDomainMutation = api.useMutation(
		"post",
		"/custom-domains/{projectId}",
	);
	const deleteDomainMutation = api.useMutation(
		"delete",
		"/custom-domains/{projectId}/{domainId}",
	);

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

	const handleAddDomain = async (e: React.FormEvent) => {
		e.preventDefault();

		if (!newDomain.trim()) {
			toast.error("Domain cannot be empty");
			return;
		}

		if (!validateDomain(newDomain)) {
			return;
		}

		try {
			const response = await createDomainMutation.mutateAsync({
				params: {
					path: {
						projectId,
					},
				},
				body: {
					domain: newDomain.toLowerCase(),
					branch: newBranch,
				},
			});

			const newDomainData = response.domain;
			if (newDomainData) {
				setDomains([...domains, newDomainData]);
				setSelectedDomain(newDomainData);
				setNewDomain("");
				setNewBranch(defaultBranch);
				toast.success("Custom domain added successfully");
			}
		} catch (error) {
			toast.error(
				error instanceof Error ? error.message : "Failed to add custom domain",
			);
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

			setDomains(domains.filter((d) => d.id !== domainId));
			if (selectedDomain?.id === domainId) {
				setSelectedDomain(null);
			}
			toast.success("Custom domain deleted successfully");
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to delete custom domain",
			);
		}
	};

	const isProPlan = organizationPlan === "pro";

	return (
		<div className="space-y-4">
			{!isProPlan && (
				<ProPlanRequiredCard
					orgId={orgId}
					feature="Custom domains"
					description="Custom domains are available on the Pro plan. Upgrade your organization to add custom domains to your projects."
				/>
			)}

			{domains.length === 0 ? (
				<p className="text-muted-foreground text-sm">
					No custom domains configured. Add one to get started.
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
										{domain.verified ? (
											<span className="rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-700 dark:bg-green-900 dark:text-green-300">
												Verified
											</span>
										) : (
											<span className="rounded-full bg-yellow-100 px-2 py-0.5 text-xs text-yellow-700 dark:bg-yellow-900 dark:text-yellow-300">
												Pending
											</span>
										)}
									</div>
									<p className="text-muted-foreground text-xs">
										Branch:{" "}
										<code className="rounded bg-muted px-1 py-0.5">
											{domain.branch}
										</code>
									</p>
								</div>
								<div className="flex items-center gap-2">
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
									<Button
										variant="destructive"
										size="sm"
										onClick={() => handleDeleteDomain(domain.id)}
										disabled={deleteDomainMutation.isPending}
									>
										<Trash2 className="h-4 w-4" />
									</Button>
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
											<span className="break-all">{customDomainTarget}</span>
										</div>
										<div className="flex gap-2">
											<span className="text-muted-foreground w-16 shrink-0 font-semibold">
												TTL:
											</span>
											<span>3600</span>
										</div>
									</div>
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

			<form onSubmit={handleAddDomain} className="space-y-4 border-t pt-4">
				<div className="space-y-2">
					<Label htmlFor="domain">Domain</Label>
					<Input
						id="domain"
						value={newDomain}
						onChange={(e) => handleDomainChange(e.target.value)}
						onPaste={(e) => {
							e.preventDefault();
							const pastedText = e.clipboardData.getData("text");
							handleDomainChange(pastedText);
						}}
						placeholder="example.com"
						className="font-mono"
						disabled={!isProPlan || createDomainMutation.isPending}
					/>
					<p className="text-muted-foreground text-xs">
						Enter your domain without http:// or https://. Protocol will be
						removed automatically.
					</p>
				</div>

				<div className="space-y-2">
					<Label htmlFor="branch">Branch</Label>
					<Input
						id="branch"
						value={newBranch}
						onChange={(e) => setNewBranch(e.target.value)}
						placeholder={defaultBranch}
						disabled={!isProPlan || createDomainMutation.isPending}
					/>
					<p className="text-muted-foreground text-xs">
						The branch that will be deployed to this domain. Defaults to the
						repository's default branch ({defaultBranch}).
					</p>
				</div>

				<Button
					type="submit"
					disabled={!isProPlan || createDomainMutation.isPending}
					className="w-full"
				>
					<Plus className="mr-2 h-4 w-4" />
					{createDomainMutation.isPending ? "Adding..." : "Add Custom Domain"}
				</Button>
			</form>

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
										<p className="break-all">{customDomainTarget}</p>
									</div>
									<div>
										<p className="text-muted-foreground mb-1 text-xs font-semibold">
											TTL
										</p>
										<p>3600</p>
									</div>
								</div>
							</div>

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
						<Button onClick={() => setIsDialogOpen(false)}>Close</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
