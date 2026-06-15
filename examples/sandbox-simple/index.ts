export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const id = url.searchParams.get("id") ?? "default";
		const sandbox = env.SANDBOX.get(id);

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

		// Start a long-running command in the background and return its handle
		// immediately; the process keeps running after this response is sent.
		// GET /process/start?id=...&cmd=...
		if (url.pathname === "/process/start") {
			const cmd =
				url.searchParams.get("cmd") ??
				"for i in $(seq 1 30); do echo tick-$i; sleep 1; done";
			const proc = await sandbox.startProcess(cmd);
			return Response.json(proc);
		}

		// List background processes, or fetch one with ?pid=<processId>.
		// GET /process/list?id=...
		if (url.pathname === "/process/list") {
			const processId = url.searchParams.get("pid");
			if (processId) {
				return Response.json(await sandbox.getProcess(processId));
			}
			return Response.json({ processes: await sandbox.listProcesses() });
		}

		// Stream a background process's output live until it exits.
		// GET /process/logs?id=...&pid=<processId>
		if (url.pathname === "/process/logs") {
			const processId = url.searchParams.get("pid");
			if (!processId) {
				return new Response("pid query param is required", { status: 400 });
			}
			const stream = await sandbox.streamProcessLogs(processId);
			return new Response(stream, {
				headers: { "Content-Type": "text/plain; charset=utf-8" },
			});
		}

		// Kill a background process: POST /process/kill?id=...&pid=<processId>
		if (url.pathname === "/process/kill" && request.method === "POST") {
			const processId = url.searchParams.get("pid");
			if (!processId) {
				return new Response("pid query param is required", { status: 400 });
			}
			await sandbox.killProcess(processId);
			return Response.json({ success: true });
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
			"Sandbox example - endpoints: /exec, /file, POST /git, /soulforge, /process/start, /process/list, /process/logs, POST /process/kill, /session, POST /destroy",
			{ headers: { "Content-Type": "text/plain" } },
		);
	},
} satisfies Ploy;
