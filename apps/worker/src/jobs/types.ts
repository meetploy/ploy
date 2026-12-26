import type { WorkerProcessId } from "@meetploy/cache";

export interface WorkerJob {
	/** Must match a toggleable process id so the job can be disabled at runtime. */
	name: WorkerProcessId;
	lockKey: string;
	intervalMs: number;
	execute: () => Promise<void>;
}

export interface BillingStats {
	requestLogsProcessed: number;
	liveLogsProcessed: number;
	internalUsageLogsProcessed: number;
	dbUsageLogsProcessed: number;
	totalCreditsDeducted: string;
	organizationsUpdated: number;
}

export interface LogBillingStats {
	requestLogsProcessed: number;
	liveLogsProcessed: number;
	organizationsUpdated: number;
	creditsDeducted: string;
	/** True when the batch filled up, so another pass is worth running. */
	hasMore: boolean;
}

export interface InternalUsageStats {
	/** Without requests of projects whose request logs are off. */
	internalUsageLogsProcessed: number;
	hasProgress: boolean;
	creditsDeducted: string;
	organizationUpdated: boolean;
}

export interface DBUsageStats {
	/** Without calls of projects whose request logs are off. */
	dbUsageLogsProcessed: number;
	hasProgress: boolean;
	creditsDeducted: string;
	organizationUpdated: boolean;
}
