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
			const { repo, branch } = (await request.json()) as {
				repo: string;
				branch?: string;
			};
			await sandbox.gitCheckout(repo, { branch, depth: 1 });
			const list = await sandbox.listFiles(".");
			return Response.json({ files: list });
		}

		// Run soulforge on a task and stream its output: GET /soulforge?id=...&task=...
		if (url.pathname === "/soulforge") {
			const task = url.searchParams.get("task") ?? "summarize this repository";
			const stream = await sandbox.execStream(
				`soulforge run ${JSON.stringify(task)}`,
			);
			return new Response(stream, {
				headers: { "Content-Type": "text/plain; charset=utf-8" },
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
