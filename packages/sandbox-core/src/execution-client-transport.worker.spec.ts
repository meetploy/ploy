import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { executionClientTransportFixture } from "./testing/execution-client-transport.fixture.js";

import type { ExecutionClientKind } from "./testing/execution-client-transport.fixture.js";

interface Worker {
	dispatchFetch: (url: string) => Promise<Response>;
	dispose: () => Promise<void>;
}
interface Built {
	outputFiles: { text: string }[];
}
const cli = createRequire(new URL("../../cli/package.json", import.meta.url));
const builder = cli("esbuild") as {
	build: (options: Record<string, unknown>) => Promise<Built>;
};
const wrangler = createRequire(
	realpathSync(cli.resolve("wrangler/package.json")),
);
const mf = wrangler("miniflare") as {
	Miniflare: new (options: Record<string, unknown>) => Worker;
	Log: new (level: number) => unknown;
	LogLevel: { NONE: number };
};
const fixture = executionClientTransportFixture();
let worker: Worker;
let status = 200;
let calls: { url: string; redirect: string }[] = [];

function workerSource() {
	const path = (name: string) =>
		JSON.stringify(fileURLToPath(new URL(name, import.meta.url)));
	// PUBLIC deterministic synthetic fixture material only; never real keys or enrollment.
	return `
    import {ExecutionProofClient} from ${path("./execution-proof-client.ts")};
    import {ExecutionControlMetadataClient} from ${path("./execution-control-metadata-client.ts")};
    import {ExecutionRegistrationClient} from ${path("./execution-registration.ts")};
    const f=${JSON.stringify(fixture)};
    export default { async fetch(request) {
      const url=new URL(request.url), kind=url.pathname.slice(1);
      if(kind==='probe-error-mode') {
        try { await fetch('https://public-synthetic.invalid/direct-manual-probe', {redirect:'error'}); return Response.json({rejected:false}); }
        catch(error) { return Response.json({rejected:error instanceof TypeError,redirectOptionRejected:/redirect|RequestRedirect/i.test(String(error.message))}); }
      }
      if(kind==='probe-manual-mode') {
        const response=await fetch('https://public-synthetic.invalid/direct-manual-probe', {redirect:'manual'});
        return Response.json({status:response.status,redirected:response.redirected});
      }
      let reads=0, receiver=true;
      const signer={
        issuerId:kind==='proof'?f.platform.issuerId:f.backend.issuerId,
        keyId:kind==='proof'?f.platform.keyId:f.backend.keyId,
        keyRevision:f.platform.keyRevision, registryRevision:f.platform.registryRevision, live:true,
        get privateKey(){ receiver=receiver&&this===signer; reads++; if(!this.live) throw new Error('PUBLIC synthetic revocation'); return kind==='proof'?f.platformPrivateKey:f.backendPrivateKey; }
      };
      let client, run;
      if(kind==='proof'){
        client=new ExecutionProofClient({origin:'https://public-synthetic.invalid',clock:()=>f.now,readCurrentTrust:async()=>f.trust,requestSigner:signer});
        run=()=>client.request('initial-admission',f.proofSubject);
      }else if(kind==='metadata'){
        client=new ExecutionControlMetadataClient({origin:'https://public-synthetic.invalid',clock:()=>f.now,monotonic:()=>0,readCurrentTrust:async()=>f.trust,signer});
        run=()=>client.read(f.metadataSubject,f.contentHash,'public-synthetic-read');
      }else{
        client=new ExecutionRegistrationClient({origin:'https://public-synthetic.invalid',clock:()=>f.now,issuer:async()=>f.registrationTrust,backendPrivateKey:f.backendPrivateKey});
        run=()=>client.request('register-initial',f.descriptor);
      }
      const eagerReads=reads, serializedKey=JSON.stringify(client).includes('PRIVATE KEY');
      signer.issuerId='forged-issuer'; signer.keyId='forged-key'; signer.keyRevision=999; signer.registryRevision=999;
      if(url.searchParams.has('revoke')) signer.live=false;
      try { await run(); return Response.json({ok:true,eagerReads,reads,receiver,serializedKey}); }
      catch(error){ return Response.json({ok:false,name:error.name,code:error.code??null,eagerReads,reads,receiver,serializedKey}); }
    }};
  `;
}
async function outbound(request: Request) {
	calls.push({ url: request.url, redirect: request.redirect });
	const url = new URL(request.url);
	if (url.hostname !== "public-synthetic.invalid") {
		return new Response("PUBLIC denied", { status: 500 });
	}
	if (url.pathname === "/direct-manual-probe") {
		return new Response("PUBLIC redirect", {
			status: 302,
			headers: { Location: "https://public-forbidden-target.invalid/" },
		});
	}
	const kind: ExecutionClientKind = url.pathname.includes("/control-metadata")
		? "metadata"
		: url.pathname.includes("/internal/authority/")
			? "proof"
			: "registration";
	const body = await request.text();
	expect(body).not.toContain("PRIVATE KEY");
	// Verify actual Worker signatures and produce genuine PUBLIC synthetic signed replies.
	const signed = fixture.reply(kind, body);
	return status === 200
		? Response.json(signed)
		: new Response("PUBLIC forbidden redirect body", {
				status,
				headers: { Location: "https://public-forbidden-target.invalid/" },
			});
}
async function startWorker() {
	const bundled = await builder.build({
		stdin: {
			contents: workerSource(),
			resolveDir: fileURLToPath(new URL(".", import.meta.url)),
			sourcefile: "PUBLIC-synthetic-client-worker.ts",
			loader: "ts",
		},
		bundle: true,
		write: false,
		format: "esm",
		platform: "neutral",
		mainFields: ["module", "main"],
		target: "es2022",
		external: ["node:*"],
		tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
	});
	worker = new mf.Miniflare({
		modules: true,
		script: bundled.outputFiles[0].text,
		compatibilityDate: "2025-04-02",
		compatibilityFlags: ["nodejs_compat"],
		log: new mf.Log(mf.LogLevel.NONE),
		outboundService: outbound,
	});
}
function clientWorkerTests() {
	beforeAll(startWorker, 30000);
	afterAll(async () => {
		if (worker) {
			await worker.dispose();
		}
	});
	describe.each(["proof", "metadata", "registration"] as const)(
		"actual Miniflare %s client with fake outbound only",
		(kind) => {
			it.each([200, 301, 302, 303, 307, 308, 399])(
				"uses manual transport at status %s without replay or redirect dispatch",
				async (value) => {
					status = value;
					calls = [];
					const response = await worker.dispatchFetch(
						`https://owned-client-fixture.invalid/${kind}`,
					);
					const result = (await response.json()) as {
						ok: boolean;
						name?: string;
						code?: string;
						eagerReads: number;
						reads: number;
						receiver: boolean;
						serializedKey: boolean;
					};
					expect(calls).toHaveLength(1);
					expect(new URL(calls[0].url).hostname).toBe(
						"public-synthetic.invalid",
					);
					expect(result).toMatchObject({
						ok: value === 200,
						eagerReads: 0,
						receiver: true,
						serializedKey: false,
					});
					if (value !== 200) {
						if (kind === "proof") {
							expect(result.name).toBe("TypeError");
						} else {
							expect(result.code).toBe(
								kind === "metadata"
									? "EXECUTION_CONTROL_METADATA_UNAVAILABLE"
									: "EXECUTION_REGISTRATION_UNCERTAIN",
							);
						}
					}
				},
			);
		},
	);
	it.each(["proof", "metadata"] as const)(
		"actual Miniflare %s live getter revokes before any outbound dispatch",
		async (kind) => {
			status = 200;
			calls = [];
			const response = await worker.dispatchFetch(
				`https://owned-client-fixture.invalid/${kind}?revoke=1`,
			);
			expect(await response.json()).toMatchObject({
				ok: false,
				eagerReads: 0,
				reads: 1,
				receiver: true,
				serializedKey: false,
			});
			expect(calls).toHaveLength(0);
		},
	);
	it("uses the existing pinned Wrangler/Miniflare dependency without additions", () => {
		const pkg = wrangler("./package.json") as {
			version: string;
			dependencies: { miniflare: string };
		};
		expect(pkg.version).toBe("4.77.0");
		expect(pkg.dependencies.miniflare).toBe("4.20260317.2");
	});
	it("directly proves pinned workerd rejects error redirect mode before outbound", async () => {
		calls = [];
		const response = await worker.dispatchFetch(
			"https://owned-client-fixture.invalid/probe-error-mode",
		);
		expect(await response.json()).toEqual({
			rejected: true,
			redirectOptionRejected: true,
		});
		expect(calls).toHaveLength(0);
	});
	it("proves actual manual behavior despite MF service-bridge Request normalization", async () => {
		calls = [];
		const response = await worker.dispatchFetch(
			"https://owned-client-fixture.invalid/probe-manual-mode",
		);
		expect(await response.json()).toEqual({ status: 302, redirected: false });
		expect(calls).toHaveLength(1);
		// MF reconstructs the Node service Request with default follow; this is NOT the original init.
		// Node tests assert original init.manual; this actual-engine probe proves no redirect following.
		expect(calls[0].redirect).toBe("follow");
	});
}
clientWorkerTests();
