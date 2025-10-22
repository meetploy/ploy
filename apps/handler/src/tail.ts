export default {
	tail(events: TraceEvent[]) {
		console.log("events", events);
		for (const event of events) {
			if (event.logs && event.logs.length > 0) {
				for (const log of event.logs) {
					console.log(log);
				}
			}
		}
	},
};

interface TraceEvent {
	logs?: {
		level: string;
		message: unknown[];
		timestamp: number;
	}[];
	exceptions?: {
		name: string;
		message: string;
		timestamp: number;
	}[];
	eventTimestamp?: number;
	event?: {
		request?: {
			url: string;
			method: string;
		};
	};
	outcome?: string;
	scriptName?: string;
}
