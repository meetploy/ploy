import { createHash, createPrivateKey, X509Certificate } from "node:crypto";

export interface CertificateInfo {
	fingerprintSha256: string;
	notAfter: Date;
	dnsNames: string[];
}

/** First PEM block of a chain: the leaf certificate. */
function leafPem(chainPem: string): string {
	const match =
		/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(
			chainPem,
		);
	if (!match) {
		throw new Error("No certificate found in PEM");
	}
	return match[0];
}

function dnsNames(certificate: X509Certificate): string[] {
	return (certificate.subjectAltName ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.startsWith("DNS:"))
		.map((entry) => entry.slice("DNS:".length).toLowerCase());
}

/**
 * Validates a Caddy certificate before it is uploaded: it must cover exactly
 * the hostname (Certificate Manager only updates in place when the SANs stay
 * identical), match its private key and still be valid.
 */
export function inspectCertificate(
	chainPem: string,
	privateKeyPem: string,
	hostname: string,
	now: Date = new Date(),
): CertificateInfo {
	const certificate = new X509Certificate(leafPem(chainPem));
	const names = dnsNames(certificate);

	if (names.length !== 1 || names[0] !== hostname.toLowerCase()) {
		throw new Error(
			`Certificate covers ${names.join(", ") || "no DNS names"}, expected ${hostname}`,
		);
	}

	if (!certificate.checkPrivateKey(createPrivateKey(privateKeyPem))) {
		throw new Error("Certificate does not match its private key");
	}

	const notAfter = new Date(certificate.validTo);
	if (notAfter.getTime() <= now.getTime()) {
		throw new Error(`Certificate expired at ${notAfter.toISOString()}`);
	}

	return {
		fingerprintSha256: certificate.fingerprint256,
		notAfter,
		dnsNames: names,
	};
}

/**
 * Stable Certificate Manager resource ID for a hostname. IDs allow only
 * `[a-z0-9-]`, so the hostname itself goes into the description.
 */
export function edgeResourceId(hostname: string): string {
	const digest = createHash("sha256")
		.update(hostname.toLowerCase())
		.digest("hex");
	return `pe-${digest.slice(0, 40)}`;
}

export const PRIMARY_MAP_ENTRY_ID = "pe-primary";
