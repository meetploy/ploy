export interface WorkerJob {
	name: string;
	lockKey: string;
	intervalMs: number;
	execute: () => Promise<void>;
}
