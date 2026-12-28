// Release 2025-02
export { EmulatorServer, startEmulator } from "./emulator.js";
export type { EmulatorOptions } from "./emulator.js";

export { initPloyForDev } from "./nextjs-dev.js";
export type { PloyDevConfig } from "./nextjs-dev.js";

export { resolveDevAiBindings } from "./dev-ai.js";

export { startDevDashboard } from "./dev-dashboard.js";
export type { DevDashboardOptions, DevDashboard } from "./dev-dashboard.js";

// Workspace primitives (consumed by the CLI's workspace-dev orchestrator).
export { isLoopbackHostname } from "./services/local-only.js";
export { startMockServer } from "./services/mock-server.js";
export type {
	MockServer,
	MockServerOptions,
	MockServerProject,
} from "./services/mock-server.js";
export {
	initializeDatabases,
	applyWorkspaceMigrations,
	applyProjectDbMigrations,
} from "./utils/sqlite.js";
export type { DatabaseManager, WorkspaceProject } from "./utils/sqlite.js";
export {
	getDataDir,
	ensureDataDir,
	getProjectHash,
	getTempDir,
} from "./utils/paths.js";

// Runtime code exports for external consumers (e.g., apps/handler)
export {
	DB_RUNTIME_CODE,
	DB_RUNTIME_CODE_PRODUCTION,
} from "./runtime/db-runtime.js";
