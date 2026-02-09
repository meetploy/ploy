// Types
export type {
	AuthBinding,
	CaddyVerifyResult,
	DatabaseBinding,
	QueueBinding,
	ResolvedDeployment,
	WorkflowBinding,
} from "./types.js";

// Deployment Resolver
export {
	deploymentResolverRegistry,
	platformDomainResolver,
	PlatformDomainResolver,
	type DeploymentResolverPlugin,
} from "./deployment-resolver/index.js";

// API Routes
export {
	apiRoutesRegistry,
	type ApiRoutesPlugin,
} from "./api-routes/index.js";

// Caddy Verification
export {
	caddyVerifyRegistry,
	type CaddyVerifyPlugin,
} from "./caddy/index.js";

// Plugin Loader
export {
	arePluginsLoaded,
	loadPlugins,
	resetPluginLoader,
	type PluginModule,
	type PluginRegistries,
} from "./loader.js";
