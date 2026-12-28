import { applyIsrWindow } from "@/lib/isr";

import { TimeView } from "../time-view";

export const revalidate = 60;
export const dynamicParams = true;

// Nothing is prerendered: each zone renders on its first request (a miss)
// and is cached from then on.
export function generateStaticParams(): { zone: string }[] {
	return [];
}

export default async function ZonePage({
	params,
}: {
	params: Promise<{ zone: string }>;
}) {
	const { zone } = await params;
	return <TimeView title={`Time in ${zone}`} window={await applyIsrWindow()} />;
}
