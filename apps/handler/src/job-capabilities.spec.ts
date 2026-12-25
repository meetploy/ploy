import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

describe("private job lane capability graph", () => {
	const config = readFileSync(
		new URL("../workerd.capnp", import.meta.url),
		"utf8",
	);

	it("gives only private ingress the loopback job transport", () => {
		const jobBindings = config.match(/\(name = "jobs", service = "jobs"\)/g);
		expect(jobBindings).toHaveLength(1);
		const privateWorker = config
			.split("const internalIngressWorker")[1]
			?.split("const ")[0];
		expect(privateWorker).toContain('(name = "jobs", service = "jobs")');
		expect(config).toContain(
			'external = (address = "127.0.0.1:8082", http = ())',
		);
	});

	it("does not widen customer outbound or scoped-service bindings", () => {
		const outbound = readFileSync(
			new URL("./outbound.ts", import.meta.url),
			"utf8",
		);
		const scope = readFileSync(
			new URL("./scoped-service.ts", import.meta.url),
			"utf8",
		);
		expect(outbound).not.toContain('"jobs"');
		expect(scope).not.toContain('"jobs"');
		const publicWorker = config
			.split("const publicIngressWorker")[1]
			?.split("const ")[0];
		expect(publicWorker).not.toContain('service = "jobs"');
	});

	it("binds the job process to loopback and prevents forwarding loops", () => {
		const entrypoint = readFileSync(
			new URL("../../../infra/handler-entrypoint.sh", import.meta.url),
			"utf8",
		);
		expect(entrypoint).toContain("export HANDLER_JOB_ISOLATION=false");
		expect(entrypoint).toContain("http=127.0.0.1:8083");
		expect(entrypoint).toContain("internal=127.0.0.1:8082");
		expect(entrypoint).toContain('serve --experimental "$@" workerd.capnp');
	});
});
