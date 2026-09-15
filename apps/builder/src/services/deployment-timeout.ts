// How long a deployment may stay in a non-terminal state before the timeout
// checker gives up on it. This value doubles as the deployment/project build lock
// expiry, so both must stay in sync: if a lock expired earlier than this, a
// second worker could start deploying the same project while the first one is
// still building.
export const DEPLOYMENT_TIMEOUT_MINUTES =
	process.env.NODE_ENV === "production" ? 60 : 2;
