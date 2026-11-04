import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function hasOpenssl(): boolean {
	try {
		execFileSync("openssl", ["version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

export interface TestCertificate {
	chain: string;
	privateKey: string;
}

/**
 * Self-signed P-256 certificate generated per test run, so no private key is
 * ever committed.
 */
export function selfSignedCertificate(sans: string[]): TestCertificate {
	const dir = mkdtempSync(join(tmpdir(), "edge-tls-"));
	try {
		const keyFile = join(dir, "private");
		const certFile = join(dir, "chain");
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:P-256",
				"-nodes",
				"-keyout",
				keyFile,
				"-out",
				certFile,
				"-days",
				"30",
				"-subj",
				`/CN=${sans[0]?.replace("*", "wildcard") ?? "test"}`,
				"-addext",
				`subjectAltName=${sans.map((san) => `DNS:${san}`).join(",")}`,
			],
			{ stdio: "ignore" },
		);
		return {
			chain: readFileSync(certFile, "utf8"),
			privateKey: readFileSync(keyFile, "utf8"),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
