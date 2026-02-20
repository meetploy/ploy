import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { PloyConfig } from "./ploy-config.js";

export interface WorkerdConfigOptions {
	tempDir: string;
	bundlePath: string;
	port: number;
	mockServicePort: number;
	config: PloyConfig;
}

export function generateWorkerdConfig(options: WorkerdConfigOptions): string {
	const { port, mockServicePort } = options;

	const services = [
		'(name = "main", worker = .worker)',
		`(name = "mock", external = (address = "localhost:${String(mockServicePort)}", http = ()))`,
		'(name = "internet", network = (allow = ["public", "private", "local"], tlsOptions = (trustBrowserCas = true)))',
	];

	const bindings = [
		'(name = "mock", service = "mock")',
		'(name = "internet", service = "internet")',
	];

	const configContent = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ${services.join(",\n    ")}
  ],
  sockets = [
    (name = "http", address = "*:${String(port)}", http = (), service = "main")
  ]
);

const worker :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.bundle.js")
  ],
  compatibilityDate = "2025-09-15",
  compatibilityFlags = [
    "experimental",
    "nodejs_compat",
    "nodejs_als"
  ],
  globalOutbound = "internet",
  bindings = [
    ${bindings.join(",\n    ")}
  ]
);
`;

	return configContent;
}

export function writeWorkerdConfig(options: WorkerdConfigOptions): string {
	const configContent = generateWorkerdConfig(options);
	const configPath = join(options.tempDir, "workerd.capnp");
	writeFileSync(configPath, configContent);
	return configPath;
}
