import { inboxEmailDomain } from "@/config.js";

import { lowercaseId } from "@meetploy/db";

/** A new unguessable inbox address, e.g. `3f9a…@in.ploy.email`. */
export function generateInboxAddress(): string {
	return `${lowercaseId()}@${inboxEmailDomain()}`;
}

/** Whether `address` is on the shared inbox domain. */
export function isInboxAddress(address: string): boolean {
	return address.toLowerCase().endsWith(`@${inboxEmailDomain()}`);
}
