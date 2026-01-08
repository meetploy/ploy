"use client";

import {
	CreditCard,
	Check,
	Loader2,
	HardDrive,
	Activity,
	FileText,
	Database,
} from "lucide-react";

import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Skeleton } from "@/lib/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

const PRO_FEATURES = [
	"Custom domains",
	"Unlimited deployments",
	"Priority support",
	"Advanced analytics",
	"Team collaboration",
];

function formatBytes(bytes: number): string {
	if (bytes === 0) {
		return "0 B";
	}
	const k = 1024;
	const sizes = ["B", "KB", "MB", "GB", "TB"];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

function formatNumber(num: number): string {
	return num.toLocaleString();
}

function formatCurrency(amount: string): string {
	const num = parseFloat(amount);
	return `$${num.toFixed(2)}`;
}

function getStatusBadgeVariant(
	status: string,
): "default" | "secondary" | "destructive" | "outline" {
	switch (status) {
		case "paid":
			return "default";
		case "created":
		case "pending":
			return "secondary";
		case "failed":
			return "destructive";
		default:
			return "outline";
	}
}

export default function BillingPage() {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();

	const isPro = selectedOrganization?.plan === "pro";
	const isFree = selectedOrganization?.plan === "free";

	const checkoutMutation = api.useMutation("post", "/billing/{orgId}/checkout");
	const portalMutation = api.useMutation("post", "/billing/{orgId}/portal");

	const { data: usageData, isLoading: usageLoading } = api.useQuery(
		"get",
		"/billing/{orgId}/usage",
		{
			params: {
				path: {
					orgId: selectedOrganization?.id || "",
				},
			},
		},
		{
			enabled: !!selectedOrganization?.id && isPro,
			refetchInterval: 30000,
		},
	);

	const handleCheckout = async () => {
		if (!selectedOrganization?.id) {
			return;
		}

		const baseUrl = window.location.origin;
		const currentPath = window.location.pathname;
		const successUrl = `${baseUrl}${currentPath}?success=true`;
		const cancelUrl = `${baseUrl}${currentPath}?canceled=true`;

		try {
			const data = await checkoutMutation.mutateAsync({
				params: {
					path: {
						orgId: selectedOrganization.id,
					},
				},
				body: {
					successUrl,
					cancelUrl,
				},
			});

			if (data?.url) {
				window.location.href = data.url;
			}
		} catch (error) {
			console.error("Failed to create checkout session:", error);
		}
	};

	const handleManageSubscription = async () => {
		if (!selectedOrganization?.id) {
			return;
		}

		const baseUrl = window.location.origin;
		const currentPath = window.location.pathname;
		const returnUrl = `${baseUrl}${currentPath}`;

		try {
			const data = await portalMutation.mutateAsync({
				params: {
					path: {
						orgId: selectedOrganization.id,
					},
				},
				body: {
					returnUrl,
				},
			});

			if (data?.url) {
				window.location.href = data.url;
			}
		} catch (error) {
			console.error("Failed to create portal session:", error);
		}
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">Billing</h1>
						<p className="text-sm text-muted-foreground mt-1">
							Manage your subscription and billing
						</p>
					</div>
				</div>

				<div className="grid gap-6 md:grid-cols-2">
					<Card>
						<CardHeader>
							<div className="flex items-center justify-between">
								<div>
									<CardTitle>Current Plan</CardTitle>
									<CardDescription className="mt-1">
										Your current subscription status
									</CardDescription>
								</div>
								<div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
									<CreditCard className="h-6 w-6 text-primary" />
								</div>
							</div>
						</CardHeader>
						<CardContent>
							<div className="space-y-4">
								<div>
									<p className="text-sm text-muted-foreground">Plan</p>
									<p className="text-2xl font-bold capitalize mt-1">
										{selectedOrganization?.plan || "Free"}
									</p>
								</div>
								{isPro && (
									<Button
										onClick={handleManageSubscription}
										variant="outline"
										className="w-full"
										disabled={portalMutation.isPending}
									>
										{portalMutation.isPending && (
											<Loader2 className="mr-2 h-4 w-4 animate-spin" />
										)}
										Manage Subscription
									</Button>
								)}
							</div>
						</CardContent>
					</Card>

					{isFree && (
						<Card className="border-primary/50">
							<CardHeader>
								<CardTitle>Upgrade to Pro</CardTitle>
								<CardDescription className="mt-1">
									Unlock advanced features for your organization
								</CardDescription>
							</CardHeader>
							<CardContent>
								<div className="space-y-4">
									<div>
										<p className="text-3xl font-bold">$10</p>
										<p className="text-sm text-muted-foreground">per month</p>
									</div>
									<ul className="space-y-2">
										{PRO_FEATURES.map((feature) => (
											<li key={feature} className="flex items-center gap-2">
												<Check className="h-4 w-4 text-primary" />
												<span className="text-sm">{feature}</span>
											</li>
										))}
									</ul>
									<Button
										onClick={handleCheckout}
										className="w-full"
										disabled={checkoutMutation.isPending}
									>
										{checkoutMutation.isPending && (
											<Loader2 className="mr-2 h-4 w-4 animate-spin" />
										)}
										Upgrade to Pro
									</Button>
								</div>
							</CardContent>
						</Card>
					)}
				</div>

				{isPro && (
					<>
						<h2 className="text-xl font-semibold mt-8">Current Usage</h2>
						<p className="text-sm text-muted-foreground">
							Accrued costs for the current billing period
						</p>

						{usageLoading ? (
							<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
								{[...Array(4)].map((_, i) => (
									<Card key={i}>
										<CardHeader className="pb-2">
											<Skeleton className="h-4 w-24" />
										</CardHeader>
										<CardContent>
											<Skeleton className="h-8 w-32 mb-2" />
											<Skeleton className="h-4 w-20" />
										</CardContent>
									</Card>
								))}
							</div>
						) : usageData ? (
							<>
								<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
									<Card>
										<CardHeader className="flex flex-row items-center justify-between pb-2">
											<CardTitle className="text-sm font-medium">
												Storage
											</CardTitle>
											<HardDrive className="h-4 w-4 text-muted-foreground" />
										</CardHeader>
										<CardContent>
											<div className="text-2xl font-bold">
												{formatBytes(usageData.storage.bytes)}
											</div>
											<p className="text-xs text-muted-foreground">
												{formatCurrency(usageData.storage.costUsd)} accrued
											</p>
										</CardContent>
									</Card>

									<Card>
										<CardHeader className="flex flex-row items-center justify-between pb-2">
											<CardTitle className="text-sm font-medium">
												Request Logs
											</CardTitle>
											<Activity className="h-4 w-4 text-muted-foreground" />
										</CardHeader>
										<CardContent>
											<div className="text-2xl font-bold">
												{formatNumber(usageData.requestLogs.count)}
											</div>
											<p className="text-xs text-muted-foreground">
												{formatCurrency(usageData.requestLogs.costUsd)} accrued
											</p>
										</CardContent>
									</Card>

									<Card>
										<CardHeader className="flex flex-row items-center justify-between pb-2">
											<CardTitle className="text-sm font-medium">
												Live Logs
											</CardTitle>
											<FileText className="h-4 w-4 text-muted-foreground" />
										</CardHeader>
										<CardContent>
											<div className="text-2xl font-bold">
												{formatNumber(usageData.liveLogs.count)}
											</div>
											<p className="text-xs text-muted-foreground">
												{formatCurrency(usageData.liveLogs.costUsd)} accrued
											</p>
										</CardContent>
									</Card>

									<Card>
										<CardHeader className="flex flex-row items-center justify-between pb-2">
											<CardTitle className="text-sm font-medium">
												D1 Database
											</CardTitle>
											<Database className="h-4 w-4 text-muted-foreground" />
										</CardHeader>
										<CardContent>
											<div className="text-2xl font-bold">
												{formatNumber(
													usageData.d1.rowsRead + usageData.d1.rowsWritten,
												)}
											</div>
											<p className="text-xs text-muted-foreground">
												{formatNumber(usageData.d1.rowsRead)} reads,{" "}
												{formatNumber(usageData.d1.rowsWritten)} writes
											</p>
											<p className="text-xs text-muted-foreground">
												{formatCurrency(usageData.d1.costUsd)} accrued
											</p>
										</CardContent>
									</Card>
								</div>

								<Card className="mt-4">
									<CardHeader>
										<CardTitle className="text-lg">
											Total Accrued This Period
										</CardTitle>
										<CardDescription>
											{new Date(
												usageData.currentPeriod.start,
											).toLocaleDateString()}{" "}
											-{" "}
											{new Date(
												usageData.currentPeriod.end,
											).toLocaleDateString()}
										</CardDescription>
									</CardHeader>
									<CardContent>
										<div className="text-3xl font-bold">
											{formatCurrency(usageData.totalCostUsd)}
										</div>
										<p className="text-sm text-muted-foreground mt-1">
											Will be charged on the 1st of next month
										</p>
									</CardContent>
								</Card>

								{usageData.billingHistory.length > 0 && (
									<>
										<h2 className="text-xl font-semibold mt-8">
											Billing History
										</h2>
										<Card>
											<Table>
												<TableHeader>
													<TableRow>
														<TableHead>Period</TableHead>
														<TableHead>Amount</TableHead>
														<TableHead>Status</TableHead>
													</TableRow>
												</TableHeader>
												<TableBody>
													{usageData.billingHistory.map((invoice) => (
														<TableRow key={invoice.id}>
															<TableCell className="font-medium">
																{invoice.period}
															</TableCell>
															<TableCell>
																{formatCurrency(invoice.totalAmount)}
															</TableCell>
															<TableCell>
																<Badge
																	variant={getStatusBadgeVariant(
																		invoice.status,
																	)}
																>
																	{invoice.status}
																</Badge>
															</TableCell>
														</TableRow>
													))}
												</TableBody>
											</Table>
										</Card>
									</>
								)}
							</>
						) : null}
					</>
				)}
			</div>
		</div>
	);
}
