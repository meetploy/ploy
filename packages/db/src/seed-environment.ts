export function assertLocalSeedEnvironment(
	env: NodeJS.ProcessEnv = process.env,
): void {
	const url = new URL(
		env.DATABASE_URL ?? "postgres://postgres:pw@localhost:5433/ploy",
	);
	if (
		env.NODE_ENV === "production" ||
		env.HOSTED === "true" ||
		!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
	) {
		throw new Error(
			"Test fixtures may only be seeded into a local, non-hosted development database.",
		);
	}
}
