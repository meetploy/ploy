export interface StorageObject {
	name: string;
	generation: string;
	updated: string;
}

export interface CertificateObject {
	hostname: string;
	issuerKey: string;
	/** Object name of the `.crt`; the key lives next to it as `.key`. */
	certificateName: string;
	keyName: string;
	generation: string;
	updated: string;
}

/**
 * Caddy stores each certificate as
 * `<prefix>/certificates/<issuer>/<host>/<host>.crt`, with `*` in wildcard
 * hostnames written as `wildcard_` (certmagic `StorageKeys.Safe`).
 */
export function parseCertificateObjectName(
	name: string,
	prefix: string,
): Omit<CertificateObject, "generation" | "updated"> | null {
	const base = prefix ? `${prefix}/certificates/` : "certificates/";
	if (!name.startsWith(base) || !name.endsWith(".crt")) {
		return null;
	}

	const parts = name.slice(base.length).split("/");
	if (parts.length !== 3) {
		return null;
	}

	const [issuerKey, directory, file] = parts as [string, string, string];
	if (file !== `${directory}.crt`) {
		return null;
	}

	const hostname = directory.startsWith("wildcard_")
		? `*${directory.slice("wildcard_".length)}`
		: directory;

	return {
		hostname,
		issuerKey,
		certificateName: name,
		keyName: name.replace(/\.crt$/, ".key"),
	};
}

/**
 * The most recently written certificate per hostname. A hostname can have one
 * certificate per issuer (Let's Encrypt and the ZeroSSL fallback); the newest
 * write is the one Caddy renewed last.
 */
export function latestCertificateObjects(
	objects: readonly StorageObject[],
	prefix: string,
): Map<string, CertificateObject> {
	const latest = new Map<string, CertificateObject>();

	for (const object of objects) {
		const parsed = parseCertificateObjectName(object.name, prefix);
		if (!parsed) {
			continue;
		}

		const current = latest.get(parsed.hostname);
		if (!current || Date.parse(object.updated) > Date.parse(current.updated)) {
			latest.set(parsed.hostname, {
				...parsed,
				generation: object.generation,
				updated: object.updated,
			});
		}
	}

	return latest;
}
