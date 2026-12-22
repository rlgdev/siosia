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
  timeAsk?: { to: number; from: number | null; driver: string } | null;
}

/** Whether the ride's ask still stands (V157): anything that changed the ride's driver, time or stage ends it. */
export function timeAskLive(ride: TimeAskRide, now: number): boolean {
  const a = ride.timeAsk;
  return (
    !!a &&
    (ride.status === "scheduled" || ride.status === "accepted" || ride.status === "arrived") &&
    ride.driverId === a.driver &&
    (ride.scheduledFor ?? null) === a.from &&
    a.to > now
  );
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
