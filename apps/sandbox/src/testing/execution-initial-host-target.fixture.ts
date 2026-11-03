export const INITIAL_HOST_PG_DOCKER_DSN =
	"postgres://postgres:PUBLIC-fixture-only@127.0.0.1:32845/ploytest_initial_host";
export const INITIAL_HOST_PG_NATIVE_DSN =
	"postgres://postgres:PUBLIC-fixture-only@127.0.0.1:32849/ploytest_initial_host";
export const INITIAL_HOST_PG_NATIVE_DIRECTORY =
	"/Users/steebchen/projects/suneiro/suneiro-app/.empryo/tmp/tabs/t_mvuxslp5_4a3o312l1s04_13/initial-native-pg17-32849";
export function initialHostPgPins(databaseUrl = INITIAL_HOST_PG_DOCKER_DSN) {
	if (
		databaseUrl !== INITIAL_HOST_PG_DOCKER_DSN &&
		databaseUrl !== INITIAL_HOST_PG_NATIVE_DSN
	) {
		throw Error("Exact owned initial-host PostgreSQL fixture required");
	}
	const pins: Record<string, string> = {
		DATABASE_URL: databaseUrl,
		REDIS_URL: "redis://:PUBLIC-fixture-only@127.0.0.1:32846",
	};
	for (const family of ["EDGE_REDIS", "REDIS", "REDIS_STREAMS"]) {
		for (const [suffix, value] of Object.entries({
			HOST: "127.0.0.1",
			PORT: "32846",
			PASSWORD: "PUBLIC-fixture-only",
		})) {
			pins[family + "_" + suffix] = value;
		}
	}
	return pins;
}
export function assertInitialHostPgEnvironment(
	env: Record<string, string | undefined> = process.env,
) {
	const pins = initialHostPgPins(env.DATABASE_URL ?? "");
	for (const [key, value] of Object.entries(pins)) {
		if (env[key] !== value) {
			throw Error("Exact owned initial-host " + key + " required");
		}
	}
	return env.DATABASE_URL === INITIAL_HOST_PG_NATIVE_DSN;
}
export async function verifyInitialHostPgIdentity(
	query: (sql: string) => Promise<{ rows: Record<string, unknown>[] }>,
	env: Record<string, string | undefined> = process.env,
) {
	const native = assertInitialHostPgEnvironment(env);
	const result = await query(
		"SELECT current_database() AS name, current_user AS role, inet_server_port() AS port, current_setting('data_directory') AS directory, current_setting('server_version') AS version, current_setting('fsync') AS fsync, current_setting('full_page_writes') AS full_page_writes, current_setting('synchronous_commit') AS synchronous_commit",
	);
	const row = result.rows[0];
	if (
		result.rows.length !== 1 ||
		!row ||
		row.name !== "ploytest_initial_host" ||
		row.role !== "postgres" ||
		row.port !== (native ? 32849 : 5432) ||
		row.fsync !== "on" ||
		row.full_page_writes !== "on" ||
		row.synchronous_commit !== "on" ||
		(native &&
			(row.directory !== INITIAL_HOST_PG_NATIVE_DIRECTORY ||
				row.version !== "17.11 (Homebrew)"))
	) {
		throw Error("Actual owned initial-host PostgreSQL identity required");
	}
}
