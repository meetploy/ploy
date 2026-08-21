export const SERVICE_UNAVAILABLE_RUNTIME_CODE = `
function createServiceUnavailableError(serviceName, error) {
	const detail = error instanceof Error
		? error.message
		: error !== undefined
			? String(error)
			: undefined;
	const serviceError = new Error(detail
		? serviceName + " service is temporarily unavailable: " + detail
		: serviceName + " service is temporarily unavailable");
	serviceError.name = "PloyServiceUnavailableError";
	serviceError.status = 503;
	serviceError.serviceName = serviceName;
	if (error !== undefined) {
		serviceError.cause = error;
	}
	return serviceError;
}

async function fetchInternalService(serviceName, url, init, timeoutMs) {
	let response;
	try {
		const requestInit = timeoutMs !== undefined
			? Object.assign({}, init, { signal: AbortSignal.timeout(timeoutMs) })
			: init;
		response = await fetch(url, requestInit);
	} catch (error) {
		throw createServiceUnavailableError(serviceName, error);
	}
	return response;
}

async function fetchBoundService(serviceName, service, url, init, timeoutMs) {
	let response;
	try {
		const requestInit = timeoutMs !== undefined
			? Object.assign({}, init, { signal: AbortSignal.timeout(timeoutMs) })
			: init;
		response = await service.fetch(url, requestInit);
	} catch (error) {
		throw createServiceUnavailableError(serviceName, error);
	}
	return response;
}
`;
