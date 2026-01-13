/* eslint-disable no-console */

const COLORS = {
	reset: "\x1b[0m",
	dim: "\x1b[2m",
	cyan: "\x1b[36m",
	green: "\x1b[32m",
	yellow: "\x1b[33m",
	red: "\x1b[31m",
	magenta: "\x1b[35m",
};

function timestamp(): string {
	return new Date().toLocaleTimeString("en-US", { hour12: false });
}

export function log(message: string): void {
	console.log(
		`${COLORS.dim}[${timestamp()}]${COLORS.reset} ${COLORS.cyan}[ploy]${COLORS.reset} ${message}`,
	);
}

export function success(message: string): void {
	console.log(
		`${COLORS.dim}[${timestamp()}]${COLORS.reset} ${COLORS.green}[ploy]${COLORS.reset} ${message}`,
	);
}

export function warn(message: string): void {
	console.log(
		`${COLORS.dim}[${timestamp()}]${COLORS.reset} ${COLORS.yellow}[ploy]${COLORS.reset} ${message}`,
	);
}

export function error(message: string): void {
	console.error(
		`${COLORS.dim}[${timestamp()}]${COLORS.reset} ${COLORS.red}[ploy]${COLORS.reset} ${message}`,
	);
}

export function debug(message: string, verbose: boolean): void {
	if (verbose) {
		console.log(
			`${COLORS.dim}[${timestamp()}]${COLORS.reset} ${COLORS.magenta}[ploy:debug]${COLORS.reset} ${message}`,
		);
	}
}
