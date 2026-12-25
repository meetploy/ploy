export const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;

export interface PollingOptions {
	/** Set where a new broker starts before the old one stops. */
	otherBrokers?: boolean;
}
