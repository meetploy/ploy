import { ProcessesClient } from "./processes-client";

export default function ProcessesPage() {
	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6 px-4 py-8 md:px-8">
			<header>
				<h1 className="text-3xl font-semibold tracking-tight">Processes</h1>
				<p className="text-muted-foreground mt-1 text-sm">
					Kill switches for the background jobs and queue processors the worker
					runs. Changes take effect within about five seconds — a disabled
					process is skipped on the worker's next loop.
				</p>
			</header>

			<ProcessesClient />
		</div>
	);
}
