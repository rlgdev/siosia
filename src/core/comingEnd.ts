// 2.24 (V155, FR-418): heading home ends a running childcare appointment where the client will be.
// The end only moves within the booked time, never past it. Pure: used by the engine (twin of
// siosia_coming_end in the SQL) and by the heading-home sheet. No imports.

const MIN = 60_000;
/** The new end is on a mark of this many minutes. */
const MARK_MIN = 5;
/** The ride home is picked up this long after the new end. */
export const RIDE_HOME_AFTER_MIN = 10;

/** Childcare itself, or an entry priced on it (the YOLO events). */
export const isChildcare = (serviceId: string, base?: string | null): boolean => serviceId === "childcare" || base === "childcare";

export interface ComingEndInput {
  startsAt: number;
  durationMin: number;
  /** The length before heading home shortened it; null / absent = never shortened. */
  bookedMin?: number | null;
}

/**
 * The length (minutes from the start) once someone is `minutes` away at `now`, or null when the
 * appointment is not running. ETA down to the whole minute, up to the next 5-minute mark (later than
 * now), at least 15 minutes, at most the booked length.
 */
export function comingEndLength(a: ComingEndInput, now: number, minutes: number): number | null {
  if (now < a.startsAt || now >= a.startsAt + a.durationMin * MIN) return null;
  const eta = Math.floor((now + minutes * MIN) / MIN);
  let end = Math.ceil(eta / MARK_MIN) * MARK_MIN * MIN;
  if (end <= now) end += MARK_MIN * MIN;
  const booked = a.bookedMin ?? a.durationMin;
  return Math.min(booked, Math.max(15, Math.ceil((end - a.startsAt) / MIN)));
}
