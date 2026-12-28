import type { ReactNode } from "react";

export function SectionHeading({
	title,
	children,
}: {
	title: string;
	children: ReactNode;
}) {
	return (
		<div className="mb-12 max-w-3xl md:mb-16">
			<h2 className="mb-5 text-balance text-3xl font-bold tracking-tight md:text-5xl">
				{title}
			</h2>
			<p className="text-pretty text-lg leading-relaxed text-muted-foreground">
				{children}
			</p>
		</div>
	);
}
