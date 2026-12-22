// 2.25 (FR-420–422, V157): changing a ride's pickup time by agreement. Pure: used by the engine (twin
// of siosia_time_live and the bounds in siosia_ask_ride_time) and by the slider sheet. No runtime imports.

import type { RideStatus, Role } from "./types";

const MIN = 60_000;
/** A booked ride moves at most this far from its time in one ask. */
export const RIDE_TIME_STEP_MAX_MIN = 15;
/** A ride ordered for now has no agreed time: the asked pickup is at most this far ahead. */
export const NOW_RIDE_MAX_MIN = 90;

export interface TimeAskRide {
  status: RideStatus;
  driverId: string | null;
  scheduledFor?: number | null;
  timeAsk?: { to: number; from: number | null; driver: string; until?: number } | null;
}

/** Whether the ride is still the one asked about: its stage, driver and time (twin of siosia_time_matches). */
export function timeAskMatches(ride: TimeAskRide): boolean {
  const a = ride.timeAsk;
  return (
    !!a &&
    (ride.status === "scheduled" || ride.status === "accepted" || ride.status === "arrived") &&
    ride.driverId === a.driver &&
    (ride.scheduledFor ?? null) === a.from
  );
}

/**
 * Whether the ride's ask still stands (V157, V159): anything that changed the ride's driver, time or
 * stage ends it, and so does its deadline (an ask from 2.25 has none: it lasts until the asked time).
 */
export function timeAskLive(ride: TimeAskRide, now: number): boolean {
  const a = ride.timeAsk;
  return !!a && timeAskMatches(ride) && a.to > now && now < (a.until ?? a.to);
}

/**
 * How long an ask made now waits for its answer, and when the other side is reminded (FR-425, V159;
 * twin of siosia_ask_window). Near (now-ride, or the pickup within the hour): 5 minutes, never past
 * the pickup but at least 2. Else: 12 hours, never into the last 30 minutes before the pickup.
 */
export function askWindow(at: number, from: number | null, to: number, status: RideStatus): { until: number; remind: number | null } {
  const near = status !== "scheduled" || from == null || from - at <= 60 * MIN;
  const until = near
    ? Math.min(to, Math.max(at + 2 * MIN, Math.min(at + 5 * MIN, from ?? Infinity)))
    : Math.min(to, at + 720 * MIN, from! - 30 * MIN);
  const remind = until - at >= 4 * MIN ? at + Math.floor(Math.min(60 * MIN, (until - at) / 2)) : null;
  return { until, remind };
}

/** Whole minutes after the start on arrival, rounded up; 0 = in time or no start (FR-423, V160). */
export function lateForStart(startsAt: number | null | undefined, estMin: number, pickupAt: number): number {
  return startsAt == null ? 0 : Math.max(0, Math.ceil((pickupAt + estMin * MIN - startsAt) / MIN));
}

/**
 * The first and last whole minute `role` may ask for. A booked ride: the rider later only (up to 15
 * minutes), the driver 15 minutes either way, never in the past; its own time is not a change. A ride
 * for now (no scheduledFor): up to 90 minutes ahead.
 */
export function timeBounds(ride: { status: RideStatus; scheduledFor?: number | null; role: Role }, now: number): { min: number; max: number } {
  const next = (Math.floor(now / MIN) + 1) * MIN;
  const t = ride.scheduledFor;
  if (t == null) return { min: next, max: Math.floor((now + NOW_RIDE_MAX_MIN * MIN) / MIN) * MIN };
  const low = ride.role === "rider" ? (Math.floor(t / MIN) + 1) * MIN : Math.ceil((t - RIDE_TIME_STEP_MAX_MIN * MIN) / MIN) * MIN;
  return { min: Math.max(next, low), max: Math.floor((Math.max(t, now) + RIDE_TIME_STEP_MAX_MIN * MIN) / MIN) * MIN };
}
