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
	dbUsageLogsProcessed: number;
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

export interface DBUsageStats {
	dbUsageLogsProcessed: number;
	creditsDeducted: string;
	organizationUpdated: boolean;
}
