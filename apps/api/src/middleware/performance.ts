import { createRequestObservabilityMiddleware } from "@meetploy/instrumentation";

export const requestPerformanceMiddleware =
	createRequestObservabilityMiddleware();
