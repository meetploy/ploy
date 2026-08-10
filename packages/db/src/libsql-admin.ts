function trimTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

async function readResponseText(response: Response): Promise<string> {
	try {
		return await response.text();
	} catch {
		return "";
	}
}

export async function libsqlNamespaceExists(
	adminUrl: string,
	namespace: string,
): Promise<boolean> {
	const response = await fetch(
		`${trimTrailingSlash(adminUrl)}/v1/namespaces/${namespace}/stats`,
	);

	if (response.ok) {
		return true;
	}

	if (response.status === 404) {
		return false;
	}

	const responseText = await readResponseText(response);
	throw new Error(
		`Failed to inspect libSQL namespace ${namespace}: ${response.status} ${responseText}`,
	);
}

export async function createLibsqlNamespace(options: {
	adminUrl: string;
	namespace: string;
	dumpUrl?: string;
}): Promise<void> {
	const body =
		options.dumpUrl !== undefined
			? JSON.stringify({ dump_url: options.dumpUrl })
			: "{}";
	const response = await fetch(
		`${trimTrailingSlash(options.adminUrl)}/v1/namespaces/${options.namespace}/create`,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body,
		},
	);

	if (response.ok) {
		return;
	}

	const responseText = await readResponseText(response);
	throw new Error(
		`Failed to create libSQL namespace ${options.namespace}: ${response.status} ${responseText}`,
	);
}

export async function ensureLibsqlNamespace(options: {
	adminUrl: string;
	namespace: string;
	dumpUrl?: string;
}): Promise<void> {
	if (await libsqlNamespaceExists(options.adminUrl, options.namespace)) {
		return;
	}

	await createLibsqlNamespace(options);
}

export async function getLibsqlNamespaceDump(options: {
	httpUrl: string;
	namespace: string;
}): Promise<string> {
	const response = await fetch(`${trimTrailingSlash(options.httpUrl)}/dump`, {
		headers: {
			"x-namespace": options.namespace,
		},
	});

	if (response.ok) {
		return await response.text();
	}

	const responseText = await readResponseText(response);
	throw new Error(
		`Failed to dump libSQL namespace ${options.namespace}: ${response.status} ${responseText}`,
	);
}
