import { GoogleAuth } from "google-auth-library";

import type { StorageObject } from "./caddy-storage.js";

export const MANAGED_BY_LABEL = "managed-by";
export const MANAGED_BY_VALUE = "ploy-edge-tls";

export interface ManagedCertificate {
	/** Short resource ID, e.g. `pe-…`. */
	id: string;
	labels: Record<string, string>;
}

export interface MapEntry {
	id: string;
	/** Created by the sync (labelled managed-by=ploy-edge-tls). */
	managed: boolean;
	/** Null for the PRIMARY entry. */
	hostname: string | null;
	/** Short IDs of the referenced certificates. */
	certificateIds: string[];
	/**
	 * `PENDING` while Google propagates a new entry to its front ends, which
	 * takes minutes; only an `ACTIVE` entry serves its certificate.
	 */
	state: MapEntryState;
	createdAt: Date | null;
}

export type MapEntryState = "STATE_UNSPECIFIED" | "PENDING" | "ACTIVE";

/** The Google APIs the certificate sync needs, narrow enough to fake in tests. */
export interface EdgeTlsGcp {
	listObjects: (bucket: string, prefix: string) => Promise<StorageObject[]>;
	downloadObject: (bucket: string, name: string) => Promise<string>;
	listCertificates: () => Promise<ManagedCertificate[]>;
	createCertificate: (
		id: string,
		hostname: string,
		pemCertificate: string,
		pemPrivateKey: string,
	) => Promise<void>;
	updateCertificate: (
		id: string,
		pemCertificate: string,
		pemPrivateKey: string,
	) => Promise<void>;
	deleteCertificate: (id: string) => Promise<void>;
	listMapEntries: () => Promise<MapEntry[]>;
	createMapEntry: (
		id: string,
		target: { hostname: string } | { primary: true },
		certificateId: string,
	) => Promise<void>;
	deleteMapEntry: (id: string) => Promise<void>;
}

const CERTIFICATE_MANAGER = "https://certificatemanager.googleapis.com/v1";
const STORAGE = "https://storage.googleapis.com/storage/v1";
const OPERATION_POLL_MS = 2000;
// The API maximum; the default of 50 would need 20+ calls per list at 1000
// hostnames.
const LIST_PAGE_SIZE = "1000";
const OPERATION_TIMEOUT_MS = 5 * 60 * 1000;

interface Operation {
	name: string;
	done?: boolean;
	error?: { code: number; message: string };
}

function lastSegment(name: string): string {
	return name.slice(name.lastIndexOf("/") + 1);
}

function statusOf(error: unknown): number | undefined {
	if (typeof error === "object" && error !== null) {
		const candidate = error as {
			status?: number;
			response?: { status?: number };
		};
		return candidate.status ?? candidate.response?.status;
	}
	return undefined;
}

async function sleep(ms: number): Promise<void> {
	await new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
}

export function createEdgeTlsGcp(options: {
	project: string;
	certificateMap: string;
}): EdgeTlsGcp {
	const auth = new GoogleAuth({
		scopes: ["https://www.googleapis.com/auth/cloud-platform"],
	});
	const location = `projects/${options.project}/locations/global`;
	const mapName = `${location}/certificateMaps/${options.certificateMap}`;
	const labels = { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE };

	async function request<T>(config: {
		url: string;
		method?: "GET" | "POST" | "PATCH" | "DELETE";
		params?: Record<string, string>;
		data?: unknown;
		responseType?: "json" | "text";
	}): Promise<T> {
		const client = await auth.getClient();
		const response = await client.request<T>({
			url: config.url,
			method: config.method ?? "GET",
			params: config.params,
			data: config.data,
			responseType: config.responseType ?? "json",
		});
		return response.data;
	}

	async function waitForOperation(operation: Operation): Promise<void> {
		const deadline = Date.now() + OPERATION_TIMEOUT_MS;
		let current = operation;
		while (!current.done) {
			if (Date.now() > deadline) {
				throw new Error(`Operation ${operation.name} timed out`);
			}
			await sleep(OPERATION_POLL_MS);
			current = await request<Operation>({
				url: `${CERTIFICATE_MANAGER}/${operation.name}`,
			});
		}
		if (current.error) {
			throw new Error(
				`Operation ${operation.name} failed: ${current.error.message}`,
			);
		}
	}

	async function mutate(config: Parameters<typeof request>[0]): Promise<void> {
		await waitForOperation(await request<Operation>(config));
	}

	async function deleteIgnoringMissing(url: string): Promise<void> {
		try {
			await mutate({ url, method: "DELETE" });
		} catch (error) {
			if (statusOf(error) !== 404) {
				throw error;
			}
		}
	}

	async function paginate<T, R>(
		url: string,
		field: string,
		map: (item: T) => R,
		params: Record<string, string> = {},
	): Promise<R[]> {
		const results: R[] = [];
		let pageToken: string | undefined;
		do {
			const page = await request<Record<string, unknown>>({
				url,
				params: {
					...params,
					...(pageToken ? { pageToken } : {}),
				},
			});
			for (const item of (page[field] as T[] | undefined) ?? []) {
				results.push(map(item));
			}
			pageToken = page.nextPageToken as string | undefined;
		} while (pageToken);
		return results;
	}

	return {
		async listObjects(bucket, prefix) {
			return await paginate<StorageObject, StorageObject>(
				`${STORAGE}/b/${encodeURIComponent(bucket)}/o`,
				"items",
				(item) => ({
					name: item.name,
					generation: String(item.generation),
					updated: item.updated,
				}),
				{
					prefix,
					fields: "items(name,generation,updated),nextPageToken",
				},
			);
		},

		async downloadObject(bucket, name) {
			return await request<string>({
				url: `${STORAGE}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}`,
				params: { alt: "media" },
				responseType: "text",
			});
		},

		async listCertificates() {
			const certificates = await paginate<
				{ name: string; labels?: Record<string, string> },
				ManagedCertificate
			>(
				`${CERTIFICATE_MANAGER}/${location}/certificates`,
				"certificates",
				(item) => ({
					id: lastSegment(item.name),
					labels: item.labels ?? {},
				}),
				{ pageSize: LIST_PAGE_SIZE },
			);
			return certificates.filter(
				(certificate) =>
					certificate.labels[MANAGED_BY_LABEL] === MANAGED_BY_VALUE,
			);
		},

		async createCertificate(id, hostname, pemCertificate, pemPrivateKey) {
			await mutate({
				url: `${CERTIFICATE_MANAGER}/${location}/certificates`,
				method: "POST",
				params: { certificateId: id },
				data: {
					description: hostname,
					labels,
					selfManaged: { pemCertificate, pemPrivateKey },
				},
			});
		},

		async updateCertificate(id, pemCertificate, pemPrivateKey) {
			await mutate({
				url: `${CERTIFICATE_MANAGER}/${location}/certificates/${id}`,
				method: "PATCH",
				params: { updateMask: "selfManaged" },
				data: { selfManaged: { pemCertificate, pemPrivateKey } },
			});
		},

		async deleteCertificate(id) {
			await deleteIgnoringMissing(
				`${CERTIFICATE_MANAGER}/${location}/certificates/${id}`,
			);
		},

		async listMapEntries() {
			return await paginate<
				{
					name: string;
					hostname?: string;
					certificates?: string[];
					labels?: Record<string, string>;
					state?: MapEntryState;
					createTime?: string;
				},
				MapEntry
			>(
				`${CERTIFICATE_MANAGER}/${mapName}/certificateMapEntries`,
				"certificateMapEntries",
				(item) => ({
					id: lastSegment(item.name),
					managed: item.labels?.[MANAGED_BY_LABEL] === MANAGED_BY_VALUE,
					hostname: item.hostname?.toLowerCase() ?? null,
					certificateIds: (item.certificates ?? []).map(lastSegment),
					state: item.state ?? "STATE_UNSPECIFIED",
					createdAt: item.createTime ? new Date(item.createTime) : null,
				}),
				{ pageSize: LIST_PAGE_SIZE },
			);
		},

		async createMapEntry(id, target, certificateId) {
			await mutate({
				url: `${CERTIFICATE_MANAGER}/${mapName}/certificateMapEntries`,
				method: "POST",
				params: { certificateMapEntryId: id },
				data: {
					labels,
					certificates: [`${location}/certificates/${certificateId}`],
					...("primary" in target
						? { matcher: "PRIMARY" }
						: { hostname: target.hostname }),
				},
			});
		},

		async deleteMapEntry(id) {
			await deleteIgnoringMissing(
				`${CERTIFICATE_MANAGER}/${mapName}/certificateMapEntries/${id}`,
			);
		},
	};
}
