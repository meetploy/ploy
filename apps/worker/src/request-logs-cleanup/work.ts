import {
	CronExecutionStatus,
	EmailInboundStatus,
	EmailMessageStatus,
	MessageStatus,
	sql,
	tables,
	TimerEntryStatus,
	WorkflowExecutionStatus,
	withStatementTimeout,
} from "@meetploy/db";
import {
	isFullHourSql,
	roundedStepOutputSql,
} from "@meetploy/db/anonymous-rows";
import { WORKFLOW_ACKNOWLEDGEMENT_PENDING } from "@meetploy/shared";

import {
	batch,
	CLEANUP_BATCH_SIZE,
	type CleanupScope,
	type CleanupStep,
	hour,
	isOld,
	randomId,
	STATEMENT_TIMEOUT_MS,
	type StepResult,
	type Tx,
} from "./batch.js";

import type {
	Column,
	RequestLogsCleanupPosition,
	SQL,
	Table,
} from "@meetploy/db";

/*
 * Queue messages, workflow and cron runs, timers and email. An id is what the
 * services and the app know a row by while its work goes on, so it is replaced
 * after that. Which rows there are is written down first: most of these tables
 * have no index to find them by, or to tell which of them are done.
 */

/** Finding the rows of a project reads some of the tables once as a whole. */
const FIND_TIMEOUT_MS = 5 * 60_000;
/** Messages of one queue that a statement reads. */
const FIND_BATCH_SIZE = 20_000;
/** Each run has steps, and each received email what was sent because of it. */
const SMALL_BATCH_SIZE = 500;
/**
 * How long an ended run keeps its id: the app may ask for the result, and a
 * cancelled run may still go on in the handler (WORKFLOW_STALL_TIMEOUT_S).
 */
const ENDED_RUN_HOURS = 3;
/** How long a sent email keeps its id, for the first events of the provider. */
const SENT_EMAIL_HOURS = 1;
/** How long an ended received email keeps it: the app may still answer it. */
const RECEIVED_EMAIL_HOURS = 2;

const ENDED_MESSAGE = [
	MessageStatus.ACKNOWLEDGED,
	MessageStatus.DEAD_LETTER,
	MessageStatus.FAILED,
];
const WAITING_MESSAGE = [MessageStatus.PENDING, MessageStatus.PROCESSING];
const ONGOING_RUN = [
	WorkflowExecutionStatus.PENDING,
	WorkflowExecutionStatus.RUNNING,
];
const ONGOING_CRON_RUN = [
	CronExecutionStatus.PENDING,
	CronExecutionStatus.RUNNING,
];

type Kind = "message" | "run" | "cron" | "timer" | "received" | "sent";

const oneOf = (values: string[]) =>
	sql`(${sql.join(
		values.map((value) => sql`${value}`),
		sql`, `,
	)})`;

/** Whether nothing of the row tells more than the hour. */
const isAnonymous = (id: Column, times: Column[]) =>
	sql`(char_length(${id}) = 36 and ${sql.join(
		times.map((time) => sql`coalesce(${isFullHourSql(time)}, true)`),
		sql` and `,
	)})`;

const hours = (count: number) => sql`make_interval(hours => ${count}::int)`;

/** Writes down the rows of `select`, which has their ids. */
async function find(
	tx: Tx,
	scope: CleanupScope,
	kind: Kind,
	select: SQL,
): Promise<void> {
	await tx.execute(sql`
		insert into ${tables.projectRequestLogsCleanupRow} (project_id, kind, id)
		select ${scope.projectId}, ${kind}, found.id from (${select}) found(id)
		on conflict do nothing`);
}

/**
 * All at once, so that no message is missed that goes back and forth between
 * waiting and being delivered. Those that end later are written down already.
 */
async function findWaitingMessages(scope: CleanupScope): Promise<StepResult> {
	const { queueMessage: message } = tables;
	await withStatementTimeout(FIND_TIMEOUT_MS, async (tx) => {
		await find(
			tx,
			scope,
			"message",
			sql`select ${message.id} from ${message}
				where ${message.status} in ${oneOf(WAITING_MESSAGE)}
					and ${message.sourceProjectId} = ${scope.projectId}
					and ${isOld(scope, message.createdAt)}`,
		);
	});
	return { rows: 0, state: "done" };
}

/** Goes through each queue, also those that are gone, from the newest message. */
async function findEndedMessages(
	scope: CleanupScope,
	position: RequestLogsCleanupPosition | null,
): Promise<StepResult> {
	const { queueMessage: message } = tables;
	const ofQueue = (queueId: SQL, status: SQL) => sql`
		${message.status} ${status}
		and ${message.queueId} = ${queueId}
		and ${message.sourceProjectId} = ${scope.projectId}`;
	const isEnded = sql`in ${oneOf(ENDED_MESSAGE)}`;
	return await withStatementTimeout(FIND_TIMEOUT_MS, async (tx) => {
		const queues = await tx.execute<{ id: string }>(sql`
			with recursive queues(id) as (
				(select ${message.queueId} from ${message} order by ${message.queueId} limit 1)
				union all
				select next.queue_id from queues
				cross join lateral (
					select ${message.queueId} from ${message}
					where ${message.queueId} > queues.id
					order by ${message.queueId} limit 1
				) next
			)
			select queues.id from queues
			where queues.id >= ${position?.id ?? ""}
				and exists (
					select 1 from ${message} where ${ofQueue(sql`queues.id`, isEnded)}
				)
			order by queues.id
			limit 2`);
		if (queues.rows.length === 0) {
			return { rows: 0, state: "done" };
		}
		const queueId = queues.rows[0].id;
		const until = position?.id === queueId ? position.until : null;
		const older =
			until === null
				? sql`true`
				: sql`${message.visibleAt} < ${until}::timestamp`;
		// As text: a Date would lose the microseconds.
		const page = await tx.execute<{ since: string }>(sql`
			select page.visible_at::text as since
			from unnest(${sql.param(ENDED_MESSAGE)}::message_status[]) ended(status)
			cross join lateral (
				select ${message.visibleAt} from ${message}
				where ${ofQueue(sql`${queueId}`, sql`= ended.status`)} and ${older}
				order by ${message.visibleAt} desc
				limit ${FIND_BATCH_SIZE}
			) page
			order by page.visible_at desc
			offset ${FIND_BATCH_SIZE - 1} limit 1`);
		const since = page.rows.length > 0 ? page.rows[0].since : null;
		await find(
			tx,
			scope,
			"message",
			sql`select ${message.id} from ${message}
				where ${ofQueue(sql`${queueId}`, isEnded)}
					and ${older}
					and ${since === null ? sql`true` : sql`${message.visibleAt} >= ${since}::timestamp`}
					and ${isOld(scope, message.createdAt)}
					and not ${isAnonymous(message.id, [
						message.createdAt,
						message.updatedAt,
						message.visibleAt,
						message.acknowledgedAt,
						message.deadLetteredAt,
					])}`,
		);
		if (since !== null) {
			return {
				rows: 0,
				state: "more",
				position: { id: queueId, until: since },
			};
		}
		return queues.rows.length > 1
			? {
					rows: 0,
					state: "more",
					position: { id: queues.rows[1].id, until: null },
				}
			: { rows: 0, state: "done" };
	});
}

async function findRuns(scope: CleanupScope): Promise<StepResult> {
	const {
		cronExecution: cronRun,
		projectCronBinding: cron,
		timerEntry: timer,
		workflowExecution: run,
	} = tables;
	await withStatementTimeout(FIND_TIMEOUT_MS, async (tx) => {
		await find(
			tx,
			scope,
			"run",
			sql`select ${run.id} from ${run}
				where ${run.sourceProjectId} = ${scope.projectId}
					and ${isOld(scope, run.createdAt)}
					and not ${isAnonymous(run.id, [
						run.createdAt,
						run.updatedAt,
						run.startedAt,
						run.completedAt,
						run.resumeAt,
						run.dispatchedAt,
					])}`,
		);
		await find(
			tx,
			scope,
			"cron",
			// A cron that is gone has left the host of its project.
			sql`select ${cronRun.id} from ${cronRun}
				where (
						${cronRun.projectCronBindingId} in (
							select ${cron.id} from ${cron}
							where ${cron.projectId} = ${scope.projectId}
						)
						or (
							${cronRun.deploymentHost} = (
								select ${tables.project.deploymentUrl} from ${tables.project}
								where ${tables.project.id} = ${scope.projectId}
							)
							and not exists (
								select 1 from ${cron}
								where ${cron.id} = ${cronRun.projectCronBindingId}
							)
						)
					)
					and ${isOld(scope, cronRun.createdAt)}
					and not ${isAnonymous(cronRun.id, [
						cronRun.createdAt,
						cronRun.scheduledTime,
						cronRun.triggeredAt,
						cronRun.completedAt,
					])}`,
		);
		await find(
			tx,
			scope,
			"timer",
			// The app chooses the id of an entry, which is unique in its timer.
			sql`select ${timer.timerId} || '/' || ${timer.id} from ${timer}
				where ${timer.sourceProjectId} = ${scope.projectId}
					and ${isOld(scope, timer.createdAt)}
					and not (
						${isFullHourSql(timer.createdAt)}
						and (
							${timer.status} = ${TimerEntryStatus.PENDING}
							or (${isFullHourSql(timer.scheduledTime)}
								and coalesce(${isFullHourSql(timer.claimedAt)}, true))
						)
					)`,
		);
	});
	return { rows: 0, state: "done" };
}

/** The id of a provider contains the time. `pending:` ones are of Ploy. */
const hashed = (messageId: Column) => sql`case
	when ${messageId} ~ '^(sha256|pending):' then ${messageId}
	else 'sha256:' || encode(sha256(convert_to(${messageId}, 'UTF8')), 'hex') end`;

async function findEmail(scope: CleanupScope): Promise<StepResult> {
	const { emailInbound: received, emailMessage: sent } = tables;
	await withStatementTimeout(FIND_TIMEOUT_MS, async (tx) => {
		await find(
			tx,
			scope,
			"received",
			sql`select ${received.id} from ${received}
				where ${received.organizationId} = ${scope.organizationId}
					and ${received.projectId} = ${scope.projectId}
					and ${isOld(scope, received.createdAt)}
					and not ${isAnonymous(received.id, [
						received.createdAt,
						received.updatedAt,
						received.sesReceivedAt,
						received.deliveredAt,
						received.nextAttemptAt,
					])}`,
		);
		await find(
			tx,
			scope,
			"sent",
			sql`select ${sent.id} from ${sent}
				where ${sent.projectId} = ${scope.projectId}
					and ${isOld(scope, sent.createdAt)}
					and not (
						${isAnonymous(sent.id, [sent.createdAt, sent.updatedAt])}
						and coalesce(${sent.providerMessageId} = ${hashed(sent.providerMessageId)}, true)
					)`,
		);
	});
	return { rows: 0, state: "done" };
}

/**
 * Cleans the rows of one kind that were written down, and forgets those that
 * are done. `clean` gets their ids as `page(id)`, and answers with the ids that
 * are done and the number of rows it has cleaned.
 */
function cleanFound(
	kind: Kind,
	clean: (scope: CleanupScope, page: SQL) => SQL,
	size = CLEANUP_BATCH_SIZE,
): CleanupStep["run"] {
	const { projectRequestLogsCleanupRow: row } = tables;
	return async (scope, position) => {
		const ofKind = sql`${row.projectId} = ${scope.projectId} and ${row.kind} = ${kind}`;
		return await withStatementTimeout(STATEMENT_TIMEOUT_MS, async (tx) => {
			const page = await tx.execute<{ id: string }>(sql`
				select ${row.id} from ${row}
				where ${ofKind} and ${row.id} > ${position?.id ?? ""}
				order by ${row.id} limit ${size}`);
			if (page.rows.length === 0) {
				return { rows: 0, state: "done" };
			}
			const ids = page.rows.map(({ id }) => id);
			const result = await tx.execute<{ done: string[]; count: number }>(
				clean(scope, sql`unnest(${sql.param(ids)}::text[]) page(id)`),
			);
			const [{ done, count }] = result.rows;
			await tx.execute(sql`
				delete from ${row}
				where ${ofKind} and ${row.id} = any(${sql.param(done)}::text[])`);
			return {
				rows: count,
				state: ids.length < size ? "done" : "more",
				position: { id: ids[ids.length - 1], until: null },
			};
		});
	};
}

/** The rows of the page whose work has ended, with their new ids. */
const ended = (page: SQL, table: Table, id: Column, isEnded: SQL) => sql`
	ended as materialized (
		select page.id,
			-- One from after the change is random already.
			case when char_length(page.id) = 36 then page.id else ${randomId} end as new_id
		from ${page} join ${table} on ${id} = page.id
		where ${isEnded}
	)`;

/** The rows that were cleaned, and those that are gone, are done. */
const done = (page: SQL, table: Table, id: Column) => sql`select
	array(
		select id from cleaned
		union all
		select page.id from ${page}
		where not exists (select 1 from ${table} where ${id} = page.id)
	) as done,
	(select count(*)::int from cleaned) as count`;

function cleanMessages(_scope: CleanupScope, page: SQL): SQL {
	const { queueMessage: message, queueMessageDelivery: delivery } = tables;
	const isEnded = sql`${message.status} in ${oneOf(ENDED_MESSAGE)}`;
	return sql`
		with ${ended(page, message, message.id, isEnded)},
		cleaned as (
			update ${message} set
				id = ended.new_id,
				created_at = ${hour(message.createdAt)},
				updated_at = ${hour(message.updatedAt)},
				visible_at = ${hour(message.visibleAt)},
				acknowledged_at = ${hour(message.acknowledgedAt)},
				dead_lettered_at = ${hour(message.deadLetteredAt)}
			from ended where ${message.id} = ended.id and ${isEnded}
			returning ended.id, ended.new_id
		), deliveries as (
			update ${delivery} set
				id = ${randomId},
				message_id = cleaned.new_id,
				created_at = ${hour(delivery.createdAt)}
			from cleaned where ${delivery.messageId} = cleaned.id
		), waiting as (
			-- Only when it is due matters from now on.
			update ${message} set created_at = ${hour(message.createdAt)}
			from ${page}
			where ${message.id} = page.id
				and ${message.status} = ${MessageStatus.PENDING}
				and not ${isFullHourSql(message.createdAt)}
		)
		${done(page, message, message.id)}`;
}

function cleanRuns(_scope: CleanupScope, page: SQL): SQL {
	const { workflowExecution: run, workflowStepExecution: step } = tables;
	const isOngoing = sql`${run.status} in ${oneOf(ONGOING_RUN)}`;
	const isEnded = sql`(
		(not ${isOngoing} and coalesce(${run.completedAt}, ${run.updatedAt})
			< now() - ${hours(ENDED_RUN_HOURS)})
		-- Held until somebody cancels it, perhaps for ever.
		or (${run.errorMessage} is not distinct from ${WORKFLOW_ACKNOWLEDGEMENT_PENDING}
			and coalesce(${run.dispatchedAt}, ${run.startedAt}, ${run.createdAt})
				< now() - ${hours(ENDED_RUN_HOURS)})
	)`;
	return sql`
		with ${ended(page, run, run.id, isEnded)},
		cleaned as (
			update ${run} set
				id = ended.new_id,
				created_at = ${hour(run.createdAt)},
				updated_at = ${hour(run.updatedAt)},
				started_at = ${hour(run.startedAt)},
				completed_at = ${hour(run.completedAt)},
				resume_at = null,
				dispatched_at = null,
				trace_id = null
			from ended where ${run.id} = ended.id and ${isEnded}
			returning ended.id, ended.new_id
		), steps as (
			update ${step} set
				id = ${randomId},
				workflow_execution_id = cleaned.new_id,
				idempotency_key = replace(${step.idempotencyKey}, cleaned.id || ':', cleaned.new_id || ':'),
				created_at = ${hour(step.createdAt)},
				output = ${roundedStepOutputSql(step)}
			from cleaned where ${step.workflowExecutionId} = cleaned.id
		), waiting as (
			-- The time it came in is its place in the line until it starts.
			update ${run} set
				trace_id = null,
				created_at = case when ${run.startedAt} is null
					then ${run.createdAt} else ${hour(run.createdAt)} end
			from ${page}
			where ${run.id} = page.id
				and ${isOngoing}
				and not ${isEnded}
				and (${run.traceId} is not null
					or (${run.startedAt} is not null and not ${isFullHourSql(run.createdAt)}))
		)
		${done(page, run, run.id)}`;
}

function cleanCronRuns(_scope: CleanupScope, page: SQL): SQL {
	const { cronExecution: run } = tables;
	const isEnded = sql`${run.status} not in ${oneOf(ONGOING_CRON_RUN)}`;
	return sql`
		with ${ended(page, run, run.id, isEnded)},
		cleaned as (
			update ${run} set
				id = ended.new_id,
				created_at = ${hour(run.createdAt)},
				scheduled_time = ${hour(run.scheduledTime)},
				triggered_at = ${hour(run.triggeredAt)},
				completed_at = ${hour(run.completedAt)},
				trace_id = null
			from ended where ${run.id} = ended.id and ${isEnded}
			returning ended.id, ended.new_id
		)
		${done(page, run, run.id)}`;
}

/** What still waits is rounded by the broker when it ends. */
function cleanTimers(_scope: CleanupScope, page: SQL): SQL {
	const { timerEntry: timer } = tables;
	const unlessPending = (column: Column) => sql`case
		when ${timer.status} = ${TimerEntryStatus.PENDING} then ${column}
		else ${hour(column)} end`;
	return sql`
		with old as materialized (
			select page.id,
				split_part(page.id, '/', 1) as timer_id,
				substr(page.id, strpos(page.id, '/') + 1) as entry_id
			from ${page}
		), cleaned as (
			update ${timer} set
				created_at = ${hour(timer.createdAt)},
				scheduled_time = ${unlessPending(timer.scheduledTime)},
				claimed_at = ${unlessPending(timer.claimedAt)}
			from old
			where ${timer.timerId} = old.timer_id and ${timer.id} = old.entry_id
			returning 1
		)
		select array(select id from old) as done,
			(select count(*)::int from cleaned) as count`;
}

function cleanReceivedEmail(scope: CleanupScope, page: SQL): SQL {
	const {
		emailComposeDispatch: compose,
		emailDeliveryNotification: notice,
		emailInbound: received,
		emailMessage: sent,
	} = tables;
	const isEnded = sql`(${received.status} <> ${EmailInboundStatus.RECEIVED}
		and ${received.updatedAt} < now() - ${hours(RECEIVED_EMAIL_HOURS)}
		and not exists (
			select 1 from ${notice}
			where ${notice.inboundId} = ${received.id}
				and ${notice.status} in ('pending', 'sending')
		))`;
	return sql`
		with ${ended(page, received, received.id, isEnded)},
		cleaned as (
			update ${received} set
				id = ended.new_id,
				created_at = ${hour(received.createdAt)},
				updated_at = ${hour(received.updatedAt)},
				ses_received_at = ${hour(received.sesReceivedAt)},
				delivered_at = ${hour(received.deliveredAt)},
				next_attempt_at = null
			from ended where ${received.id} = ended.id and ${isEnded}
			returning ended.id, ended.new_id
		), notices as (
			update ${notice} set
				id = ${randomId},
				inbound_id = cleaned.new_id,
				dedupe_key = replace(${notice.dedupeKey}, cleaned.id, cleaned.new_id),
				provider_message_id = ${hashed(notice.providerMessageId)},
				created_at = ${hour(notice.createdAt)},
				updated_at = ${hour(notice.updatedAt)},
				next_attempt_at = ${hour(notice.nextAttemptAt)},
				sent_at = ${hour(notice.sentAt)}
			from cleaned where ${notice.inboundId} = cleaned.id
		), composed as (
			update ${compose} set
				id = ${randomId},
				inbound_id = cleaned.new_id,
				provider_message_id = ${hashed(compose.providerMessageId)},
				created_at = ${hour(compose.createdAt)}
			from cleaned where ${compose.inboundId} = cleaned.id
		), answers as (
			update ${sent} set inbound_id = cleaned.new_id
			from cleaned
			where ${sent.projectId} = ${scope.projectId}
				and ${sent.inboundId} = cleaned.id
		)
		${done(page, received, received.id)}`;
}

function cleanSentEmail(scope: CleanupScope, page: SQL): SQL {
	const {
		emailInbound: received,
		emailMessage: sent,
		emailSuppression: block,
	} = tables;
	const isEnded = sql`${sent.createdAt} < now() - ${hours(SENT_EMAIL_HOURS)}`;
	return sql`
		with ${ended(page, sent, sent.id, isEnded)},
		cleaned as (
			update ${sent} set
				id = ended.new_id,
				created_at = ${hour(sent.createdAt)},
				updated_at = ${hour(sent.updatedAt)},
				provider_message_id = ${hashed(sent.providerMessageId)},
				-- One that was deleted has left its id here.
				inbound_id = (
					select ${received.id} from ${received}
					where ${received.id} = ${sent.inboundId}
				)
			from ended where ${sent.id} = ended.id and ${isEnded}
			returning ended.id, ${sent.toAddress}, ${sent.status}
		), blocks as (
			update ${block} set
				id = ${randomId},
				created_at = ${hour(block.createdAt)}
			from (
				select distinct to_address from cleaned
				where status in ${oneOf([
					EmailMessageStatus.BOUNCED,
					EmailMessageStatus.COMPLAINED,
				])}
			) refused
			where ${block.email} = refused.to_address
				and (${block.organizationId} is null
					or ${block.organizationId} = ${scope.organizationId})
				and not ${isFullHourSql(block.createdAt)}
		)
		${done(page, sent, sent.id)}`;
}

async function cleanReplyAddresses(scope: CleanupScope): Promise<StepResult> {
	const { emailReplyRelay: relay } = tables;
	return await batch(async (tx) => {
		const result = await tx.execute(sql`
			update ${relay} set
				id = ${randomId},
				created_at = ${hour(relay.createdAt)},
				updated_at = ${hour(relay.updatedAt)}
			where ${relay}.ctid = any(array(
				select ${relay}.ctid from ${relay}
				where ${relay.projectId} = ${scope.projectId}
					and ${isOld(scope, relay.createdAt)}
					and not ${isAnonymous(relay.id, [relay.createdAt, relay.updatedAt])}
				limit ${CLEANUP_BATCH_SIZE}
			))`);
		return result.rowCount ?? 0;
	});
}

export const WORK_STEPS: CleanupStep[] = [
	{ name: "waiting-messages", run: findWaitingMessages },
	{ name: "ended-messages", run: findEndedMessages },
	{ name: "runs", run: findRuns },
	{ name: "email", run: findEmail },
	{ name: "reply-addresses", run: cleanReplyAddresses },
];

/** Repeated every hour until no work from before the change is left. */
export const CLEAN_WORK_STEPS: CleanupStep[] = [
	{ name: "queue-messages", run: cleanFound("message", cleanMessages) },
	{
		name: "workflow-runs",
		run: cleanFound("run", cleanRuns, SMALL_BATCH_SIZE),
	},
	{ name: "cron-runs", run: cleanFound("cron", cleanCronRuns) },
	{ name: "timers", run: cleanFound("timer", cleanTimers) },
	{
		name: "received-email",
		run: cleanFound("received", cleanReceivedEmail, SMALL_BATCH_SIZE),
	},
	{ name: "sent-email", run: cleanFound("sent", cleanSentEmail) },
];
