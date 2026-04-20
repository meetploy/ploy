export function getPloyYamlReferencedEnvironmentVariables(
	ployYamlEnv: Record<string, string> | null | undefined,
): Record<string, string> {
	const referencedEnv: Record<string, string> = {};

	if (!ployYamlEnv) {
		return referencedEnv;
	}

	for (const [key, value] of Object.entries(ployYamlEnv)) {
		if (!value.startsWith("$")) {
			continue;
		}

		const sourceKey = value.slice(1);
		if (!sourceKey) {
			continue;
		}

		referencedEnv[key] = sourceKey;
	}

	return referencedEnv;
}

export function isProjectEnvironmentVariableDeclaredInPloyYaml(
	ployYamlEnv: Record<string, string> | null | undefined,
	key: string,
): boolean {
	return Object.values(
		getPloyYamlReferencedEnvironmentVariables(ployYamlEnv),
	).includes(key);
}

export function resolvePloyYamlEnvironmentVariables(
	ployYamlEnv: Record<string, string> | null | undefined,
	projectEnvironmentVariables: Record<string, string>,
	processEnvironmentVariables: Record<string, string | undefined> = {},
): Record<string, string> {
	const resolvedEnv: Record<string, string> = {};

	if (!ployYamlEnv) {
		return resolvedEnv;
	}

	for (const [key, value] of Object.entries(ployYamlEnv)) {
		if (value.startsWith("$")) {
			const sourceKey = value.slice(1);
			if (!sourceKey) {
				continue;
			}

			const resolvedValue =
				projectEnvironmentVariables[sourceKey] ??
				processEnvironmentVariables[sourceKey];
			if (resolvedValue !== undefined) {
				resolvedEnv[key] = resolvedValue;
			}
			continue;
		}

		resolvedEnv[key] = value;
	}

	return resolvedEnv;
}
