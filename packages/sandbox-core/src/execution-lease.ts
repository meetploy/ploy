import { createHash } from "node:crypto";

import {
	assertPrivateIdentifier,
	PrivateProfileError,
	PROFILE_EXPIRY_BUFFER_MS,
	validateProfileBinding,
	type PrivateProfileBinding,
} from "./private-profile.js";

export interface ExecutionLeaseBinding {
	leaseId: string;
	projectId: string;
	ownerId: string;
	connectionId: string;
	profileId: string;
	version: number;
	generation: number;
	family: string;
	provider: string;
	leaseEpoch: number;
	taskId: string;
	attemptId: string;
	epoch: number;
	sandboxId: string;
	expiresAt: number;
	revokedAt: number | null;
	organizationId: string;
}
export interface ExecutionLeaseAuthority {
	profile: PrivateProfileBinding;
	profileRevokedAt: number | null;
	connectionGeneration: number;
	connectionRevokedAt: number | null;
	sandboxId: string;
	taskId: string;
	attemptId: string;
	epoch: number;
	leaseEpoch: number;
}
export function executionLeaseScopeHash(lease: ExecutionLeaseBinding): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				lease.leaseId,
				lease.ownerId,
				lease.connectionId,
				lease.version,
				lease.family,
				lease.provider,
				lease.leaseEpoch,
				lease.taskId,
				lease.attemptId,
				lease.epoch,
			]),
		)
		.digest("hex");
}
export function validateExecutionLease(
	lease: ExecutionLeaseBinding,
	authority: ExecutionLeaseAuthority,
	now: number,
): void {
	validateProfileBinding(authority.profile);
	for (const value of [
		lease.leaseId,
		lease.organizationId,
		lease.projectId,
		lease.ownerId,
		lease.connectionId,
		lease.profileId,
		lease.family,
		lease.provider,
		lease.taskId,
		lease.attemptId,
		lease.sandboxId,
	]) {
		assertPrivateIdentifier(value);
	}
	if (
		!Number.isSafeInteger(now) ||
		!Number.isSafeInteger(lease.expiresAt) ||
		![lease.version, lease.generation, lease.leaseEpoch, lease.epoch].every(
			(n) => Number.isSafeInteger(n) && n > 0,
		)
	) {
		throw new PrivateProfileError("LEASE_INVALID");
	}
	if (
		lease.revokedAt !== null ||
		authority.connectionRevokedAt !== null ||
		authority.profileRevokedAt !== null ||
		lease.generation !== authority.connectionGeneration
	) {
		throw new PrivateProfileError("LEASE_REVOKED");
	}
	const profile = authority.profile;
	if (
		lease.organizationId !== profile.organizationId ||
		lease.projectId !== profile.projectId ||
		lease.ownerId !== profile.ownerId ||
		lease.connectionId !== profile.connectionId ||
		lease.profileId !== profile.profileId ||
		lease.provider !== profile.provider ||
		lease.family !== profile.family ||
		lease.version !== profile.version ||
		lease.generation !== profile.generation ||
		lease.sandboxId !== authority.sandboxId ||
		lease.taskId !== authority.taskId ||
		lease.attemptId !== authority.attemptId ||
		lease.epoch !== authority.epoch ||
		lease.leaseEpoch !== authority.leaseEpoch ||
		lease.expiresAt > profile.expiresAt - PROFILE_EXPIRY_BUFFER_MS
	) {
		throw new PrivateProfileError("LEASE_INVALID");
	}
	if (now >= lease.expiresAt) {
		throw new PrivateProfileError("LEASE_EXPIRED");
	}
}
/** Recomputed for both create and resume; round down so provider TTL never extends authority. */
export function remainingLeaseTtlSeconds(
	expiresAt: number,
	now: number,
	requestedSeconds?: number,
): number {
	if (
		!Number.isSafeInteger(expiresAt) ||
		!Number.isSafeInteger(now) ||
		(requestedSeconds !== undefined &&
			(!Number.isSafeInteger(requestedSeconds) || requestedSeconds < 1))
	) {
		throw new PrivateProfileError("LEASE_INVALID");
	}
	const remaining = Math.floor((expiresAt - now) / 1000);
	if (remaining < 1) {
		throw new PrivateProfileError("LEASE_EXPIRED");
	}
	return Math.min(remaining, requestedSeconds ?? remaining);
}
export interface LeaseStopReceipt {
	sandboxId: string;
	leaseId: string;
	scopeHash: string;
	stopped: boolean;
	descendantsStopped: boolean;
	profileRemoved: boolean;
	fenceInstalled: boolean;
	protectionKind: "root-owned-file" | "readonly-mount" | "not-installed";
	mountDetached?: boolean;
}
export function assertLeaseStopReceipt(receipt: LeaseStopReceipt): void {
	assertPrivateIdentifier(receipt.sandboxId);
	assertPrivateIdentifier(receipt.leaseId);
	const flags: unknown[] = [
		receipt.stopped,
		receipt.descendantsStopped,
		receipt.profileRemoved,
		receipt.fenceInstalled,
	];
	if (
		!/^[a-f0-9]{64}$/.test(receipt.scopeHash) ||
		!flags.every((value) => value === true) ||
		!["root-owned-file", "readonly-mount", "not-installed"].includes(
			receipt.protectionKind,
		) ||
		(receipt.protectionKind === "readonly-mount"
			? receipt.mountDetached !== true
			: receipt.mountDetached !== undefined)
	) {
		throw new PrivateProfileError("REVOCATION_INCOMPLETE");
	}
}
