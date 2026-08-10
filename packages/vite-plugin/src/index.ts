/**
 * @meetploy/vite-plugin
 *
 * Low-level Vite integration for the Ploy Workers runtime. This package is the
 * single boundary where the underlying Cloudflare Vite toolchain is referenced;
 * everything else in Ploy (and user code) depends on this package instead, so
 * the toolchain stays an internal implementation detail.
 *
 * Most apps should use the higher-level `ploy()` plugin from `@meetploy/vite`,
 * which wires bindings, configuration, and migrations from `ploy.yaml`.
 */
export {
	cloudflare,
	getLocalWorkerdCompatibilityDate,
	type PluginConfig,
	type WorkerConfig,
} from "@cloudflare/vite-plugin";
