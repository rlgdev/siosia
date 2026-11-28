// Sends what the database queued in push_outbox to every Web Push subscription of its user.
// Pure logic with injected I/O (database, web-push), so it is unit-tested in Node
// (tests/unit/push.test.ts) and wired to Supabase + web-push in index.ts (Deno).
// 2.18 (OPS-2, OPS-3, V133): a row past its kind's maximum age is dropped with a reason, never sent; every
// row is handled on its own (a failing query or send costs that row its attempt, never the others); a
// send that hangs is given up after SEND_TIMEOUT_MS; rows a run had no time left for are released
// without costing them an attempt. The backoff between attempts lives in the claim (next_attempt_at).

import { PUSH_KINDS, pushEventPassed, pushMaxAgeMin, pushText, pushUrl, type PushKind, type PushParams } from "../_shared/push-text.ts";

export interface OutboxRow {
  id: number;
  user_id: string;
  kind: PushKind;
  ride_id: string | null;
  /** 2.0: appointment notifications carry their appointment (tag) and open Planned. */
  appointment_id?: string | null;
  /** 2.3: a chat_message row carries its room in params.room (tag and open URL) and the message's
   *  id in params.messageId (C6: a message already read is dropped); ride_id / appointment_id are
   *  set too, for the outbox's own bookkeeping. */
  params: PushParams;
  lang: string;
  tz: string;
  /** When the row was queued (ISO, as siosia_claim_push returns it) — the chat grace and the maximum age count from here. */
  created_at?: string | null;
  attempts: number;
}

export interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** 2.18 (OPS-3): how one send goes out — aborted by `signal` after SEND_TIMEOUT_MS; `ttlS` = what is left of the row's maximum age. */
export interface SendOptions {
  signal?: AbortSignal;
  ttlS?: number;
}

export interface Deps {
  /** Claims unsent rows atomically (siosia_claim_push: each claim counts as an attempt). */
  pending(limit: number): Promise<OutboxRow[]>;
  subscriptions(userId: string): Promise<Subscription[]>;
  /** Encrypts and posts one message; throws an error with `statusCode` when the push service refuses. */
  send(sub: Subscription, payload: string, opts?: SendOptions): Promise<void>;
  markSent(id: number): Promise<void>;
  /** Releases the claim so a later run tries again (the claim's next_attempt_at keeps the backoff). */
  markFailed(id: number): Promise<void>;
  /** 2.18 (OPS-2): done without sending, and why ("too_old"); without it the row is marked sent. */
  markDropped?(id: number, reason: string): Promise<void>;
  /** 2.18 (OPS-3): a claimed row this run did not get to — claim and attempt given back; without it, markFailed. */
  release?(row: OutboxRow): Promise<void>;
  dropSubscription(endpoint: string): Promise<void>;
  /** 2.3 (C6): whether the recipient has read this message meanwhile (messages.read_at is set). */
  isMessageRead(messageId: string): Promise<boolean>;
  /** Waits before a chat message younger than CHAT_GRACE_MS is checked (default: a timer; tests inject). */
  wait?(ms: number): Promise<void>;
  /** The clock (default Date.now; tests inject). */
  now?(): number;
}

export interface DispatchResult {
  sent: number;
  failed: number;
  dropped: number;
  /** 2.3 (C6): chat messages read before they went out — marked done, no push. */
  skipped: number;
  /** 2.18 (OPS-2): rows past their kind's maximum age — marked done (dropped = too_old), no push. */
  expired: number;
  /** 2.18 (OPS-3): rows this run had no time left for — given back without costing an attempt. */
  released: number;
}

/** Appointment and booking notifications open Planned (FR-125: a booking's Take it lives there in 2.0,
 *  "./" is S1; 2.1: appt_open's I can do it too, FR-162); ride ones open the app (the active ride
 *  shows). A held ride / D1 still wins on launch. 2.3: a chat message opens its room (FR-222) — the
 *  room comes from params; without one, the app. */
/** A database call as supabase-js makes it (`db.rpc(fn, args)` resolves to { data, error }). */
export type Rpc = (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>;

const missingFunction = (e: unknown): boolean => {
  const err = e as { code?: string; message?: string } | null;
  return err?.code === "PGRST202" || /could not find the function/i.test(String(err?.message ?? ""));
};

/**
 * 2.12.3: claims the queued rows of the kinds this push-text words (siosia_claim_push(limit, kinds));
 * a database not migrated to 2.12.3 yet has only the 1-argument claim — used then, so a dispatch
 * redeployed before the SQL still sends everything (such a database queues no newer kinds).
 */
export async function claimRows(rpc: Rpc, limit: number): Promise<OutboxRow[]> {
  const two = await rpc("siosia_claim_push", { p_limit: limit, p_kinds: PUSH_KINDS });
  if (!two.error) return (two.data as OutboxRow[] | null) ?? [];
  if (!missingFunction(two.error)) throw two.error;
  const one = await rpc("siosia_claim_push", { p_limit: limit });
  if (one.error) throw one.error;
  return (one.data as OutboxRow[] | null) ?? [];
}

export const openUrl = (kind: PushKind, params?: PushParams, appointmentId?: string | null, rideId?: string | null): string =>
  pushUrl(kind, params, appointmentId, rideId);

/** A message is claimed at most this many times (= runs); then it is given up. */
export const MAX_ATTEMPTS = 5;

/** 2.3 (C6): a chat message is queued the moment it is stored, while a recipient looking at the
 *  thread marks it read a moment later (siosia_chat with p_mark_read). A chat row younger than this
 *  is held for the rest of the time, then dropped if read — so the mark-read lands first and the
 *  thread in front gets no push for what it already shows (V48). */
export const CHAT_GRACE_MS = 2000;

/** 2.18 (OPS-3): one send to one push service is given up after this long (and tried again later). */
export const SEND_TIMEOUT_MS = 10_000;

/**
 * 2.18 (OPS-3): a run starts no new row after this long; the rows left are released (no attempt
 * spent) for the next run. Well inside an Edge Function's wall-clock limit.
 */
export const RUN_BUDGET_MS = 60_000;

/** 2.18 (OPS-2): the age of a row in ms, or null when the claim did not say when it was queued. */
export function rowAgeMs(row: Pick<OutboxRow, "created_at">, now: number): number | null {
  const queued = Date.parse(row.created_at ?? "");
  return Number.isFinite(queued) ? now - queued : null;
}

/**
 * 2.18 (OPS-2): whether a row is past its kind's maximum age (unknown age: never), or about a moment
 * that has passed (pushEventPassed: a reminder after the start, a booking's news after its ride).
 */
export function tooOld(row: Pick<OutboxRow, "kind" | "created_at"> & { params?: PushParams | null }, now: number): boolean {
  if (pushEventPassed(row.kind, row.params as Record<string, unknown> | undefined, now)) return true;
  const age = rowAgeMs(row, now);
  return age !== null && age > pushMaxAgeMin(row.kind) * 60_000;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The read check must never block a push: a hiccup (or an id the database does not know) = send. */
async function isRead(deps: Deps, messageId: string): Promise<boolean> {
  try {
    return await deps.isMessageRead(messageId);
  } catch {
    return false;
  }
}

/**
 * 2.18 (OPS-3): a send raced against SEND_TIMEOUT_MS. On time-out the controller is aborted (a sender
 * that honours the signal stops) and the send counts as a transient failure (status 0: tried again).
 */
async function sendWithTimeout(deps: Deps, sub: Subscription, payload: string, ttlS: number): Promise<void> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(Object.assign(new Error("push send timed out"), { statusCode: 0, timeout: true }));
    }, SEND_TIMEOUT_MS);
  });
  try {
    await Promise.race([deps.send(sub, payload, { signal: ctl.signal, ttlS }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

type Outcome = "sent" | "done" | "failed" | "skipped" | "expired";

/** One row, on its own: whatever it throws stays with it (OPS-3). */
async function one(deps: Deps, row: OutboxRow, result: DispatchResult): Promise<Outcome> {
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? sleep;
  const params = row.params ?? {};
  // 2.18 (OPS-2): after an outage an old "your driver is here" says nothing true — dropped, with a reason.
  if (tooOld(row, now())) {
    if (deps.markDropped) await deps.markDropped(row.id, "too_old");
    else await deps.markSent(row.id);
    return "expired";
  }
  if (row.kind === "chat_message") {
    // The rows come oldest first and were all claimed together, so the waits of one run add up
    // to about CHAT_GRACE_MS at most (the row stays claimed: a parallel run cannot take it).
    const queued = Date.parse(row.created_at ?? "");
    const left = Number.isFinite(queued) ? Math.min(CHAT_GRACE_MS, CHAT_GRACE_MS - (now() - queued)) : 0;
    if (left > 0) await wait(left);
    if (params.messageId && (await isRead(deps, params.messageId))) {
      await deps.markSent(row.id);
      return "skipped";
    }
  }
  const text = pushText(row.kind, params, row.lang, row.tz, row.appointment_id ?? row.ride_id);
  // kind and room (chat) let the service worker hand a message to the thread that is open (push-sw.js).
  const payload = JSON.stringify({
    ...text,
    url: openUrl(row.kind, params, row.appointment_id, row.ride_id),
    kind: row.kind,
    ...(row.kind === "chat_message" && params.room ? { room: params.room } : {})
  });
  // The push service keeps an undelivered message only as long as it is still worth showing.
  const age = rowAgeMs(row, now()) ?? 0;
  const ttlS = Math.max(60, Math.min(3600, Math.round((pushMaxAgeMin(row.kind) * 60_000 - Math.max(0, age)) / 1000)));
  const subs = await deps.subscriptions(row.user_id);
  let delivered = 0;
  let retry = false;
  for (const sub of subs) {
    try {
      await sendWithTimeout(deps, sub, payload, ttlS);
      delivered++;
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode ?? 0;
      // 404 / 410: the subscription is gone for good (app removed, permission revoked).
      if (status === 404 || status === 410) {
        try {
          await deps.dropSubscription(sub.endpoint);
        } catch {
          /* dropped next time it answers 410 again */
        }
        result.dropped++;
      } else retry = true;
    }
  }
  if (delivered > 0 || subs.length === 0 || !retry || row.attempts >= MAX_ATTEMPTS) {
    await deps.markSent(row.id);
    return delivered > 0 ? "sent" : "done";
  }
  await deps.markFailed(row.id);
  return "failed";
}

export async function dispatch(deps: Deps, limit = 100): Promise<DispatchResult> {
  const result: DispatchResult = { sent: 0, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 0 };
  const now = deps.now ?? Date.now;
  const started = now();
  const rows = await deps.pending(limit);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    // 2.18 (OPS-3): out of time — the rest go back as they were, for the next run.
    if (now() - started > RUN_BUDGET_MS) {
      for (const rest of rows.slice(i)) {
        try {
          if (deps.release) await deps.release(rest);
          else await deps.markFailed(rest.id);
          result.released++;
        } catch {
          /* its claim lapses on its own (next_attempt_at) */
        }
      }
      break;
    }
    try {
      const outcome = await one(deps, row, result);
      if (outcome === "sent") result.sent++;
      else if (outcome === "failed") result.failed++;
      else if (outcome === "skipped") result.skipped++;
      else if (outcome === "expired") result.expired++;
    } catch {
      // 2.18 (OPS-3): a failed query (subscriptions, markSent) costs this row its attempt — only it.
      result.failed++;
      try {
        await deps.markFailed(row.id);
      } catch {
        /* the claim lapses on its own */
      }
    }
  }
  return result;
}
