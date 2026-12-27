"use client";

import { Tabs } from "@base-ui/react/tabs";
import { ArrowRight } from "lucide-react";
import Link from "next/link";

import { useAppConfig } from "@/lib/config";

import { CodeBlock } from "./code-block";

interface ConsolePart {
	id: string;
	label: string;
	/** The lines of ploy.yaml that turn this part on. */
	yaml: string;
	file: string;
	code: string;
	outcome: string;
	link: { label: string; href: string } | { label: string; docsPath: string };
}

const parts: ConsolePart[] = [
	{
		id: "website",
		label: "Website",
		yaml: `kind: nextjs
build: pnpm build
db:
  DB: default`,
		file: "app/page.tsx",
		code: `import { getPloyContext } from "@meetploy/nextjs";

export default async function HelpCenter() {
  const { env } = getPloyContext();
  const { results } = await env.DB
    .prepare("SELECT slug, title FROM articles")
    .all();

  return <ArticleList articles={results} />;
}`,
		outcome:
			"Push to your main branch and the site is live. Push any other branch and it gets its own URL.",
		link: { label: "Push to deploy", href: "/features/auto-deploys" },
	},
	{
		id: "agent",
		label: "Agent",
		yaml: `ai: true`,
		file: "app/agent.ts",
		code: `export async function draftReply(env: PloyEnv, question: string) {
  const articles = await searchArticles(env.DB, question);

  return await env.AI.run("auto", {
    messages: [
      { role: "system", content: "Answer from these articles." },
      { role: "user", content: \`\${articles}\\n\\n\${question}\` },
    ],
  });
}`,
		outcome:
			"Model calls use a token Ploy manages for this deployment, so there is no provider key in your repository.",
		link: { label: "AI gateway", href: "/features/ai" },
	},
	{
		id: "cron",
		label: "Cron",
		yaml: `cron:
  DAILY_DIGEST: "0 9 * * *"`,
		file: "app/ploy.ts",
		code: `export default {
  async scheduled(event, env) {
    const teams = await listTeams(env.DB);

    await env.DIGESTS.sendBatch(
      teams.map((team) => ({ payload: { teamId: team.id } })),
    );
  },
} satisfies Ploy;`,
		outcome:
			"Runs at 09:00 UTC every day and hands one message per team to the queue.",
		link: { label: "Cron and timers", href: "/features/cron" },
	},
	{
		id: "queue",
		label: "Queue",
		yaml: `queue:
  DIGESTS: digests`,
		file: "app/ploy.ts",
		code: `export default {
  async message(event, env) {
    const digest = await buildDigest(env.DB, event.payload.teamId);

    // If this throws, Ploy delivers the message again.
    await env.EMAIL.send({
      to: digest.recipients,
      subject: "Yesterday in support",
      text: digest.text,
    });
  },
} satisfies Ploy;`,
		outcome:
			"One failing team does not hold up the rest. After three failed deliveries the message is set aside and you get an alert.",
		link: { label: "Queues", href: "/features/queues" },
	},
	{
		id: "email",
		label: "Email",
		yaml: `email:
  binding: EMAIL
  from: "support@acme.ploy.email"
  receive:
    - "support@acme.ploy.email"`,
		file: "app/ploy.ts",
		code: `export default {
  async email(message, env) {
    await env.ANSWER_TICKET.trigger({
      from: message.from,
      subject: message.headers.get("subject"),
      body: await new Response(message.raw).text(),
    });
  },
} satisfies Ploy;`,
		outcome:
			"Mail to that address runs this handler, which starts the workflow below.",
		link: { label: "Email docs", docsPath: "/email/workers" },
	},
	{
		id: "workflow",
		label: "Workflow",
		yaml: `workflow:
  ANSWER_TICKET: answer_ticket`,
		file: "app/ploy.ts",
		code: `export default {
  workflows: {
    answer_ticket: {
      handler: async ({ input, env, step }) => {
        const ticket = await step.run("save", () =>
          saveTicket(env.DB, input),
        );
        const reply = await step.run("draft", () =>
          draftReply(env, ticket.question),
        );
        await step.run("send", () => sendReply(env, ticket, reply));
      },
    },
  },
} satisfies Ploy;`,
		outcome:
			"If the draft fails, only the draft runs again. The ticket is already saved.",
		link: { label: "Durable workflows", href: "/features/workflows" },
	},
];

function YamlLines({ yaml }: { yaml: string }) {
	return yaml.split("\n").map((line) => {
		const [, key, value] = /^(\s*(?:- )?[\w-]*:?)(.*)$/.exec(line) ?? [
			line,
			line,
			"",
		];
		return (
			<span key={line} className="block whitespace-pre">
				{key}
				<span className="text-emerald-700 dark:text-emerald-400">{value}</span>
			</span>
		);
	});
}

/**
 * One example project: its ploy.yaml on the left, and the code each entry runs
 * on the right. Every panel stays mounted in the same grid cell, so switching
 * never changes the height and all of the code is in the server-rendered HTML.
 */
export function ProjectConsole() {
	const { docsUrl } = useAppConfig();

	return (
		<Tabs.Root
			defaultValue="agent"
			orientation="vertical"
			className="relative grid border border-border bg-background lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
		>
			<div className="flex flex-col border-b border-border bg-muted/40 lg:border-b-0 lg:border-r">
				<div className="border-b border-border px-5 py-3 font-mono text-xs text-muted-foreground">
					ploy.yaml
				</div>
				<Tabs.List
					aria-label="Parts of the example project"
					className="flex flex-col py-2"
				>
					{parts.map((part) => (
						<Tabs.Tab
							key={part.id}
							value={part.id}
							aria-label={part.label}
							className="group flex w-full cursor-pointer items-start justify-between gap-4 border-l-2 border-transparent px-5 py-2 text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[active]:border-chart-2 data-[active]:bg-background"
						>
							<code className="min-w-0 overflow-hidden font-mono text-[0.8125rem] leading-6">
								<YamlLines yaml={part.yaml} />
							</code>
							<span className="shrink-0 text-xs leading-6 text-muted-foreground group-data-[active]:font-semibold group-data-[active]:text-foreground">
								{part.label}
							</span>
						</Tabs.Tab>
					))}
				</Tabs.List>
			</div>

			<div className="grid min-w-0">
				{parts.map((part) => (
					<Tabs.Panel
						key={part.id}
						value={part.id}
						keepMounted
						tabIndex={-1}
						className="col-start-1 row-start-1 flex min-w-0 flex-col outline-none data-[ending-style]:invisible data-[hidden]:invisible [&[hidden]]:flex"
					>
						<div className="border-b border-border px-5 py-3 font-mono text-xs text-muted-foreground">
							{part.file}
						</div>
						<CodeBlock code={part.code} className="flex-1 px-5 py-5" />
						<div className="flex flex-col gap-3 border-t border-border px-5 py-4 sm:flex-row sm:items-end sm:justify-between sm:gap-8">
							<p className="text-pretty text-sm leading-relaxed">
								{part.outcome}
							</p>
							<Link
								href={
									"href" in part.link
										? part.link.href
										: `${docsUrl}${part.link.docsPath}`
								}
								className="inline-flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
							>
								{part.link.label}
								<ArrowRight className="size-3.5" />
							</Link>
						</div>
					</Tabs.Panel>
				))}
			</div>
		</Tabs.Root>
	);
}
