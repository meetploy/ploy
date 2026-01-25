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
			className="w-full py-12 md:py-24 lg:py-32 bg-white dark:bg-black"
			id="faq"
		>
			<div className="container mx-auto px-4 md:px-6">
				{/* Heading */}
				<div className="flex flex-col items-center justify-center space-y-4 text-center">
					<div className="space-y-2">
						<h2 className="text-3xl font-bold tracking-tighter sm:text-4xl md:text-5xl dark:text-white">
							Frequently Asked Questions
						</h2>
						<p className="max-w-[700px] text-gray-500 md:text-xl/relaxed lg:text-base/relaxed xl:text-xl/relaxed dark:text-gray-400">
							Everything you need to know about self-hosting, pricing, and
							getting started.
						</p>
					</div>
				</div>

				{/* Accordion */}
				<div className="mx-auto max-w-3xl mt-8">
					<Accordion
						type="single"
						collapsible
						className="w-full"
						defaultValue="item-1"
					>
						{/* Item 1 – differentiation */}
						<AccordionItem value="item-1" className="py-2">
							<AccordionTrigger className="text-lg font-medium leading-6 dark:text-gray-200 hover:no-underline">
								What makes Ploy different from Vercel?
							</AccordionTrigger>
							<AccordionContent className="text-gray-500 dark:text-gray-400">
								<p>Unlike Vercel, we offer:</p>
								<ul className="list-disc pl-6 mt-2 space-y-1">
									<li>
										Full <strong>self‑hosting</strong> capability – deploy on
										your own infrastructure, free forever
									</li>
									<li>
										<strong>No vendor lock-in</strong> – run on bare metal, AWS,
										GCP, Azure, or any cloud of your choice
									</li>
									<li>
										<strong>Cloudflare Workers API</strong> syntax for
										serverless functions with familiar developer experience
									</li>
									<li>
										<strong>True serverless</strong> infrastructure with
										automatic scaling on any platform
									</li>
								</ul>
							</AccordionContent>
						</AccordionItem>

						{/* Item 2 – frameworks */}
						<AccordionItem value="item-2" className="py-2">
							<AccordionTrigger className="text-lg font-medium leading-6 dark:text-gray-200 hover:no-underline">
								What frameworks do you support?
							</AccordionTrigger>
							<AccordionContent className="text-gray-500 dark:text-gray-400">
								We have first-class support for <strong>Next.js</strong> with
								both Pages Router and App Router. API workers follow{" "}
								<strong>Cloudflare Workers</strong> syntax, making it easy to
								migrate or use familiar patterns. Support for other frameworks
								like Remix, SvelteKit, and Astro is coming soon.
							</AccordionContent>
						</AccordionItem>

						{/* Item 3 – preview deployments */}
						<AccordionItem value="item-3" className="py-2">
							<AccordionTrigger className="text-lg font-medium leading-6 dark:text-gray-200 hover:no-underline">
								How do preview deployments work?
							</AccordionTrigger>
							<AccordionContent className="text-gray-500 dark:text-gray-400">
								Every pull request automatically gets its own unique preview
								URL. Changes are deployed instantly, allowing you to test and
								share your work before merging. Preview deployments are isolated
								from production and can use separate environment variables.
							</AccordionContent>
						</AccordionItem>

						{/* Item 4 – pricing */}
						<AccordionItem value="item-4" className="py-2">
							<AccordionTrigger className="text-lg font-medium leading-6 dark:text-gray-200 hover:no-underline">
								How much does it cost?
							</AccordionTrigger>
							<AccordionContent className="text-gray-500 dark:text-gray-400">
								<p>Our pricing is simple and transparent:</p>
								<ul className="list-disc pl-6 mt-2 space-y-1">
									<li>
										<strong>Free Tier:</strong> Perfect for small projects and
										testing. Includes unlimited preview deployments and basic
										analytics.
									</li>
									<li>
										<strong>Pro – $20/month:</strong> For production apps with
										higher traffic. Includes custom domains, advanced analytics,
										and priority support.
									</li>
									<li>
										<strong>Enterprise:</strong> Custom infrastructure,
										dedicated support, SLA guarantees, and volume pricing.
										Contact us for a tailored quote.
									</li>
									<li>
										<strong>Self‑host:</strong> Deploy Ploy on your own
										infrastructure — completely free and open source forever.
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
