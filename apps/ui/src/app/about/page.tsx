import Link from "next/link";

import {
	featureCategories,
	featureList,
} from "@/app/features/[slug]/_data/features";
import CallToAction from "@/components/landing/cta";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { FactTable } from "@/components/marketing/fact-table";
import { JsonLd } from "@/components/seo/json-ld";
import { getConfig } from "@/lib/config-server";
import { AI_USAGE_TERMS } from "@/lib/pricing";
import {
	breadcrumbList,
	canonical,
	SITE_DESCRIPTION,
	SITE_ENTITY,
	SITE_LEGAL_NAME,
	SITE_NAME,
	SITE_URL,
} from "@/lib/seo";

import type { Metadata } from "next";

const title = "About Ploy: the open-source serverless cloud";
const description =
	"What Ploy is, what it includes, how it is licensed, and who builds it. Ploy is an open-source, agent-first deployment platform for websites, apps, and AI agents, built by Ploy, Inc.";

export const metadata: Metadata = {
	title: `${title} | ${SITE_NAME}`,
	description,
	alternates: { canonical: canonical("/about") },
	openGraph: {
		title,
		description,
		type: "website",
		images: ["/opengraph.png?v=1"],
		url: canonical("/about"),
	},
};

export default function AboutPage() {
	const config = getConfig();
	const sameAs = [config.githubUrl, config.twitterUrl, config.discordUrl];

	return (
		<>
			<JsonLd
				id="ld-about-breadcrumb"
				data={breadcrumbList([{ name: "About", path: "/about" }])}
			/>
			<JsonLd
				id="ld-about"
				data={{
					"@context": "https://schema.org",
					"@type": "AboutPage",
					url: canonical("/about"),
					name: title,
					mainEntity: {
						"@type": "Organization",
						name: SITE_NAME,
						alternateName: ["Ploy Cloud", "meetploy", "Ploy serverless cloud"],
						legalName: SITE_LEGAL_NAME,
						url: SITE_URL,
						logo: canonical("/logo.png"),
						description: SITE_DESCRIPTION,
						email: "contact@meetploy.com",
						sameAs,
					},
				}}
			/>
			<Navbar />
			<main className="min-h-screen bg-background pt-24">
				<article className="mx-auto max-w-3xl px-4 py-16 sm:px-6 lg:px-8">
					<p className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
						About
					</p>
					<h1 className="mb-6 text-4xl font-bold tracking-tight md:text-5xl">
						About Ploy
					</h1>
					<p className="text-lg leading-relaxed text-muted-foreground">
						{SITE_ENTITY} You push code to git and Ploy builds it, deploys it,
						and runs it, with databases, queues, cron, durable workflows,
						storage, sandboxes, auth, and model access attached by a line of
						configuration. The same platform runs as a managed cloud at
						meetploy.com and on your own servers.
					</p>

					<h2 className="mb-4 mt-12 text-2xl font-bold tracking-tight">
						What is Ploy?
					</h2>
					<p className="mb-6 leading-relaxed text-muted-foreground">
						Ploy is a deployment platform and serverless runtime in one. A{" "}
						<code>ploy.yaml</code> file in a repository describes the build and
						the resources the project needs, and every push produces a
						deployment: the production branch goes live and every other branch
						gets a preview URL.
					</p>
					<FactTable
						columns={["", "Ploy"]}
						rows={[
							["Category", "Serverless cloud, platform as a service"],
							[
								"Runs",
								"Next.js, Vite, and TanStack Start apps, static sites, and TypeScript workers",
							],
							["Licence", "Open source, AGPLv3"],
							[
								"Hosting",
								"Managed cloud at meetploy.com, or self-hosted with Docker",
							],
							[
								"Pricing",
								`Free to self-host; managed cloud from $10 per month per organization after a 7-day free trial. ${AI_USAGE_TERMS}`,
							],
							["Deploys from", "GitHub, or Ploy Git with any git client"],
							["Company", SITE_LEGAL_NAME],
						]}
					/>

					<h2 className="mb-4 mt-12 text-2xl font-bold tracking-tight">
						What does Ploy include?
					</h2>
					<p className="mb-6 leading-relaxed text-muted-foreground">
						Each of these is part of the platform rather than an add-on, on the
						managed cloud and when self-hosted.
					</p>
					<div className="space-y-6">
						{featureCategories.map((category) => (
							<div key={category.id}>
								<h3 className="mb-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
									{category.title}
								</h3>
								<ul className="space-y-2">
									{featureList
										.filter((feature) => feature.category === category.id)
										.map((feature) => (
											<li key={feature.slug} className="leading-relaxed">
												<Link
													href={`/features/${feature.slug}`}
													className="font-medium underline underline-offset-4"
												>
													{feature.title}
												</Link>
												<span className="text-muted-foreground">
													: {feature.summary}
												</span>
											</li>
										))}
								</ul>
							</div>
						))}
					</div>

					<h2 className="mb-4 mt-12 text-2xl font-bold tracking-tight">
						Why is Ploy open source?
					</h2>
					<p className="leading-relaxed text-muted-foreground">
						A platform that runs your code, holds your data, and executes what
						your agents write should be inspectable. The whole of Ploy, the
						dashboard, API, builder, runtime, and the database, queue, and
						workflow services, is published under AGPLv3. You can read how each
						primitive works, run it inside your own infrastructure when data
						residency or procurement requires it, and move between self-hosted
						and managed without rewriting your app.
					</p>

					<h2 className="mb-4 mt-12 text-2xl font-bold tracking-tight">
						Who builds Ploy?
					</h2>
					<p className="leading-relaxed text-muted-foreground">
						Ploy is built by {SITE_LEGAL_NAME} together with its open-source
						contributors. Development happens in the open on{" "}
						<a
							href={config.githubUrl}
							target="_blank"
							rel="noopener noreferrer"
							className="underline underline-offset-4"
						>
							GitHub
						</a>
						, releases are recorded in the{" "}
						<Link href="/changelog" className="underline underline-offset-4">
							changelog
						</Link>
						, and the team is reachable on{" "}
						<a
							href={config.discordUrl}
							target="_blank"
							rel="noopener noreferrer"
							className="underline underline-offset-4"
						>
							Discord
						</a>{" "}
						and at{" "}
						<a
							href="mailto:contact@meetploy.com"
							className="underline underline-offset-4"
						>
							contact@meetploy.com
						</a>
						.
					</p>

					<h2 className="mb-4 mt-12 text-2xl font-bold tracking-tight">
						Where to go next
					</h2>
					<ul className="list-disc space-y-2 pl-5 leading-relaxed text-muted-foreground">
						<li>
							<Link href="/features" className="underline underline-offset-4">
								All features
							</Link>
						</li>
						<li>
							<Link href="/pricing" className="underline underline-offset-4">
								Pricing and plan limits
							</Link>
						</li>
						<li>
							<Link href="/compare" className="underline underline-offset-4">
								How Ploy compares
							</Link>{" "}
							and{" "}
							<Link
								href="/alternatives"
								className="underline underline-offset-4"
							>
								alternatives lists
							</Link>
						</li>
						<li>
							<a
								href={config.docsUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="underline underline-offset-4"
							>
								Documentation
							</a>
						</li>
					</ul>
				</article>

				<CallToAction />
			</main>
			<Footer />
		</>
	);
}
