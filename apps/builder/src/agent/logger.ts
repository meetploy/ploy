function log(message: string): void {
	process.stdout.write(
		JSON.stringify({
			type: "log",
			level: "info",
			message: message.slice(0, 16384),
		}) + "\n",
	);
}
export const logger = { info: log, debug: log, warn: log, error: log };
