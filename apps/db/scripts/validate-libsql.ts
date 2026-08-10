import { spawn } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const composeFile = join(
	scriptDir,
	"../../../infra/docker-compose.libsql-validation.yml",
);
const composeProjectName = "ploy-libsql-validation";
const hostDumpDir = join(
	scriptDir,
	"../../../.context/tmp/libsql-validation-dumps",
);
const containerDumpDir = "/validation";
const primaryAdminUrl = "http://127.0.0.1:18082";
const primaryUserUrl = "http://127.0.0.1:18080";
const replicaAdminUrl = "http://127.0.0.1:28082";
const replicaUserUrl = "http://127.0.0.1:28080";
const waitTimeoutMs = 30_000;

interface ExecuteResponse {
	result?: {
		cols: Array<{ name: string; decltype: string | null }>;
		rows: Array<Array<{ type: string; value?: string }>>;
		replication_index: string | null;
	};
	message?: string;
	code?: string;
}

interface NamespaceStats {
	replication_index: number | null;
}

async function runCommand(command: string, args: string[]) {
	await new Promise<void>((resolve, reject) => {
		const child = spawn(command, args, {
			stdio: "inherit",
		});

		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) {
				resolve();
				return;
			}

			reject(
				new Error(
					`Command failed with exit code ${String(code)}: ${command} ${args.join(" ")}`,
				),
			);
		});
	});
}

async function fetchJson<T>(input: string, init?: RequestInit): Promise<T> {
	const response = await fetch(input, init);
	const text = await response.text();
	const data = text ? (JSON.parse(text) as T) : ({} as T);

	if (!response.ok) {
		throw new Error(`Request failed (${response.status}): ${text}`);
	}

	return data;
}

async function createNamespace(
	namespace: string,
	body: Record<string, unknown> = {},
) {
	await fetchJson(`${primaryAdminUrl}/v1/namespaces/${namespace}/create`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

async function executeSql(
	baseUrl: string,
	namespace: string,
	sql: string,
): Promise<ExecuteResponse> {
	const response = await fetch(`${baseUrl}/v1/execute`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-namespace": namespace,
		},
		body: JSON.stringify({
			stmt: {
				sql,
			},
		}),
	});

	return (await response.json()) as ExecuteResponse;
}

async function expectSqlSuccess(
	baseUrl: string,
	namespace: string,
	sql: string,
): Promise<ExecuteResponse> {
	const result = await executeSql(baseUrl, namespace, sql);
	assert.equal(result.code, undefined, `Expected SQL success for "${sql}"`);
	return result;
}

async function getStats(
	baseUrl: string,
	namespace: string,
): Promise<NamespaceStats> {
	return await fetchJson<NamespaceStats>(
		`${baseUrl}/v1/namespaces/${namespace}/stats`,
	);
}

async function getDump(namespace: string): Promise<string> {
	const response = await fetch(`${primaryUserUrl}/dump`, {
		headers: {
			"x-namespace": namespace,
		},
	});

	if (!response.ok) {
		throw new Error(
			`Dump failed (${response.status}): ${await response.text()}`,
		);
	}

	return await response.text();
}

async function waitFor(
	label: string,
	fn: () => Promise<boolean>,
	timeoutMs = waitTimeoutMs,
) {
	const startedAt = Date.now();

	while (Date.now() - startedAt < timeoutMs) {
		if (await fn()) {
			return;
		}

		await new Promise((resolve) => setTimeout(resolve, 250));
	}

	throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function fetchComposeLogs() {
	try {
		await runCommand("docker", [
			"compose",
			"--project-name",
			composeProjectName,
			"-f",
			composeFile,
			"logs",
			"--no-color",
		]);
	} catch {}
}

async function main() {
	const suffix = Date.now().toString(36);
	const sourceNamespace = `validate_source_${suffix}`;
	const isolatedNamespace = `validate_isolated_${suffix}`;
	const restoredNamespace = `validate_restored_${suffix}`;
	const dumpFileName = `validation-items-${suffix}.sql`;

	try {
		await rm(hostDumpDir, { recursive: true, force: true });
		await mkdir(hostDumpDir, { recursive: true });

		console.log("Starting libSQL validation cluster...");
		await runCommand("docker", [
			"compose",
			"--project-name",
			composeProjectName,
			"-f",
			composeFile,
			"up",
			"-d",
		]);

		await waitFor("primary admin API", async () => {
			try {
				const response = await fetch(primaryAdminUrl);
				return response.ok;
			} catch {
				return false;
			}
		});
		await waitFor("replica admin API", async () => {
			try {
				const response = await fetch(replicaAdminUrl);
				return response.ok;
			} catch {
				return false;
			}
		});

		console.log("Creating namespaces...");
		await createNamespace(sourceNamespace);
		await createNamespace(isolatedNamespace);

		const missingTable = await executeSql(
			primaryUserUrl,
			isolatedNamespace,
			"select count(*) from validation_items",
		);
		assert.equal(missingTable.code, "SQLITE_UNKNOWN");
		assert.match(
			missingTable.message ?? "",
			/no such table: validation_items/,
			"Expected isolated namespace to start empty",
		);

		console.log("Validating namespace isolation and primary writes...");
		await expectSqlSuccess(
			primaryUserUrl,
			sourceNamespace,
			"create table validation_items (id integer primary key, value text not null)",
		);
		await expectSqlSuccess(
			primaryUserUrl,
			sourceNamespace,
			"insert into validation_items (id, value) values (1, 'alpha'), (2, 'beta')",
		);
		await expectSqlSuccess(
			primaryUserUrl,
			isolatedNamespace,
			"create table validation_items (id integer primary key, value text not null)",
		);
		await expectSqlSuccess(
			primaryUserUrl,
			isolatedNamespace,
			"insert into validation_items (id, value) values (1, 'gamma')",
		);

		const sourceRows = await expectSqlSuccess(
			primaryUserUrl,
			sourceNamespace,
			"select id, value from validation_items order by id",
		);
		const isolatedRows = await expectSqlSuccess(
			primaryUserUrl,
			isolatedNamespace,
			"select id, value from validation_items order by id",
		);

		assert.deepEqual(sourceRows.result?.rows, [
			[
				{ type: "integer", value: "1" },
				{ type: "text", value: "alpha" },
			],
			[
				{ type: "integer", value: "2" },
				{ type: "text", value: "beta" },
			],
		]);
		assert.deepEqual(isolatedRows.result?.rows, [
			[
				{ type: "integer", value: "1" },
				{ type: "text", value: "gamma" },
			],
		]);

		console.log("Waiting for replica visibility...");
		const primaryStats = await getStats(primaryAdminUrl, sourceNamespace);
		assert.notEqual(
			primaryStats.replication_index,
			null,
			"Expected primary namespace replication index to be present",
		);

		await waitFor("replica namespace replication", async () => {
			try {
				const replicaStats = await getStats(replicaAdminUrl, sourceNamespace);
				return (
					replicaStats.replication_index === primaryStats.replication_index
				);
			} catch {
				return false;
			}
		});

		const replicaRows = await expectSqlSuccess(
			replicaUserUrl,
			sourceNamespace,
			"select id, value from validation_items order by id",
		);
		assert.deepEqual(replicaRows.result?.rows, sourceRows.result?.rows);

		console.log("Exporting namespace dump...");
		const dumpSql = await getDump(sourceNamespace);
		assert.match(dumpSql, /CREATE TABLE IF NOT EXISTS validation_items/);
		assert.match(dumpSql, /INSERT INTO validation_items VALUES\(1,'alpha'\)/);
		assert.match(dumpSql, /INSERT INTO validation_items VALUES\(2,'beta'\)/);

		const dumpPath = join(hostDumpDir, dumpFileName);
		await writeFile(dumpPath, dumpSql);

		console.log("Restoring namespace from dump...");
		await createNamespace(restoredNamespace, {
			dump_url: `file:${containerDumpDir}/${dumpFileName}`,
		});
		const restoredRows = await expectSqlSuccess(
			primaryUserUrl,
			restoredNamespace,
			"select id, value from validation_items order by id",
		);
		assert.deepEqual(restoredRows.result?.rows, sourceRows.result?.rows);

		console.log("libSQL namespace validation passed.");
		console.log(
			`Validated namespaces: ${sourceNamespace}, ${isolatedNamespace}, ${restoredNamespace}`,
		);
	} catch (error) {
		console.error("libSQL namespace validation failed.");
		await fetchComposeLogs();
		throw error;
	} finally {
		console.log("Stopping libSQL validation cluster...");
		await runCommand("docker", [
			"compose",
			"--project-name",
			composeProjectName,
			"-f",
			composeFile,
			"down",
			"-v",
		]).catch(() => undefined);
		await rm(hostDumpDir, { recursive: true, force: true });
	}
}

await main();
