"use client";

import { Github } from "lucide-react";
import Image from "next/image";

import { AgentSetupPill } from "@/components/shared/agent-setup-pill";
import { AuthLink } from "@/components/shared/auth-link";
import { TrackedLink } from "@/components/shared/tracked-link";
import { useAppConfig } from "@/lib/config";
import { SITE_ENTITY } from "@/lib/seo";

import { Button, Tag } from "@meetploy/storybook";

import { AnimatedGroup } from "./animated-group";
import { Navbar } from "./navbar";
import { ProjectConsole } from "./project-console";

const transitionVariants = {
	item: {
		hidden: {
			opacity: 0,
			filter: "blur(12px)",
			y: 12,
		},
		visible: {
			opacity: 1,
			filter: "blur(0px)",
			y: 0,
			transition: {
				type: "spring",
				bounce: 0.3,
				duration: 1.5,
			},
		},
	},
};

export function Hero({
	navbarOnly,
	children,
}: {
	navbarOnly?: boolean;
	children?: React.ReactNode;
}) {
	const config = useAppConfig();

	return (
		<>
			<Navbar>{children}</Navbar>
			{!navbarOnly && (
				<main className="overflow-hidden">
					<section className="relative pb-20 pt-28 md:pb-28 md:pt-40">
						<div
							aria-hidden
							className="absolute inset-0 -z-10 size-full bg-[linear-gradient(to_right,var(--border)_1px,transparent_1px),linear-gradient(to_bottom,var(--border)_1px,transparent_1px)] bg-[size:64px_64px] opacity-40 [mask-image:radial-gradient(ellipse_at_top,black_10%,transparent_70%)]"
						/>
						<div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
							<AnimatedGroup
								variants={transitionVariants}
								animateOnMount={false}
							>
								<TrackedLink
									href={config.githubUrl ?? ""}
									location="hero"
									target="_blank"
									className="inline-block"
								>
									<Tag
										icon={<Github />}
										variant="default"
										className="cursor-pointer transition-colors hover:border-foreground/25"
									>
										Open source · Self-host or cloud
									</Tag>
								</TrackedLink>
								<h1 className="mt-8 text-4xl font-bold leading-[1.05] tracking-tight sm:text-6xl lg:text-7xl">
									<span className="block text-balance">
										Deploy websites and agents.
									</span>{" "}
									<span className="block text-balance">
										Let agents do the deploying.
									</span>
								</h1>
								<p className="mt-8 max-w-2xl text-pretty text-lg leading-relaxed text-muted-foreground">
									{SITE_ENTITY} Crons, queues, and durable workflows come with
									every project, on our cloud or on your own servers. On our
									cloud, email is built in too.
								</p>
							</AnimatedGroup>

							<div className="mt-10 flex flex-wrap items-center gap-4">
								<Button
									size="lg"
									render={
										<AuthLink
											href="/signup"
											ctaId="deploy_first_agent"
											ctaLocation="hero"
											ctaText="Start deploying"
										/>
									}
								>
									Start deploying
								</Button>
								<Button
									size="lg"
									variant="outline"
									render={
										<TrackedLink
											href={config.docsUrl ?? ""}
											location="hero"
											destination="docs"
											linkText="Read the docs"
											target="_blank"
										/>
									}
								>
									Read the docs
								</Button>
								<AgentSetupPill location="hero" />
							</div>

							<div className="relative mt-32 sm:mt-28 lg:mt-24">
								<div
									aria-hidden
									className="absolute bottom-full right-8 h-24 w-44 overflow-hidden sm:right-16 lg:h-40 lg:w-72"
								>
									<Image
										src="/logo.png"
										alt=""
										width={288}
										height={288}
										priority
									/>
								</div>
								<ProjectConsole />
							</div>
						</div>
					</section>
				</main>
			)}
		</>
	);
}
