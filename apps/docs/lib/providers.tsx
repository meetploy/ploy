"use client";

import posthog from "posthog-js";
import { PostHogProvider as PHProvider } from "posthog-js/react";
import { useEffect } from "react";

import {
	cleanAnalyticsEvent,
	keepStoredAddressesClean,
} from "@meetploy/shared/analytics-address";

import type { ReactNode } from "react";

// Inlined at build time via next.config.mjs `env`, so the root layout needs no
// request-time env access and every page can be prerendered.
const posthogKey = process.env.POSTHOG_KEY ?? "";
const posthogHost = process.env.POSTHOG_HOST ?? "";

export function PostHogProvider({ children }: { children: ReactNode }) {
	useEffect(() => {
		if (posthogKey) {
			posthog.init(posthogKey, {
				api_host: posthogHost,
				defaults: "2025-05-24",
				capture_pageview: "history_change",
				autocapture: true,
				before_send: cleanAnalyticsEvent,
				disable_session_recording: true,
				loaded: (ph) => {
					keepStoredAddressesClean(ph);
					ph.register({
						app_section: "docs",
					});
				},
			});
		}
	}, []);

	if (!posthogKey) {
		return children;
	}

	return <PHProvider client={posthog}>{children}</PHProvider>;
}
