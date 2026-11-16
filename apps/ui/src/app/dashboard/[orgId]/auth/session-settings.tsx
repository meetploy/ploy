"use client";

import {
	AUTH_SESSION_LIMITS,
	authSessionSettingsError,
	authSessionUpdateAge,
} from "@meetploy/shared";
import { Input, Label } from "@meetploy/storybook";

import { SettingRow } from "./setting-row";

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86400;
const DEFAULT_CACHE_SECONDS = 300;

export interface SessionFields {
	sessionExpiry: number;
	sessionUpdateAge: number;
	sessionMaxLifetime: number | null;
	sessionCookieCacheMaxAge: number;
	accessTokenTtl: number;
}

export interface SessionDraft {
	lifetimeDays: string;
	refresh: boolean;
	refreshHours: string;
	maxAgeDays: string;
	cache: boolean;
	cacheSeconds: string;
	accessMinutes: string;
}

export function sessionDraft(fields: SessionFields): SessionDraft {
	return {
		lifetimeDays: String(fields.sessionExpiry / SECONDS_PER_DAY),
		refresh: fields.sessionUpdateAge > 0,
		refreshHours: String(
			(fields.sessionUpdateAge ||
				authSessionUpdateAge({ sessionExpiry: fields.sessionExpiry })) /
				SECONDS_PER_HOUR,
		),
		maxAgeDays:
			fields.sessionMaxLifetime === null
				? ""
				: String(fields.sessionMaxLifetime / SECONDS_PER_DAY),
		cache: fields.sessionCookieCacheMaxAge > 0,
		cacheSeconds: String(
			fields.sessionCookieCacheMaxAge || DEFAULT_CACHE_SECONDS,
		),
		accessMinutes: String(fields.accessTokenTtl / SECONDS_PER_MINUTE),
	};
}

export function sessionFields(draft: SessionDraft): SessionFields {
	return {
		sessionExpiry: Math.round(Number(draft.lifetimeDays) * SECONDS_PER_DAY),
		sessionUpdateAge: draft.refresh
			? Math.round(Number(draft.refreshHours) * SECONDS_PER_HOUR)
			: 0,
		sessionMaxLifetime:
			draft.maxAgeDays.trim() !== ""
				? Math.round(Number(draft.maxAgeDays) * SECONDS_PER_DAY)
				: null,
		sessionCookieCacheMaxAge: draft.cache
			? Math.round(Number(draft.cacheSeconds))
			: 0,
		accessTokenTtl: Math.round(
			Number(draft.accessMinutes) * SECONDS_PER_MINUTE,
		),
	};
}

export function sessionFieldsChanged(
	draft: SessionDraft,
	saved: SessionFields,
): boolean {
	const fields = sessionFields(draft);
	return (Object.keys(fields) as (keyof SessionFields)[]).some(
		(key) => fields[key] !== saved[key],
	);
}

function inRange(value: number, limit: { min: number; max: number }): boolean {
	return value >= limit.min && value <= limit.max;
}

export function sessionDraftError(draft: SessionDraft): string | null {
	const fields = sessionFields(draft);
	if (!inRange(fields.sessionExpiry, AUTH_SESSION_LIMITS.expiry)) {
		return "Session lifetime must be between 5 minutes and 90 days.";
	}
	if (
		draft.refresh &&
		!inRange(fields.sessionUpdateAge, {
			min: 1,
			max: AUTH_SESSION_LIMITS.updateAge.max,
		})
	) {
		return "Refresh interval must be at least 1 second.";
	}
	if (
		fields.sessionMaxLifetime !== null &&
		!inRange(fields.sessionMaxLifetime, AUTH_SESSION_LIMITS.maxLifetime)
	) {
		return "Maximum session age must be between 1 hour and 400 days.";
	}
	if (
		draft.cache &&
		!inRange(fields.sessionCookieCacheMaxAge, {
			min: 1,
			max: AUTH_SESSION_LIMITS.cookieCacheMaxAge.max,
		})
	) {
		return `Cache duration must be between 1 and ${AUTH_SESSION_LIMITS.cookieCacheMaxAge.max} seconds.`;
	}
	if (!inRange(fields.accessTokenTtl, AUTH_SESSION_LIMITS.accessTokenTtl)) {
		return "Native access tokens must be valid between 5 minutes and 1 day.";
	}
	const error = authSessionSettingsError(fields);
	return error ? `${error}.` : null;
}

export function SessionSettings({
	draft,
	onChange,
	disabled,
}: {
	draft: SessionDraft;
	onChange: (draft: SessionDraft) => void;
	disabled: boolean;
}) {
	const update = (patch: Partial<SessionDraft>) => {
		onChange({ ...draft, ...patch });
	};
	const error = sessionDraftError(draft);

	return (
		<div className="space-y-6">
			<div className="max-w-xs space-y-2">
				<Label htmlFor="sessionExpiry">Session lifetime (days)</Label>
				<Input
					id="sessionExpiry"
					type="number"
					min={AUTH_SESSION_LIMITS.expiry.min / SECONDS_PER_DAY}
					max={AUTH_SESSION_LIMITS.expiry.max / SECONDS_PER_DAY}
					step="any"
					value={draft.lifetimeDays}
					disabled={disabled}
					onChange={(e) => {
						update({ lifetimeDays: e.target.value });
					}}
				/>
				<p className="text-xs text-muted-foreground">
					{draft.refresh
						? "How long a session lasts after it was last extended. Between 5 minutes and 90 days; fractional days are supported."
						: "How long a new session lasts after sign-in. Between 5 minutes and 90 days; fractional days are supported."}
				</p>
			</div>
			<div className="space-y-4">
				<SettingRow
					title="Extend active sessions"
					description="Keep users signed in while they use your app. A session used after the refresh interval lasts the full lifetime again."
					checked={draft.refresh}
					onCheckedChange={(refresh) => {
						update({ refresh });
					}}
					disabled={disabled}
				/>
				{draft.refresh && (
					<div className="grid max-w-xl gap-4 sm:grid-cols-2">
						<div className="space-y-2">
							<Label htmlFor="sessionUpdateAge">Refresh interval (hours)</Label>
							<Input
								id="sessionUpdateAge"
								type="number"
								min={1 / SECONDS_PER_HOUR}
								step="any"
								value={draft.refreshHours}
								disabled={disabled}
								onChange={(e) => {
									update({ refreshHours: e.target.value });
								}}
							/>
							<p className="text-xs text-muted-foreground">
								Sessions are extended at most this often.
							</p>
						</div>
						<div className="space-y-2">
							<Label htmlFor="sessionMaxLifetime">
								Maximum session age (days)
							</Label>
							<Input
								id="sessionMaxLifetime"
								type="number"
								min={AUTH_SESSION_LIMITS.maxLifetime.min / SECONDS_PER_DAY}
								max={AUTH_SESSION_LIMITS.maxLifetime.max / SECONDS_PER_DAY}
								step="any"
								placeholder="400 days"
								value={draft.maxAgeDays}
								disabled={disabled}
								onChange={(e) => {
									update({ maxAgeDays: e.target.value });
								}}
							/>
							<p className="text-xs text-muted-foreground">
								Sign users out this long after sign-in, however active. Empty
								allows up to 400 days.
							</p>
						</div>
					</div>
				)}
			</div>
			<div className="space-y-4">
				<SettingRow
					title="Session cookie cache"
					description="Answer /me from a short-lived signed cookie instead of the database. Sign-outs on other devices, password changes and revoked sessions take up to the cache duration to apply there."
					checked={draft.cache}
					onCheckedChange={(cache) => {
						update({ cache });
					}}
					disabled={disabled}
				/>
				{draft.cache && (
					<div className="max-w-xs space-y-2">
						<Label htmlFor="sessionCookieCacheMaxAge">
							Cache duration (seconds)
						</Label>
						<Input
							id="sessionCookieCacheMaxAge"
							type="number"
							min={1}
							max={AUTH_SESSION_LIMITS.cookieCacheMaxAge.max}
							step={1}
							value={draft.cacheSeconds}
							disabled={disabled}
							onChange={(e) => {
								update({ cacheSeconds: e.target.value });
							}}
						/>
					</div>
				)}
			</div>
			<div className="max-w-xs space-y-2">
				<Label htmlFor="accessTokenTtl">
					Native access token lifetime (minutes)
				</Label>
				<Input
					id="accessTokenTtl"
					type="number"
					min={AUTH_SESSION_LIMITS.accessTokenTtl.min / SECONDS_PER_MINUTE}
					max={AUTH_SESSION_LIMITS.accessTokenTtl.max / SECONDS_PER_MINUTE}
					step={1}
					value={draft.accessMinutes}
					disabled={disabled}
					onChange={(e) => {
						update({ accessMinutes: e.target.value });
					}}
				/>
				<p className="text-xs text-muted-foreground">
					Mobile apps signed in with an ID token refresh their access token this
					often. Their refresh token follows the session lifetime and maximum
					age above.
				</p>
			</div>
			<p className="text-xs text-muted-foreground">
				Existing sessions use a new lifetime from their next refresh. A higher
				maximum age applies to new sign-ins.
			</p>
			{error && <p className="text-sm text-destructive">{error}</p>}
		</div>
	);
}
