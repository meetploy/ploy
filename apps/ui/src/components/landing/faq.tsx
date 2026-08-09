"use client";

import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
} from "@meetploy/storybook";

export function Faq() {
	return (
		<section
			className="w-full border-t border-border py-12 md:py-24 lg:py-32"
			id="faq"
		>
			<div className="container mx-auto px-4 md:px-6">
				<div className="flex flex-col items-center justify-center space-y-4 text-center">
					<div className="space-y-2">
						<p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
							FAQ
						</p>
						<h2 className="text-3xl font-bold tracking-tight sm:text-4xl md:text-5xl">
							Questions teams ask before they commit
						</h2>
						<p className="mx-auto max-w-[700px] text-muted-foreground md:text-xl/relaxed lg:text-base/relaxed xl:text-xl/relaxed">
							How agents run, where your data lives, and what it costs.
						</p>
					</div>
				</div>

				<div className="mx-auto mt-8 max-w-3xl">
					<Accordion
						multiple={false}
						className="w-full"
						defaultValue={["item-1"]}
					>
						<AccordionItem value="item-1" className="py-2">
							<AccordionTrigger className="text-lg font-medium leading-6 hover:no-underline">
								What makes Ploy different from Vercel?
							</AccordionTrigger>
							<AccordionContent className="text-muted-foreground">
								<p>
									Vercel is built for request/response apps. Agents behave
									differently, so Ploy adds:
								</p>
								<ul className="mt-2 list-disc space-y-1 pl-6">
									<li>
										<strong>Durable workflows</strong> — runs that outlive a
										single request, retry failed steps, and resume after a
										deploy
									</li>
									<li>
										<strong>Sandboxes</strong> — isolated environments for
										executing code your agent wrote
									</li>
									<li>
										<strong>Per-agent state</strong> — a SQLite database, cache,
										and file storage attached to each project
									</li>
									<li>
										<strong>Full self-hosting</strong> — run the entire platform
										on your own infrastructure, free forever
									</li>
								</ul>
							</AccordionContent>
						</AccordionItem>

						<AccordionItem value="item-2" className="py-2">
							<AccordionTrigger className="text-lg font-medium leading-6 hover:no-underline">
								Can an agent run longer than a normal serverless function?
							</AccordionTrigger>
							<AccordionContent className="text-muted-foreground">
								Yes. Long runs belong in a workflow, not a request handler. A
								workflow is made of steps, and each step is durably persisted as
								it completes. If a step throws, only that step retries — three
								times with exponential backoff by default, configurable per
								workflow — and the work before it is not repeated. You can
								inspect every step of a run in the dashboard.
							</AccordionContent>
						</AccordionItem>

						<AccordionItem value="item-3" className="py-2">
							<AccordionTrigger className="text-lg font-medium leading-6 hover:no-underline">
								Is it safe to execute code my agent generated?
							</AccordionTrigger>
							<AccordionContent className="text-muted-foreground">
								Run it in a sandbox. Sandboxes are isolated, long-lived
								environments with their own filesystem, where your worker can
								run shell commands, clone repositories, and stream output. Each
								one is addressed by id, so you can keep a sandbox around across
								requests for a single agent session or start a fresh one per
								task.
							</AccordionContent>
						</AccordionItem>

						<AccordionItem value="item-4" className="py-2">
							<AccordionTrigger className="text-lg font-medium leading-6 hover:no-underline">
								Which models can I call?
							</AccordionTrigger>
							<AccordionContent className="text-muted-foreground">
								Add <code>ai: true</code> to your <code>ploy.yaml</code> and
								your worker gets an <code>env.AI</code> binding — call{" "}
								<code>env.AI.run(model, inputs)</code> directly. The binding is
								OpenAI-compatible, so if you would rather use an existing SDK,
								point it at the injected base URL and token instead. Those
								credentials are managed per deployment, so your agents never
								carry their own provider keys.
							</AccordionContent>
						</AccordionItem>

						<AccordionItem value="item-5" className="py-2">
							<AccordionTrigger className="text-lg font-medium leading-6 hover:no-underline">
								Can we run this inside our own infrastructure?
							</AccordionTrigger>
							<AccordionContent className="text-muted-foreground">
								Yes. Ploy is open source and self-hostable on bare metal, AWS,
								GCP, Azure, or anywhere you run containers. Prompts, traces, and
								agent state stay in your own database — useful when data
								residency or procurement rules out a managed vendor. The managed
								cloud runs the same code, so moving between them is not a
								rewrite.
							</AccordionContent>
						</AccordionItem>

						<AccordionItem value="item-6" className="py-2">
							<AccordionTrigger className="text-lg font-medium leading-6 hover:no-underline">
								How much does it cost?
							</AccordionTrigger>
							<AccordionContent className="text-muted-foreground">
								<ul className="mt-2 list-disc space-y-1 pl-6">
									<li>
										<strong>Free:</strong> for prototypes and side projects,
										including unlimited preview deployments
									</li>
									<li>
										<strong>Pro — $10/month:</strong> production agents, custom
										domains, higher concurrency, and 90-day retention
									</li>
									<li>
										<strong>Enterprise:</strong> dedicated infrastructure, SLAs,
										and volume pricing
									</li>
									<li>
										<strong>Self-host:</strong> free and open source, forever
									</li>
								</ul>
							</AccordionContent>
						</AccordionItem>
					</Accordion>
				</div>
			</div>
		</section>
	);
}
