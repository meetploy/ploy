import { BookCallButton } from "./book-call-button";

export function EnterpriseInlineCta({
	title,
	description,
}: {
	title: string;
	description: string;
}) {
	return (
		<section className="border-t border-border bg-muted/30">
			<div className="mx-auto flex max-w-7xl flex-col items-start gap-6 px-6 py-12 sm:flex-row sm:items-center sm:justify-between">
				<div>
					<h2 className="text-balance text-xl font-semibold tracking-tight sm:text-2xl">
						{title}
					</h2>
					<p className="mt-2 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-base">
						{description}
					</p>
				</div>
				<BookCallButton
					size="lg"
					location="enterprise"
					arrow
					className="w-full shrink-0 sm:w-auto"
				/>
			</div>
		</section>
	);
}
