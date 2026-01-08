import { Decimal } from "decimal.js";
import Stripe from "stripe";

import {
	calculateD1Cost,
	calculateLiveLogCost,
	calculateRequestLogCost,
	calculateStorageCost,
} from "@/config/pricing.js";

import {
	BillingInvoiceStatus,
	DeploymentStatus,
	LiveLogKind,
	OrganizationPlan,
} from "@meetploy/db";
import { db, eq, inArray, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { OrganizationBillingResult } from "@/jobs/types.js";

let stripeInstance: Stripe | null = null;

function getStripe(): Stripe {
	const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
	if (!STRIPE_SECRET_KEY) {
		throw new Error("STRIPE_SECRET_KEY is not set");
	}
	if (!stripeInstance) {
		stripeInstance = new Stripe(STRIPE_SECRET_KEY, {
			apiVersion: "2025-04-30.basil",
		});
	}
	return stripeInstance;
}

export async function getProOrganizationsWithStripe(): Promise<
	Array<{ id: string; stripeCustomerId: string; name: string }>
> {
	const orgs = await db.query.organization.findMany({
		where: {
			plan: { eq: OrganizationPlan.PRO },
			stripeCustomerId: { isNotNull: true },
		},
		columns: {
			id: true,
			stripeCustomerId: true,
			name: true,
		},
	});

	return orgs.filter((org) => org.stripeCustomerId !== null) as Array<{
		id: string;
		stripeCustomerId: string;
		name: string;
	}>;
}

export async function hasExistingInvoiceForPeriod(
	organizationId: string,
	billingPeriodStart: Date,
): Promise<boolean> {
	const existing = await db.query.billingInvoice.findFirst({
		where: {
			organizationId: { eq: organizationId },
			billingPeriodStart: { eq: billingPeriodStart },
		},
	});

	return existing !== null;
}

export async function calculateOrganizationStorageBytes(
	organizationId: string,
): Promise<number> {
	const projects = await db.query.project.findMany({
		where: {
			organizationId: { eq: organizationId },
		},
		columns: {
			id: true,
		},
	});

	const projectIds = projects.map((p) => p.id);
	if (projectIds.length === 0) {
		return 0;
	}

	const deployments = await db.query.deployment.findMany({
		where: {
			projectId: { in: projectIds },
			status: { eq: DeploymentStatus.SUCCESS },
			uploadDirSize: { isNotNull: true },
		},
		columns: {
			projectId: true,
			branch: true,
			uploadDirSize: true,
			createdAt: true,
		},
		orderBy: {
			createdAt: "desc",
		},
	});

	// Keep only the latest deployment per project-branch
	const latestByProjectBranch = new Map<string, number>();
	for (const dep of deployments) {
		const key = `${dep.projectId}:${dep.branch}`;
		if (!latestByProjectBranch.has(key) && dep.uploadDirSize) {
			latestByProjectBranch.set(key, dep.uploadDirSize);
		}
	}

	let totalBytes = 0;
	for (const bytes of latestByProjectBranch.values()) {
		totalBytes += bytes;
	}

	return totalBytes;
}

export async function getUnprocessedRequestLogs(
	organizationId: string,
	billingPeriodStart: Date,
	billingPeriodEnd: Date,
): Promise<Array<{ id: string; cpuTime: number | null }>> {
	const projects = await db.query.project.findMany({
		where: { organizationId: { eq: organizationId } },
		columns: { id: true },
	});

	const projectIds = projects.map((p) => p.id);
	if (projectIds.length === 0) {
		return [];
	}

	const deployments = await db.query.deployment.findMany({
		where: { projectId: { in: projectIds } },
		columns: { id: true },
	});

	const deploymentIds = deployments.map((d) => d.id);
	if (deploymentIds.length === 0) {
		return [];
	}

	return await db.query.requestLog.findMany({
		where: {
			deploymentId: { in: deploymentIds },
			processedAt: { isNull: true },
			createdAt: {
				gte: billingPeriodStart,
				lt: billingPeriodEnd,
			},
		},
		columns: {
			id: true,
			cpuTime: true,
		},
	});
}

export async function getUnprocessedLiveLogs(
	organizationId: string,
	billingPeriodStart: Date,
	billingPeriodEnd: Date,
): Promise<Array<{ id: string; price: string | null; kind: string }>> {
	const projects = await db.query.project.findMany({
		where: { organizationId: { eq: organizationId } },
		columns: { id: true },
	});

	const projectIds = projects.map((p) => p.id);
	if (projectIds.length === 0) {
		return [];
	}

	const deployments = await db.query.deployment.findMany({
		where: { projectId: { in: projectIds } },
		columns: { id: true },
	});

	const deploymentIds = deployments.map((d) => d.id);
	if (deploymentIds.length === 0) {
		return [];
	}

	return await db.query.liveLog.findMany({
		where: {
			deploymentId: { in: deploymentIds },
			processedAt: { isNull: true },
			createdAt: {
				gte: billingPeriodStart,
				lt: billingPeriodEnd,
			},
		},
		columns: {
			id: true,
			price: true,
			kind: true,
		},
	});
}

export async function getUnprocessedD1Usage(
	organizationId: string,
	billingPeriodStart: Date,
	billingPeriodEnd: Date,
): Promise<
	Array<{
		id: string;
		rowsRead: number;
		rowsWritten: number;
		price: string | null;
	}>
> {
	return await db.query.d1UsageLog.findMany({
		where: {
			organizationId: { eq: organizationId },
			processedAt: { isNull: true },
			createdAt: {
				gte: billingPeriodStart,
				lt: billingPeriodEnd,
			},
		},
		columns: {
			id: true,
			rowsRead: true,
			rowsWritten: true,
			price: true,
		},
	});
}

export async function createStripeInvoice(
	stripeCustomerId: string,
	organizationId: string,
	billingData: {
		storageBytes: number;
		storageAmount: Decimal;
		requestLogsCount: number;
		requestLogsAmount: Decimal;
		liveLogsCount: number;
		liveLogsAmount: Decimal;
		d1RowsRead: number;
		d1RowsWritten: number;
		d1Amount: Decimal;
		totalAmount: Decimal;
	},
	billingPeriodStart: Date,
): Promise<string> {
	const stripe = getStripe();
	const periodLabel = billingPeriodStart.toISOString().slice(0, 7); // YYYY-MM
	const bytesPerGb = 1024 * 1024 * 1024;

	// Create invoice items
	if (billingData.storageAmount.greaterThan(0)) {
		const storageGB = new Decimal(billingData.storageBytes)
			.div(bytesPerGb)
			.toFixed(2);
		await stripe.invoiceItems.create({
			customer: stripeCustomerId,
			amount: billingData.storageAmount.mul(100).round().toNumber(),
			currency: "usd",
			description: `Storage (${storageGB} GB) - ${periodLabel}`,
		});
	}

	if (billingData.requestLogsAmount.greaterThan(0)) {
		await stripe.invoiceItems.create({
			customer: stripeCustomerId,
			amount: billingData.requestLogsAmount.mul(100).round().toNumber(),
			currency: "usd",
			description: `Request Logs (${billingData.requestLogsCount.toLocaleString()} requests) - ${periodLabel}`,
		});
	}

	if (billingData.liveLogsAmount.greaterThan(0)) {
		await stripe.invoiceItems.create({
			customer: stripeCustomerId,
			amount: billingData.liveLogsAmount.mul(100).round().toNumber(),
			currency: "usd",
			description: `Live Logs (${billingData.liveLogsCount.toLocaleString()} logs) - ${periodLabel}`,
		});
	}

	if (billingData.d1Amount.greaterThan(0)) {
		await stripe.invoiceItems.create({
			customer: stripeCustomerId,
			amount: billingData.d1Amount.mul(100).round().toNumber(),
			currency: "usd",
			description: `D1 Database (${billingData.d1RowsRead.toLocaleString()} reads, ${billingData.d1RowsWritten.toLocaleString()} writes) - ${periodLabel}`,
		});
	}

	// Create and finalize the invoice
	const invoice = await stripe.invoices.create({
		customer: stripeCustomerId,
		auto_advance: true,
		collection_method: "charge_automatically",
		metadata: {
			organizationId,
			billingPeriod: periodLabel,
		},
	});

	if (!invoice.id) {
		throw new Error("Failed to create Stripe invoice: no invoice ID returned");
	}

	await stripe.invoices.finalizeInvoice(invoice.id);

	return invoice.id;
}

export async function markLogsAsProcessed(
	requestLogIds: string[],
	liveLogIds: string[],
	d1LogIds: string[],
): Promise<void> {
	const now = new Date();

	await db.transaction(async (tx) => {
		if (requestLogIds.length > 0) {
			await tx
				.update(tables.requestLog)
				.set({ processedAt: now })
				.where(inArray(tables.requestLog.id, requestLogIds));
		}

		if (liveLogIds.length > 0) {
			await tx
				.update(tables.liveLog)
				.set({ processedAt: now })
				.where(inArray(tables.liveLog.id, liveLogIds));
		}

		if (d1LogIds.length > 0) {
			await tx
				.update(tables.d1UsageLog)
				.set({ processedAt: now })
				.where(inArray(tables.d1UsageLog.id, d1LogIds));
		}
	});
}

export async function processOrganizationMonthlyBilling(
	organizationId: string,
	stripeCustomerId: string,
	billingPeriodStart: Date,
	billingPeriodEnd: Date,
): Promise<OrganizationBillingResult> {
	try {
		// Check for existing invoice
		if (await hasExistingInvoiceForPeriod(organizationId, billingPeriodStart)) {
			logger.info("Invoice already exists for billing period", {
				organizationId,
				billingPeriodStart: billingPeriodStart.toISOString(),
			});
			return {
				success: true,
				storageBytes: 0,
				storageAmount: "0",
				requestLogsCount: 0,
				requestLogsAmount: "0",
				liveLogsCount: 0,
				liveLogsAmount: "0",
				d1RowsRead: 0,
				d1RowsWritten: 0,
				d1Amount: "0",
				totalAmount: "0",
			};
		}

		// Calculate storage
		const storageBytes =
			await calculateOrganizationStorageBytes(organizationId);
		const storageAmount = calculateStorageCost(storageBytes);

		// Get unprocessed logs
		const requestLogs = await getUnprocessedRequestLogs(
			organizationId,
			billingPeriodStart,
			billingPeriodEnd,
		);
		const liveLogs = await getUnprocessedLiveLogs(
			organizationId,
			billingPeriodStart,
			billingPeriodEnd,
		);
		const d1Usage = await getUnprocessedD1Usage(
			organizationId,
			billingPeriodStart,
			billingPeriodEnd,
		);

		// Calculate costs
		let requestLogsAmount = new Decimal(0);
		for (const log of requestLogs) {
			requestLogsAmount = requestLogsAmount.plus(
				calculateRequestLogCost(log.cpuTime ?? 0),
			);
		}

		let liveLogsAmount = new Decimal(0);
		const standardLiveLogs = liveLogs.filter(
			(log) => log.kind !== LiveLogKind.AI,
		);
		for (const _log of standardLiveLogs) {
			liveLogsAmount = liveLogsAmount.plus(calculateLiveLogCost());
		}

		let d1Amount = new Decimal(0);
		let totalD1RowsRead = 0;
		let totalD1RowsWritten = 0;
		for (const log of d1Usage) {
			totalD1RowsRead += log.rowsRead;
			totalD1RowsWritten += log.rowsWritten;
			if (log.price) {
				d1Amount = d1Amount.plus(new Decimal(log.price));
			} else {
				d1Amount = d1Amount.plus(
					calculateD1Cost(log.rowsRead, log.rowsWritten),
				);
			}
		}

		const totalAmount = storageAmount
			.plus(requestLogsAmount)
			.plus(liveLogsAmount)
			.plus(d1Amount);

		// Create billing invoice record
		const [billingInvoice] = await db
			.insert(tables.billingInvoice)
			.values({
				organizationId,
				billingPeriodStart,
				billingPeriodEnd,
				status: BillingInvoiceStatus.PENDING,
				storageBytes,
				storageAmount: storageAmount.toString(),
				requestLogsCount: requestLogs.length,
				requestLogsAmount: requestLogsAmount.toString(),
				liveLogsCount: standardLiveLogs.length,
				liveLogsAmount: liveLogsAmount.toString(),
				d1RowsRead: totalD1RowsRead,
				d1RowsWritten: totalD1RowsWritten,
				d1Amount: d1Amount.toString(),
				totalAmount: totalAmount.toString(),
			})
			.returning();

		// Only create Stripe invoice if there's a charge
		let stripeInvoiceId: string | undefined;
		if (totalAmount.greaterThan(0)) {
			stripeInvoiceId = await createStripeInvoice(
				stripeCustomerId,
				organizationId,
				{
					storageBytes,
					storageAmount,
					requestLogsCount: requestLogs.length,
					requestLogsAmount,
					liveLogsCount: standardLiveLogs.length,
					liveLogsAmount,
					d1RowsRead: totalD1RowsRead,
					d1RowsWritten: totalD1RowsWritten,
					d1Amount,
					totalAmount,
				},
				billingPeriodStart,
			);

			// Update billing invoice with Stripe invoice ID
			await db
				.update(tables.billingInvoice)
				.set({
					stripeInvoiceId,
					status: BillingInvoiceStatus.CREATED,
				})
				.where(eq(tables.billingInvoice.id, billingInvoice.id));

			logger.info("Created Stripe invoice for organization", {
				organizationId,
				stripeInvoiceId,
				totalAmount: totalAmount.toString(),
			});
		} else {
			// No charges - mark as paid (nothing to collect)
			await db
				.update(tables.billingInvoice)
				.set({ status: BillingInvoiceStatus.PAID })
				.where(eq(tables.billingInvoice.id, billingInvoice.id));

			logger.info("No charges for organization billing period", {
				organizationId,
				billingPeriodStart: billingPeriodStart.toISOString(),
			});
		}

		// Mark logs as processed
		await markLogsAsProcessed(
			requestLogs.map((l) => l.id),
			liveLogs.map((l) => l.id),
			d1Usage.map((l) => l.id),
		);

		return {
			success: true,
			invoiceId: stripeInvoiceId,
			storageBytes,
			storageAmount: storageAmount.toString(),
			requestLogsCount: requestLogs.length,
			requestLogsAmount: requestLogsAmount.toString(),
			liveLogsCount: standardLiveLogs.length,
			liveLogsAmount: liveLogsAmount.toString(),
			d1RowsRead: totalD1RowsRead,
			d1RowsWritten: totalD1RowsWritten,
			d1Amount: d1Amount.toString(),
			totalAmount: totalAmount.toString(),
		};
	} catch (error) {
		logger.error("Failed to process monthly billing for organization", {
			organizationId,
			error: error instanceof Error ? error.message : String(error),
		});

		return {
			success: false,
			error: error instanceof Error ? error.message : String(error),
			storageBytes: 0,
			storageAmount: "0",
			requestLogsCount: 0,
			requestLogsAmount: "0",
			liveLogsCount: 0,
			liveLogsAmount: "0",
			d1RowsRead: 0,
			d1RowsWritten: 0,
			d1Amount: "0",
			totalAmount: "0",
		};
	}
}
