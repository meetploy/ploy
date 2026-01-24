"use client";

import { Sparkles } from "lucide-react";
import Image from "next/image";

import { AuthLink } from "@/components/shared/auth-link";
import { Button } from "@/lib/components/button";
import { useAppConfig } from "@/lib/config";

import { GlassContainer, Tag } from "@meetploy/storybook";

import { AnimatedGroup } from "./animated-group";
import { HeroCodeSamples } from "./hero-code-samples";
import { Navbar } from "./navbar";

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
					<div
						aria-hidden
						className="z-[2] absolute inset-0 pointer-events-none isolate opacity-50 contain-strict hidden lg:block"
					>
						<div className="w-[35rem] h-[80rem] -translate-y-[350px] absolute left-0 top-0 -rotate-45 rounded-full bg-[radial-gradient(68.54%_68.72%_at_55.02%_31.46%,hsla(0,0%,85%,.08)_0,hsla(0,0%,55%,.02)_50%,hsla(0,0%,45%,0)_80%)]" />
						<div className="h-[80rem] absolute left-0 top-0 w-56 -rotate-45 rounded-full bg-[radial-gradient(50%_50%_at_50%_50%,hsla(0,0%,85%,.06)_0,hsla(0,0%,45%,.02)_80%,transparent_100%)] [translate:5%_-50%]" />
						<div className="h-[80rem] -translate-y-[350px] absolute left-0 top-0 w-56 -rotate-45 bg-[radial-gradient(50%_50%_at_50%_50%,hsla(0,0%,85%,.04)_0,hsla(0,0%,45%,.02)_80%,transparent_100%)]" />
					</div>
					<section>
						<div className="relative pt-24 md:pt-36">
							<div
								aria-hidden
								className="absolute inset-0 -z-10 size-full [background:radial-gradient(125%_125%_at_50%_100%,transparent_0%,var(--background)_75%)]"
							/>
							<div className="mx-auto max-w-7xl px-6">
								{/* 2-column grid layout */}
								<div className="grid grid-cols-1 lg:grid-cols-2 gap-8 lg:gap-16 items-center">
									{/* Column 1: Content */}
									<div className="text-center lg:text-left space-y-8">
										{/* Open source badge */}
										<AnimatedGroup variants={transitionVariants}>
											<a
												href={config.githubUrl ?? ""}
												target="_blank"
												className="inline-block"
											>
												<Tag
													icon={<Sparkles />}
													variant="default"
													className="hover:border-gray-300 dark:hover:border-white/20 transition-colors cursor-pointer"
												>
													Ploy is fully open source
												</Tag>
											</a>
										</AnimatedGroup>

										<AnimatedGroup variants={transitionVariants}>
											<h1 className="max-w-4xl mx-auto lg:mx-0 text-balance text-5xl sm:text-6xl font-bold tracking-tight leading-[1.1]">
												Deploy like Vercel.
												<br />
												<span className="text-transparent bg-clip-text bg-gradient-to-r from-foreground to-muted-foreground">
													Own your infrastructure.
												</span>
											</h1>
											<p className="mx-auto lg:mx-0 mt-8 max-w-xl text-lg text-muted-foreground leading-relaxed">
												Open-source deployment platform with git push deploys,
												automatic PR previews, and scale-to-zero serverless.
												Self-host free forever, or let us run it for you.
											</p>
										</AnimatedGroup>

										<AnimatedGroup
											variants={{
												container: {
													visible: {
														transition: {
															staggerChildren: 0.05,
															delayChildren: 0.75,
														},
													},
												},
												...transitionVariants,
											}}
											className="flex flex-wrap items-center justify-center lg:justify-start gap-4"
										>
											<Button
												key={1}
												asChild
												size="lg"
												className="h-12 px-8 text-base"
											>
												<AuthLink href="/signup">
													<span className="text-nowrap">Start deploying</span>
												</AuthLink>
											</Button>
											<Button
												key={2}
												asChild
												size="lg"
												variant="ghost"
												className="h-12 px-6 text-base text-muted-foreground hover:text-foreground"
											>
												<a href={config.docsUrl ?? ""} target="_blank">
													<span className="text-nowrap">
														View documentation
													</span>
												</a>
											</Button>
										</AnimatedGroup>
									</div>

									{/* Column 2: Code Example */}
									<div className="hidden lg:block relative">
										{/* Glow Effect */}
										<div className="absolute -inset-1 bg-gradient-to-r from-blue-500/20 to-purple-500/20 rounded-2xl blur-2xl opacity-50" />
										<AnimatedGroup
											variants={{
												container: {
													visible: {
														transition: {
															staggerChildren: 0.05,
															delayChildren: 0.5,
														},
													},
												},
												...transitionVariants,
											}}
										>
											<GlassContainer
												rounded="xl"
												shadow="lg"
												className="relative overflow-hidden"
											>
												<HeroCodeSamples />
											</GlassContainer>
										</AnimatedGroup>
									</div>
								</div>
							</div>

							<AnimatedGroup
								variants={{
									container: {
										visible: {
											transition: {
												staggerChildren: 0.05,
												delayChildren: 0.75,
											},
										},
									},
									...transitionVariants,
								}}
							>
								<div className="relative -mr-56 mt-8 overflow-hidden px-2 sm:mr-0 sm:mt-12 md:mt-20">
									<div
										aria-hidden
										className="bg-gradient-to-b to-background absolute inset-0 z-10 from-transparent from-35%"
									/>
									<div className="inset-shadow-2xs ring-background dark:inset-shadow-white/20 bg-background relative mx-auto max-w-6xl overflow-hidden rounded-2xl border p-4 shadow-lg shadow-zinc-950/15 ring-1">
										<Image
											className="bg-background relative hidden rounded-2xl dark:block"
											src="/new-hero.png"
											alt="app screen"
											width={3386}
											height={2092}
										/>
										<Image
											className="z-2 border-border/25 relative rounded-2xl border dark:hidden"
											src="/new-hero-light.png"
											alt="app screen"
											width={3394}
											height={2102}
										/>
									</div>
								</div>
							</AnimatedGroup>
						</div>
					</section>
				</main>
			)}
		</>
	);
}
