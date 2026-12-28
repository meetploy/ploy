import { applyIsrWindow } from "@/lib/isr";

import { TimeView } from "./time-view";

export const revalidate = 60;

export default async function TimePage() {
	return <TimeView title="Time" window={await applyIsrWindow()} />;
}
