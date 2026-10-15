---
id: "8"
slug: "sandboxes"
date: "2026-06-15"
title: "Sandboxes"
summary: "Workers can now run shell commands, read and write files, and check out git repositories in isolated, long-lived sandboxes. Add a sandbox binding to ploy.yaml and call env.SANDBOX.get(id) to reach the same sandbox across requests."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

Workers are small and request-scoped, which is what you want for serving traffic. It is not what you want when an AI agent needs to run generated code, a build step needs to install packages, or a job needs a working directory that survives between requests. **Sandboxes** give your worker an isolated environment for that work.

## Add a binding

```yaml
kind: dynamic
build: pnpm build
out: dist
sandbox:
  SANDBOX: default
```

Run `ploy types` to get the `SandboxBinding` type from `@meetploy/types`.

## Use it from a worker

A sandbox is identified by an id. It starts on first use and keeps its files between requests, so reusing the id returns the same environment.

```ts
const sandbox = env.SANDBOX.get("user-123");

await sandbox.writeFile("note.txt", "written by the worker\n");
const result = await sandbox.exec("cat note.txt && ls -la");
```

| Method                                | What it does                                  |
| ------------------------------------- | --------------------------------------------- |
| `exec` / `execStream`                 | Run a command, or stream its output           |
| `writeFile`, `readFile`, `deleteFile` | Work with files                               |
| `mkdir`, `listFiles`                  | Manage directories                            |
| `gitCheckout`                         | Clone a repository into the sandbox           |
| `setEnvVars`                          | Set environment variables for later commands  |
| `createSession`                       | Keep a working directory and env across calls |
| `destroy`                             | Tear the sandbox down                         |

Pair a sandbox with the built-in AI binding to let an agent write code and run it outside your worker.

---

**[Sandboxes docs →](https://docs.meetploy.com/sandboxes)** | **[AI docs →](https://docs.meetploy.com/ai)**
