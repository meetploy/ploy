/**
 * Apple's push service speaks only HTTP/2, which customer workers cannot. The
 * outbound worker hands requests for these exact origins to one fixed internal
 * route each, so no request value ever chooses the upstream host.
 */
export const APPLE_PUSH_ROUTES: ReadonlyMap<string, string> = new Map([
	["https://api.push.apple.com", "/apple-push/production"],
	["https://api.sandbox.push.apple.com", "/apple-push/sandbox"],
]);

/**
 * Carries the path, which holds a device token. Internal request URLs end up
 * in traces, so the path must not be part of them.
 */
export const APPLE_PUSH_PATH_HEADER = "x-ploy-push-path";
