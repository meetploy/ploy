import { describe, expect, test, afterEach } from "vitest";

import {
	guestReadDocker,
	guestReadFixture,
	guestReadResult,
	type GuestReadPendingResult,
	type GuestReadReaderShape,
} from "./testing/execution-guest-read.fixture.js";

import type { RootTrustReadReply } from "./execution-root-trust-read.js";

// Synchronous Docker fixture calls must yield between cases so Vitest can deliver task RPCs.
afterEach(async () => {
	await new Promise<void>((resolve) => setImmediate(resolve));
});

const enabled = process.env.RUN_EXECUTION_GUEST_KERNEL_TESTS === "1";
describe.skipIf(!enabled)(
	"independent actual Linux same-boot committed recipient HTTPS metadata",
	() => {
		test("Root selfhashed committed SAME-RAM reader authenticates fixed header/path and exact trust echo in original250", () => {
			const f = guestReadFixture();
			try {
				const committed = f.commit();
				expect(committed.receipt.state).toBe("committed");
				expect(f.call<GuestReadReaderShape>({ op: "reader" })).toEqual({
					ok: true,
					result: { keys: ["readCurrentTrust"], json: "{}", frozen: true },
				});
				const reply = guestReadResult(
					f.call<RootTrustReadReply>({ op: "read" }),
				);
				expect(reply.authorityClass).toBe("root-control-trust-response");
				expect(reply.request.context).toEqual(committed.context);
				expect(reply.expiresAt - reply.request.issuedAt).toBeLessThanOrEqual(
					250,
				);
				const facts = f.facts();
				expect(facts.target.platformControllerSha256).toBe(f.bundleHash);
				expect(facts.calls).toBe(1);
				expect(facts.authCorrect).toBe(true);
				expect(facts.canonical).toBe(true);
				expect(facts.pathCorrect).toBe(true);
			} finally {
				f.close();
			}
		}, 30000);
		test("UID10001/10002 cannot read secret/receipt or reach Root-only control socket", () => {
			const f = guestReadFixture();
			try {
				f.commit();
				for (const uid of [10001, 10002]) {
					expect(f.call({ op: "facts" }, uid).transportDenied).toBe(true);
					const readable = guestReadDocker(
						"exec",
						"--user",
						`${uid}:${uid}`,
						f.id,
						"node",
						"-e",
						"const fs=require('node:fs'),paths=['/run/ploy/execution-controller/root-transport/transport.secret','/run/ploy/execution-controller/root-transport/provision.receipt'];let readable=0;for(const p of paths)try{fs.readFileSync(p);readable++}catch{}process.stdout.write(String(readable));",
					);
					expect(readable).toBe("0");
				}
			} finally {
				f.close();
			}
		}, 30000);
		for (const kind of ["secret-fifo", "receipt-fifo"]) {
			test(`Root-controlled ${kind} tamper denies without blocking regular-file OPEN guard`, () => {
				const f = guestReadFixture();
				try {
					f.commit();
					expect(f.call({ op: "fault", kind }).ok).toBe(true);
					const reply = f.call({ op: "reader" });
					expect(
						reply.transportTimeout,
						"O_RDONLY FIFO OPEN must not starve Root checks or deadlines",
					).not.toBe(true);
					expect(reply.ok).toBe(false);
				} finally {
					f.close();
				}
			}, 30000);
		}
		test("reader unavailable before RAM commit and no metadata-only access reconstructs it", () => {
			const f = guestReadFixture();
			try {
				expect(f.call({ op: "reader" }).ok).toBe(false);
				expect(f.facts().calls).toBe(0);
			} finally {
				f.close();
			}
		}, 30000);
		for (const kind of ["secret-tamper", "receipt-tamper", "missing-ca"]) {
			test(`fixed reader denies ${kind} before TLS without adoption`, () => {
				const f = guestReadFixture();
				try {
					f.commit();
					expect(f.call({ op: "reader" }).ok).toBe(true);
					expect(f.call({ op: "fault", kind }).ok).toBe(true);
					expect(f.call({ op: "read" }).ok).toBe(false);
					expect(f.facts().calls).toBe(0);
				} finally {
					f.close();
				}
			}, 30000);
		}
		for (const serverCert of ["bad", "wrong-host"] as const) {
			test(`protected CA and Node TLS deny ${serverCert} before HTTP credential delivery`, () => {
				const f = guestReadFixture({ serverCert });
				try {
					f.commit();
					expect(f.call({ op: "reader" }).ok).toBe(true);
					expect(f.call({ op: "read" }).ok).toBe(false);
					expect(f.facts().calls).toBe(0);
				} finally {
					f.close();
				}
			}, 30000);
		}
		for (const mode of [
			"redirect",
			"oversize",
			"early",
			"bad-echo",
			"ca-swap",
			"rollback",
			"wall-expiry",
			"mono-expiry",
		]) {
			test(`actual fixed HTTPS denies ${mode} without retry/fallback`, () => {
				const f = guestReadFixture();
				try {
					f.commit();
					expect(f.call({ op: "reader" }).ok).toBe(true);
					expect(f.call({ op: "mode", mode }).ok).toBe(true);
					const reply = f.call({ op: "read" });
					expect(reply.transportTimeout).toBeUndefined();
					expect(reply.ok).toBe(false);
					expect(f.facts().calls).toBe(1);
				} finally {
					f.close();
				}
			}, 30000);
		}
		test("original250 read window interrupts hung HTTPS instead of resetting on arrival", () => {
			const f = guestReadFixture();
			try {
				f.commit();
				expect(f.call({ op: "reader" }).ok).toBe(true);
				f.call({ op: "mode", mode: "hang" });
				const reply = f.call({ op: "read" });
				expect(reply.transportTimeout).toBeUndefined();
				expect(reply.ok).toBe(false);
				expect(f.facts().calls).toBe(1);
			} finally {
				f.close();
			}
		}, 30000);
		for (const kind of ["close", "quarantine"]) {
			test(`${kind} invalidates ALL pending same-owner readers before original250 timeout and forbids cached-secret reuse`, () => {
				const f = guestReadFixture();
				try {
					f.commit();
					const result = guestReadResult(
						f.call<GuestReadPendingResult>({ op: "pending-invalidate", kind }),
					);
					expect(result.calls).toBe(2);
					expect(result.states).toEqual(["rejected", "rejected"]);
					expect(result.reused).toBe("denied");
				} finally {
					f.close();
				}
			}, 30000);
		}
	},
);
