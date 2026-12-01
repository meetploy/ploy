export * from "./types.js";
export {
	diffRrsets,
	dnsRecordContentError,
	isDmarcRecord,
	toRrsets,
	type DesiredZone,
} from "./records.js";
export { FLATTEN_TYPE, flattenCname, resolveFlattened } from "./flatten.js";
export { getDnsProvider, platformDnsProviderId } from "./registry.js";
export { queueDomainSync, syncDomainToProvider } from "./sync.js";
export {
	normalizeNameserver,
	verifyDelegation,
	type DelegationCheck,
} from "./delegation.js";
export {
	isBrandedNameserver,
	syncBrandedNameservers,
} from "./providers/google-cloud-dns-nameservers.js";
