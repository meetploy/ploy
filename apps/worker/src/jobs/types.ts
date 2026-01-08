export interface WorkerJob {
	name: string;
	lockKey: string;
	intervalMs: number;
	execute: () => Promise<void>;
}

export interface BillingStats {
	projectsProcessed: number;
	requestLogsProcessed: number;
	liveLogsProcessed: number;
	internalUsageLogsProcessed: number;
	d1UsageLogsProcessed: number;
	totalCreditsDeducted: string;
	organizationsUpdated: number;
}

export interface BatchStats {
	requestLogsProcessed: number;
	liveLogsProcessed: number;
	creditsDeducted: string;
	organizationUpdated: boolean;
}

export interface InternalUsageStats {
	internalUsageLogsProcessed: number;
	creditsDeducted: string;
	organizationUpdated: boolean;
}

export interface D1UsageStats {
	d1UsageLogsProcessed: number;
	creditsDeducted: string;
	organizationUpdated: boolean;
}

export interface MonthlyBillingStats {
	organizationsProcessed: number;
	invoicesCreated: number;
	totalStorageBytes: number;
	totalStorageAmount: string;
	totalRequestLogsCount: number;
	totalRequestLogsAmount: string;
	totalLiveLogsCount: number;
	totalLiveLogsAmount: string;
	totalD1RowsRead: number;
	totalD1RowsWritten: number;
	totalD1Amount: string;
	totalAmount: string;
	errors: number;
}

export interface OrganizationBillingResult {
	success: boolean;
	invoiceId?: string;
	error?: string;
	storageBytes: number;
	storageAmount: string;
	requestLogsCount: number;
	requestLogsAmount: string;
	liveLogsCount: number;
	liveLogsAmount: string;
	d1RowsRead: number;
	d1RowsWritten: number;
	d1Amount: string;
	totalAmount: string;
}
