import { getSandbox, type SandboxNamespace } from "@meetploy/start";

import type { Ploy } from "@meetploy/types";

interface Env {
	Sandbox: SandboxNamespace;
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const id = url.searchParams.get("id") ?? "default";
		const sandbox = getSandbox(env.Sandbox, id);

		// Run an arbitrary command: GET /exec?id=...&cmd=...
		if (url.pathname === "/exec") {
			const cmd = url.searchParams.get("cmd") ?? "echo hello from ploy sandbox";
			const result = await sandbox.exec(cmd);
			return Response.json(result);
		}

		// Write then read a file back: GET /file?id=...
		if (url.pathname === "/file") {
			await sandbox.writeFile("note.txt", "written by the worker\n");
			const { content } = await sandbox.readFile("note.txt");
			return Response.json({ content });
		}

		// Clone a repo into the sandbox: POST /git { repo, branch? }
		if (url.pathname === "/git" && request.method === "POST") {
			const body = await request.json();
			const { repo, branch } = body as { repo: string; branch?: string };
			await sandbox.gitCheckout(repo, { branch, depth: 1 });
			const list = await sandbox.listFiles(".");
			return Response.json({ files: list });
		}

		// Run the soulforge agent headlessly and stream its output. The AI
		// gateway base URL + API key are injected by the sandbox AI binding
		// (needs `ai: true` in ploy.yaml). soulforge reaches the Ploy gateway via
		// its OpenAI-compatible provider (OPENAI_BASE_URL/OPENAI_API_KEY are
		// injected), so a bare model name is routed through it: `?model=gpt-5.5`
		// becomes `--model openai/gpt-5.5`. Pass a `provider/model` to override.
		// GET /soulforge?id=...&task=...&model=gpt-5.5
		if (url.pathname === "/soulforge") {
			const task = url.searchParams.get("task") ?? "summarize this repository";
			const requested = url.searchParams.get("model") ?? "claude-sonnet-4-6";
			const model = requested.includes("/") ? requested : `openai/${requested}`;
			const stream = await sandbox.execStream(
				`soulforge --headless --quiet --model ${JSON.stringify(model)} ${JSON.stringify(task)}`,
			);
			return new Response(stream, {
				headers: { "Content-Type": "text/plain; charset=utf-8" },
			});
		}

		// Persistent session: env + cwd survive across exec calls. GET /session?id=...
		if (url.pathname === "/session") {
			const session = await sandbox.createSession({
				cwd: "/tmp",
				env: { GREETING: "hello from a session" },
			});
			await session.exec("echo started > log.txt");
			const greeting = await session.exec("echo $GREETING");
			const log = await session.exec("cat /tmp/log.txt");
			return Response.json({
				sessionId: session.sessionId,
				greeting: greeting.stdout.trim(),
				log: log.stdout.trim(),
			});
		}

		// Tear the sandbox down: POST /destroy?id=...
		if (url.pathname === "/destroy" && request.method === "POST") {
			await sandbox.destroy();
			return Response.json({ success: true });
		}

		return new Response(
			"Sandbox example - endpoints: /exec, /file, POST /git, /soulforge, POST /destroy",
			{ headers: { "Content-Type": "text/plain" } },
		);
	},
} satisfies Ploy<Env>;
