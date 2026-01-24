"use client";

import { ArrowRight } from "lucide-react";
import Image from "next/image";

import { AuthLink } from "@/components/shared/auth-link";
import { Button } from "@/lib/components/button";
import { useAppConfig } from "@/lib/config";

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
								{/* Open source badge - outside grid */}
								<div className="mb-10 lg:mb-12">
									<AnimatedGroup variants={transitionVariants}>
										<a
											href={config.githubUrl ?? ""}
											target="_blank"
											className="mx-auto lg:mx-0 hover:bg-background dark:hover:border-t-border bg-muted group flex w-fit items-center gap-4 rounded-full border p-1 pl-4 shadow-md shadow-black/5 transition-all duration-300 dark:border-t-white/5 dark:shadow-zinc-950"
										>
											<span className="text-foreground text-sm">
												Ploy is fully open source
											</span>
											<span className="dark:border-background block h-4 w-0.5 border-l bg-white dark:bg-zinc-700" />

											<div className="bg-background group-hover:bg-muted size-6 overflow-hidden rounded-full duration-500">
												<div className="flex w-12 -translate-x-1/2 duration-500 ease-in-out group-hover:translate-x-0">
													<span className="flex size-6">
														<ArrowRight className="m-auto size-3" />
													</span>
													<span className="flex size-6">
														<ArrowRight className="m-auto size-3" />
													</span>
												</div>
											</div>
										</a>
									</AnimatedGroup>
								</div>

								{/* 2-column grid layout */}
								<div className="grid grid-cols-1 lg:grid-cols-2 gap-8 lg:gap-12 items-center">
									{/* Column 1: Content */}
									<div className="text-center lg:text-left">
										<AnimatedGroup variants={transitionVariants}>
											<h1 className="max-w-4xl mx-auto lg:mx-0 text-balance text-4xl md:text-4xl xl:text-5xl font-bold leading-tight">
												Deploy like Vercel.
												<br />
												Own your infrastructure.
											</h1>
											<p className="mx-auto lg:mx-0 mt-8 max-w-2xl text-balance text-lg">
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
											className="mt-12 flex flex-col items-center lg:items-start justify-center lg:justify-start gap-2 md:flex-row"
										>
											<div
												key={1}
												className="bg-foreground/10 rounded-[14px] border p-0.5"
											>
												<Button
													asChild
													size="lg"
													className="rounded-xl px-5 text-base"
												>
													<AuthLink href="/signup">
														<span className="text-nowrap">Start deploying</span>
													</AuthLink>
												</Button>
											</div>
											<Button
												key={2}
												asChild
												size="lg"
												variant="ghost"
												className="h-10.5 rounded-xl px-5"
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
									<div className="hidden lg:block">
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
											<HeroCodeSamples />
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
