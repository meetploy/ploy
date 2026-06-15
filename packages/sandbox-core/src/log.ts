/**
 * Minimal logger abstraction. sandbox-core avoids a hard dependency on the
 * pino-based @meetploy/logger because this package is bundled into the CLI's
 * single-file ESM build, where pino's worker transport breaks. The control
 * plane can inject its structured logger; the default writes to stderr.
 */
export interface SandboxLogger {
	info: (message: string, meta?: object) => void;
	warn: (message: string, meta?: object) => void;
	error: (message: string, meta?: object) => void;
}

function write(level: string, message: string, meta?: object): void {
	const suffix = meta === undefined ? "" : ` ${JSON.stringify(meta)}`;
	process.stderr.write(`[sandbox:${level}] ${message}${suffix}\n`);
}

export const defaultLogger: SandboxLogger = {
	info: (message, meta) => write("info", message, meta),
	warn: (message, meta) => write("warn", message, meta),
	error: (message, meta) => write("error", message, meta),
};
