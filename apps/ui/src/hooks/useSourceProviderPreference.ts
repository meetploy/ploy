"use client";

import { useCallback, useState } from "react";

import { useAppConfig } from "@/lib/config";
import {
	resolveDefaultSourceProvider,
	SOURCE_PROVIDER_COOKIE_MAX_AGE,
	SOURCE_PROVIDER_COOKIE_NAME,
	type SourceProviderChoice,
} from "@/lib/source-provider";

function readCookie(): string | null {
	if (typeof document === "undefined") {
		return null;
	}
	const match = document.cookie
		.split("; ")
		.find((entry) => entry.startsWith(`${SOURCE_PROVIDER_COOKIE_NAME}=`));
	return match ? match.split("=")[1] : null;
}

/** Remembers whether the user last created a project from GitHub or Ploy Git. */
export function useSourceProviderPreference(hasGitHubAccount: boolean) {
	const config = useAppConfig();
	const [source, setSource] = useState<SourceProviderChoice>(() =>
		resolveDefaultSourceProvider({
			cookie: readCookie(),
			hasGitHubAccount,
			codeStorageEnabled: config.codeStorageEnabled,
		}),
	);

	const rememberSource = useCallback((value: SourceProviderChoice) => {
		document.cookie = `${SOURCE_PROVIDER_COOKIE_NAME}=${value}; path=/; max-age=${String(SOURCE_PROVIDER_COOKIE_MAX_AGE)}; samesite=lax`;
	}, []);

	return { source, setSource, rememberSource };
}
