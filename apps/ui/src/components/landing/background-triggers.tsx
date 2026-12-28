import { ArrowRight } from "lucide-react";
import Link from "next/link";

import { SectionHeading } from "./section-heading";

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

/** Hours of an example day (UTC) at which each trigger starts a handler. */
const lanes = [
	{
		name: "SYNC_ORDERS",
		detail: '"0 * * * *"',
		summary: "Every hour",
		kind: "cron",
		hours: HOURS,
	},
	{
		name: "DAILY_DIGEST",
		detail: '"0 9 * * *"',
		summary: "Once a day at 09:00",
		kind: "cron",
		hours: [9],
	},
	{
		name: "support@acme.ploy.email",
		detail: "email()",
		summary: "Whenever a customer writes",
		kind: "email",
		hours: [1.4, 6.2, 8.6, 9.3, 9.8, 11.5, 14.1, 14.7, 16.9, 20.3, 22.6],
	},
];

function DayChart() {
	return (
		<figure className="border border-border">
			<div className="divide-y divide-border">
				{lanes.map((lane) => (
					<div
						key={lane.name}
						className="grid gap-x-8 gap-y-3 px-5 py-5 lg:grid-cols-[16rem_minmax(0,1fr)] lg:items-center"
					>
						<div className="min-w-0">
							<p className="truncate font-mono text-[0.8125rem]">{lane.name}</p>
							<p className="mt-1 text-sm text-muted-foreground">
								{lane.summary}{" "}
								<span className="font-mono text-xs">{lane.detail}</span>
							</p>
						</div>
						<div aria-hidden className="relative h-10">
							<div className="absolute inset-x-0 top-1/2 h-px bg-border" />
							{lane.hours.map((hour) => (
								<span
									key={hour}
									style={{ left: `${(hour / 24) * 100}%` }}
									className={`absolute top-1/2 -translate-y-1/2 ${
										lane.kind === "cron"
											? "h-7 w-1 bg-chart-2"
											: "size-2.5 -translate-x-1/2 rounded-full bg-foreground"
									}`}
								/>
							))}
						</div>
					</div>
				))}
			</div>
			<div
				aria-hidden
				className="grid gap-x-8 border-t border-border bg-muted/40 px-5 py-2 lg:grid-cols-[16rem_minmax(0,1fr)]"
			>
				<span className="hidden text-xs text-muted-foreground lg:block">
					Example day, UTC
				</span>
				<div className="grid grid-cols-4 font-mono text-xs text-muted-foreground">
					<span>00:00</span>
					<span>06:00</span>
					<span>12:00</span>
					<span>18:00</span>
				</div>
			</div>
			<figcaption className="sr-only">
				An example day for one project: an hourly cron runs 24 times, a daily
				cron runs at 09:00 UTC, and the email handler runs each time a customer
				writes in.
			</figcaption>
		</figure>
	);
}

const linkClassName =
	"mt-5 inline-flex items-center gap-1.5 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline";

export function BackgroundTriggers({ docsUrl }: { docsUrl: string }) {
	return (
		<section className="border-t border-border py-16 md:py-24">
			<div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
				<SectionHeading title="It keeps working when nobody is on the page">
					Some work starts on a schedule, and some starts when a customer writes
					in. Both call a handler that sits next to your site code and uses the
					same database.
				</SectionHeading>

				<DayChart />

				<div className="mt-12 grid gap-12 lg:grid-cols-2 lg:gap-16">
					<div>
						<h3 className="text-xl font-bold tracking-tight">Crons</h3>
						<p className="mt-3 text-pretty leading-relaxed text-muted-foreground">
							Name a schedule in ploy.yaml, down to the second if you need it.
							If a run is still going when the next one is due, the next one
							waits or is skipped. For a single moment in the future, such as a
							reminder in three days, set a timer from code.
						</p>
						<Link href="/features/cron" className={linkClassName}>
							Cron and timers
							<ArrowRight className="size-3.5" />
						</Link>
					</div>
					<div>
						<h3 className="text-xl font-bold tracking-tight">Email</h3>
						<p className="mt-3 text-pretty leading-relaxed text-muted-foreground">
							On our cloud, send from your own domain or a ploy.email address,
							and receive mail in code that can reply in the same thread.
							Sending is switched on after we review what you plan to send. A
							receive-only inbox works right away.
						</p>
						<a href={`${docsUrl}/email`} className={linkClassName}>
							Email docs
							<ArrowRight className="size-3.5" />
						</a>
					</div>
				</div>
			</div>
		</section>
	);
}
