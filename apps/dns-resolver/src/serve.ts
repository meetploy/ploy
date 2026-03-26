import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { startDnsServers, stopDnsServers } from "@/server/handler.js";

import { closeDatabase } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const app = new Hono();

// Health check endpoint
app.get("/", (c) => c.text("DNS Resolver Service OK"));

app.get("/health", (c) =>
	c.json({
		status: "ok",
		service: "dns-resolver",
		timestamp: new Date().toISOString(),
	}),
);

async function gracefulShutdown(signal: string): Promise<void> {
	logger.info("Received shutdown signal", { signal });

	try {
		await stopDnsServers();
		await closeDatabase();
		logger.info("Graceful shutdown completed");
		process.exit(0);
	} catch (error) {
		logger.error("Error during shutdown", { error });
		process.exit(1);
	}
}

async function main(): Promise<void> {
	const httpPort = Number(process.env.HTTP_PORT) || 5300;
	const dnsPort = Number(process.env.DNS_PORT) || 53;

	// Start DNS servers (UDP/TCP on port 53)
	try {
		await startDnsServers(dnsPort);
		logger.info("DNS servers started", { dnsPort });
	} catch (error) {
		logger.error("Failed to start DNS servers", { error });
		// DNS port 53 might require elevated privileges
		// Continue with HTTP server for health checks
		if ((error as NodeJS.ErrnoException).code === "EACCES") {
			logger.warn(
				"DNS port 53 requires elevated privileges. Run with sudo or use a higher port.",
			);
		}
	}

	// Start HTTP server for health checks
	logger.info("HTTP server starting", { httpPort });

	serve({
		port: httpPort,
		fetch: app.fetch,
	});

	logger.info("DNS Resolver service started", { httpPort, dnsPort });
}

// Handle shutdown signals
process.on("SIGTERM", () => {
	void gracefulShutdown("SIGTERM");
});
process.on("SIGINT", () => {
	void gracefulShutdown("SIGINT");
});

process.on("warning", (warning) => {
	logger.warn(warning.message, { name: warning.name, stack: warning.stack });
});

main().catch((error: unknown) => {
	logger.error("Failed to start DNS Resolver service", {
		error: String(error),
	});
	process.exit(1);
});
