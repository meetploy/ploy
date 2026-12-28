import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

const [image, app] = process.argv.slice(2);
if (!image || !app) {
	throw new Error("Usage: node .github/test-runtime-image.mjs IMAGE APP");
}

function docker(args, allowFailure = false, input = undefined) {
	const result = spawnSync("docker", args, {
		encoding: "utf8",
		input,
		timeout: 30_000,
	});
	if (!allowFailure && (result.error || result.status !== 0)) {
		throw new Error(result.error?.message ?? result.stderr ?? result.stdout);
	}
	return result;
}

const config = JSON.parse(docker(["image", "inspect", image]).stdout)[0].Config;
const command = config.Cmd ?? [];
const nodeCommand = command[0] === "node";
const entry = nodeCommand
	? command.slice(1).find((part) => !part.startsWith("-"))
	: command[0];
if (!entry) {
	throw new Error("Runtime image has no executable default command");
}
// Keep the final image's WORKDIR and USER; never inspect a builder-stage tree.
docker([
	"run",
	"--rm",
	"--entrypoint",
	"node",
	image,
	"-e",
	"require('node:fs').accessSync(process.argv[1], process.argv[2] === 'node' ? require('node:fs').constants.R_OK : require('node:fs').constants.X_OK)",
	entry,
	nodeCommand ? "node" : "executable",
]);
if (nodeCommand) {
	docker(["run", "--rm", "--entrypoint", "node", image, "--check", entry]);
}
console.log(`${app}: final image default command exists (${entry})`);

// The unused packages of these are removed from the image after the install.
const services = {
	sandbox: {
		answer: "Sandbox Service OK",
		env: [
			"SANDBOX_PROVIDER=docker",
			"SANDBOX_NETWORK_ISOLATION=false",
			"SANDBOX_SWEEP_INTERVAL_S=0",
			"PLOY_DIAGNOSTICS_ENABLED=false",
		],
		// The provider is created when its module is loaded.
		loadModulesWith: [
			["SANDBOX_PROVIDER=docker"],
			["SANDBOX_PROVIDER=boat", "BOAT_API_KEY=smoke"],
		],
	},
	broker: { answer: "Broker Service OK", env: [] },
};
const service = Object.hasOwn(services, app) ? services[app] : undefined;

const DATABASE_URL = "DATABASE_URL=postgres://smoke:smoke@127.0.0.1:5432/smoke";

if (service) {
	// No production credentials, Docker socket, or provider calls. The normal
	// startup still loads every runtime import and mounts the private APIs.
	const container = docker([
		"run",
		"--detach",
		"--network",
		"none",
		"--env",
		DATABASE_URL,
		...service.env.flatMap((variable) => ["--env", variable]),
		image,
	]).stdout.trim();
	try {
		let ready = false;
		for (let attempt = 0; attempt < 30; attempt++) {
			const state = JSON.parse(docker(["inspect", container]).stdout)[0].State;
			if (!state.Running) {
				throw new Error(`${app}: default command exited (${state.ExitCode})`);
			}
			const probe = docker(
				[
					"exec",
					container,
					"node",
					"-e",
					"fetch('http://127.0.0.1:'+process.env.PORT+'/',{signal:AbortSignal.timeout(1000)}).then(async r=>{if(!r.ok||await r.text()!==process.argv[1])process.exit(1)}).catch(()=>process.exit(1))",
					service.answer,
				],
				true,
			);
			if (probe.status === 0) {
				ready = true;
				break;
			}
			await setTimeout(1000);
		}
		if (!ready) {
			throw new Error(`${app}: default command did not become ready`);
		}
		console.log(
			`${app}: production ENTRYPOINT/CMD loaded runtime imports and served readiness`,
		);
	} catch (error) {
		console.error(docker(["logs", container], true).stdout);
		console.error(docker(["logs", container], true).stderr);
		throw error;
	} finally {
		docker(["rm", "--force", container], true);
	}

	for (const variables of service.loadModulesWith ?? []) {
		const { stdout } = docker(
			[
				"run",
				"--rm",
				"--interactive",
				"--network",
				"none",
				...[DATABASE_URL, ...variables].flatMap((value) => ["--env", value]),
				image,
				"node",
				"--no-warnings",
				// To resolve a package from the file that needs it.
				"--experimental-import-meta-resolve",
				"--input-type=module",
				"-",
			],
			false,
			readFileSync(new URL("./load-image-modules.mjs", import.meta.url)),
		);
		console.log(`${app} (${variables[0]}): ${stdout.trim()}`);
	}
}
