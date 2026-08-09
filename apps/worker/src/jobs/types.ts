import type { WorkerProcessId } from "@meetploy/cache";

export interface WorkerJob {
	/** Must match a toggleable process id so the job can be disabled at runtime. */
	name: WorkerProcessId;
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
