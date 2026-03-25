import { useState } from "react";

function ResponsePanel({ title, body }: { title: string; body: string }) {
	return (
		<div className="rounded-2xl border border-white/10 bg-slate-950/70 p-4 shadow-[0_24px_80px_rgba(15,23,42,0.35)]">
			<p className="text-xs font-semibold uppercase tracking-[0.24em] text-cyan-300/80">
				{title}
			</p>
			<pre className="mt-3 overflow-x-auto whitespace-pre-wrap text-sm leading-6 text-slate-200">
				{body}
			</pre>
		</div>
	);
}

function ActionButton({
	label,
	onClick,
	disabled,
}: {
	label: string;
	onClick: () => Promise<void>;
	disabled: boolean;
}) {
	return (
		<button
			className="rounded-full border border-cyan-300/30 bg-cyan-300/10 px-4 py-2 text-sm font-semibold text-cyan-100 transition hover:border-cyan-200/60 hover:bg-cyan-300/20 disabled:cursor-wait disabled:opacity-60"
			disabled={disabled}
			onClick={() => {
				void onClick();
			}}
			type="button"
		>
			{disabled ? "Working..." : label}
		</button>
	);
}

function formatJson(value: unknown) {
	return JSON.stringify(value, null, 2);
}

function App() {
	const [helloResponse, setHelloResponse] = useState<string>(
		"Click “Call API route” to fetch the Worker response.",
	);
	const [userResponse, setUserResponse] = useState<string>(
		"Create a test user, then fetch it back from the database.",
	);
	const [loadingKey, setLoadingKey] = useState<string | null>(null);

	async function runAction<T>(
		key: string,
		request: () => Promise<T>,
		setter: (value: string) => void,
	) {
		setLoadingKey(key);
		try {
			const result = await request();
			setter(formatJson(result));
		} catch (error) {
			setter(
				formatJson({
					error: error instanceof Error ? error.message : String(error),
				}),
			);
		} finally {
			setLoadingKey((current) => (current === key ? null : current));
		}
	}

	return (
		<div className="min-h-screen">
			<div className="mx-auto flex min-h-screen max-w-6xl flex-col px-6 py-10 sm:px-8 lg:px-10">
				<header className="overflow-hidden rounded-[2rem] border border-white/10 bg-slate-950/55 p-8 shadow-[0_32px_120px_rgba(15,23,42,0.45)] backdrop-blur xl:p-10">
					<div className="grid gap-10 lg:grid-cols-[1.35fr_0.9fr]">
						<div>
							<p className="text-sm font-semibold uppercase tracking-[0.28em] text-cyan-300/80">
								Ploy Cloudflare Vite Example
							</p>
							<h1 className="mt-4 max-w-3xl font-[var(--font-display)] text-4xl font-semibold tracking-tight text-white sm:text-5xl">
								Static pages, Worker APIs, and Ploy DB in one Vite app
							</h1>
							<p className="mt-5 max-w-2xl text-base leading-8 text-slate-300 sm:text-lg">
								This example shows the exact deployment model we want people to
								copy: a static Vite frontend, API routes running in Cloudflare
								Workers, uploaded assets, and a database-backed mutation path.
							</p>
							<div className="mt-8 flex flex-wrap gap-3 text-sm text-slate-200">
								<span className="rounded-full border border-emerald-400/25 bg-emerald-400/10 px-4 py-2">
									SSG asset routing
								</span>
								<span className="rounded-full border border-cyan-400/25 bg-cyan-400/10 px-4 py-2">
									Cloudflare Worker API
								</span>
								<span className="rounded-full border border-amber-400/25 bg-amber-400/10 px-4 py-2">
									Ploy DB binding
								</span>
							</div>
						</div>

						<div className="grid gap-4 rounded-[1.5rem] border border-white/10 bg-white/5 p-5">
							<div className="rounded-2xl border border-white/10 bg-slate-900/80 p-4">
								<p className="text-xs font-semibold uppercase tracking-[0.24em] text-slate-400">
									Request path
								</p>
								<p className="mt-2 text-lg text-white" data-testid="pathname">
									{window.location.pathname}
								</p>
							</div>
							<div className="rounded-2xl border border-white/10 bg-slate-900/80 p-4">
								<p className="text-xs font-semibold uppercase tracking-[0.24em] text-slate-400">
									What to try
								</p>
								<ul className="mt-3 space-y-3 text-sm leading-6 text-slate-300">
									<li>Call the Worker route directly from the UI.</li>
									<li>
										Create a test user, with migrations run inline if needed.
									</li>
									<li>Fetch the latest saved user back from Ploy DB.</li>
								</ul>
							</div>
						</div>
					</div>
				</header>

				<main className="mt-8 grid gap-6 lg:grid-cols-[1.05fr_0.95fr]">
					<section className="rounded-[1.75rem] border border-white/10 bg-slate-950/60 p-6 backdrop-blur">
						<div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
							<div>
								<p className="text-sm font-semibold uppercase tracking-[0.24em] text-cyan-300/80">
									Worker API
								</p>
								<h2 className="mt-2 text-2xl font-semibold text-white">
									Invoke an API route from the client
								</h2>
								<p className="mt-2 max-w-xl text-sm leading-7 text-slate-300">
									This fetch hits the Worker route directly and renders the JSON
									response inline so the example feels alive immediately.
								</p>
							</div>
							<ActionButton
								disabled={loadingKey === "hello"}
								label="Call API route"
								onClick={async () => {
									await runAction(
										"hello",
										async () => {
											const response = await fetch("/api/hello");
											return await response.json();
										},
										setHelloResponse,
									);
								}}
							/>
						</div>
						<div className="mt-5">
							<ResponsePanel body={helloResponse} title="Worker response" />
						</div>
					</section>

					<section className="rounded-[1.75rem] border border-white/10 bg-slate-950/60 p-6 backdrop-blur">
						<p className="text-sm font-semibold uppercase tracking-[0.24em] text-amber-300/80">
							Full stack demo
						</p>
						<h2 className="mt-2 text-2xl font-semibold text-white">
							Use Ploy DB from the Worker
						</h2>
						<p className="mt-2 max-w-xl text-sm leading-7 text-slate-300">
							The create action will ensure the table exists before inserting a
							test row. The second action fetches the latest user so you can see
							the read path work too.
						</p>
						<div className="mt-5 flex flex-wrap gap-3">
							<ActionButton
								disabled={loadingKey === "create-user"}
								label="Create test user"
								onClick={async () => {
									await runAction(
										"create-user",
										async () => {
											const response = await fetch("/api/users/test", {
												method: "POST",
											});
											return await response.json();
										},
										setUserResponse,
									);
								}}
							/>
							<ActionButton
								disabled={loadingKey === "get-user"}
								label="Get latest user"
								onClick={async () => {
									await runAction(
										"get-user",
										async () => {
											const response = await fetch("/api/users/latest");
											return await response.json();
										},
										setUserResponse,
									);
								}}
							/>
						</div>
						<div className="mt-5">
							<ResponsePanel body={userResponse} title="Database response" />
						</div>
					</section>
				</main>
			</div>
		</div>
	);
}

export default App;
