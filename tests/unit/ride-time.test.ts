// Siosia 2.25 (FR-420–422, V157, V158): a new pickup time by agreement, in the engine. Same cases as
// sql-ride-time.test.ts (V19).

import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/core/defaults";
import { Engine, emptyDb, type DbState, type EngineConfig, type PushEvent } from "../../src/core/engine";
import { askWindow, lateForStart, timeAskLive, timeBounds } from "../../src/core/rideTime";
import type { Place } from "../../src/core/types";

const MIN = 60_000;
const T0 = Date.UTC(2026, 9, 20, 10, 0);
const HOME: Place = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const PARK: Place = { lat: 52.2297, lng: 21.0122, label: "Plac Zamkowy" };
const CFG: EngineConfig = { ...DEFAULT_CONFIG, inviteCode: "PILOT", masters: [] };

let db: DbState;
let now: number;
let pushes: PushEvent[];
const at = <T>(fn: (e: Engine) => T): T => {
  const e = new Engine(db, CFG, now);
  try {
    return fn(e);
  } finally {
    pushes.push(...e.effects.push); // a refused call may still have told something (the sweep)
  }
};
const code = (fn: () => unknown) => {
  try {
    fn();
    return "no error";
  } catch (e) {
    return (e as Error).message;
  }
};
function user(uid: string, nick: string, vehicle = false) {
  at((e) => e.join(uid, "pilot", `dev-${uid}`));
  at((e) => e.saveProfile(uid, nick, "en"));
  if (vehicle) at((e) => e.saveVehicle(uid, { make: "Porsche", model: "Taycan", colour: "Zielony", plate: `W ${uid}`, seats: 4 }));
}

const trip = { pickup: PARK, dropoff: HOME, estKm: 5, estMin: 15, fareIsEstimate: false };
const PICKUP = T0 + 120 * MIN;
const booking = (t = PICKUP, extra: { appointmentId?: string; leg?: "there" | "back" } = {}) => at((e) => e.bookRide("client", { ...trip, scheduledFor: t, ...extra }));
function claimed(t = PICKUP) {
  const r = booking(t);
  at((e) => e.claimBooking("driver", r.id));
  pushes = [];
  return r.id;
}
/** A ride for now, taken by the driver. */
function nowRide() {
  at((e) => e.setOnline("driver", true));
  const r = at((e) => e.requestRide("client", trip));
  const offer = at((e) => e.heartbeat("driver", PARK)).offer!;
  at((e) => e.decideOffer("driver", offer.id, "accept"));
  pushes = [];
  return r.id;
}
const ask = (uid: string, id: string, to: number) => at((e) => e.askRideTime(uid, id, to));
const answer = (uid: string, id: string, askId: string, a: "accept" | "decline" | "withdraw") => at((e) => e.answerRideTime(uid, id, askId, a));
const state = (uid: string) => at((e) => e.myState(uid));
const view = (uid: string, id: string) => at((e) => e.getRide(uid, id));
const row = (id: string) => db.rides[id];
const sent = () => pushes.filter((p) => p.kind.startsWith("ride_time_")).map((p) => `${p.kind}>${p.userId}`);

beforeEach(() => {
  db = emptyDb();
  now = T0;
  pushes = [];
  user("client", "Toria");
  user("driver", "Roman", true);
  user("other", "Ewa", true);
});

describe("the bounds (V157)", () => {
  const sched = T0 + 60 * MIN;
  it("a booked ride: the rider later only, the driver 15 minutes either way, never in the past", () => {
    const booked = (role: "rider" | "driver", t: number, n = T0) => timeBounds({ status: "scheduled", scheduledFor: t, role }, n);
    expect(booked("rider", sched)).toEqual({ min: sched + MIN, max: sched + 15 * MIN });
    expect(booked("driver", sched)).toEqual({ min: sched - 15 * MIN, max: sched + 15 * MIN });
    expect(booked("driver", T0 + 5 * MIN)).toEqual({ min: T0 + MIN, max: T0 + 20 * MIN });
    // the agreed time passed (a driver waiting): the minutes count from now
    expect(booked("rider", T0 - 10 * MIN)).toEqual({ min: T0 + MIN, max: T0 + 15 * MIN });
  });
  it("a ride for now: up to 90 minutes ahead, whole minutes", () => {
    expect(timeBounds({ status: "accepted", scheduledFor: null, role: "rider" }, T0 + 20_000)).toEqual({ min: T0 + MIN, max: T0 + 90 * MIN });
  });
  it("live only for the driver and time asked about, before the start and the new time", () => {
    const ride = { status: "accepted" as const, driverId: "d", scheduledFor: sched, timeAsk: { to: sched + 5 * MIN, from: sched, driver: "d" } };
    expect(timeAskLive(ride, T0)).toBe(true);
    expect(timeAskLive({ ...ride, status: "in_progress" }, T0)).toBe(false);
    expect(timeAskLive({ ...ride, driverId: "x" }, T0)).toBe(false);
    expect(timeAskLive({ ...ride, scheduledFor: sched + MIN }, T0)).toBe(false);
    expect(timeAskLive(ride, sched + 5 * MIN)).toBe(false);
  });
});

describe("asking and answering (FR-420–422)", () => {
  it("the rider asks, the driver sees a card and accepts: the ride moves, the rider is told", () => {
    const id = claimed();
    const v = ask("client", id, PICKUP + 10 * MIN + 30_000);
    expect(v.timeAsk).toMatchObject({ to: PICKUP + 10 * MIN, from: PICKUP, by: "rider", mine: true, at: T0 });
    expect(row(id).scheduledFor).toBe(PICKUP);
    expect(view("driver", id).timeAsk).toMatchObject({ mine: false });
    expect(state("driver").timeAsk?.id).toBe(id);
    expect(state("client").timeAsk).toBeNull();
    expect(state("other").timeAsk).toBeNull();
    expect(sent()).toEqual(["ride_time_asked>driver"]);
    expect(pushes[0].params).toEqual({ at: PICKUP, to: PICKUP + 10 * MIN, from: PICKUP, booked: true, pickup: PARK.label, who: "Toria" });
    pushes = [];
    const done = answer("driver", id, v.timeAsk!.id, "accept");
    expect(done).toMatchObject({ scheduledFor: PICKUP + 10 * MIN, dispatchStartedAt: PICKUP + 10 * MIN, status: "scheduled", fare: v.fare });
    expect(done.timeAsk).toBeUndefined();
    expect(sent()).toEqual(["ride_time_accepted>client"]);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].params).toMatchObject({ to: PICKUP + 10 * MIN, from: PICKUP, who: "Roman", booked: true });
    expect(state("driver").timeAsk).toBeNull();
  });

  it("who may ask what: strangers, the bounds, rides no longer to be moved", () => {
    const id = claimed();
    expect(code(() => ask("other", id, PICKUP + 5 * MIN))).toBe("not_found");
    expect(code(() => ask("client", "nope", PICKUP + 5 * MIN))).toBe("not_found");
    for (const bad of [PICKUP - MIN, PICKUP, PICKUP + 16 * MIN, NaN, Infinity]) expect(code(() => ask("client", id, bad))).toBe("bad_time");
    for (const bad of [PICKUP - 16 * MIN, PICKUP, PICKUP + 16 * MIN]) expect(code(() => ask("driver", id, bad))).toBe("bad_time");
    expect(ask("driver", id, PICKUP - 15 * MIN).timeAsk).toMatchObject({ by: "driver", mine: true });
    expect(state("client").timeAsk?.id).toBe(id);
    row(id).status = "in_progress";
    expect(code(() => ask("client", id, PICKUP + 5 * MIN))).toBe("illegal_transition");
    row(id).status = "requested";
    expect(code(() => ask("client", id, PICKUP + 5 * MIN))).toBe("illegal_transition");
  });

  it("the other side may replace it; decline and withdraw; a replaced id is stale", () => {
    const id = claimed();
    const first = ask("client", id, PICKUP + 10 * MIN).timeAsk!;
    expect(code(() => answer("client", id, first.id, "accept"))).toBe("forbidden");
    expect(code(() => answer("client", id, first.id, "decline"))).toBe("forbidden");
    expect(code(() => answer("driver", id, first.id, "withdraw"))).toBe("forbidden");
    expect(code(() => answer("other", id, first.id, "accept"))).toBe("not_found");
    expect(code(() => answer("driver", id, first.id, "maybe" as "accept"))).toBe("bad_input");
    const second = ask("driver", id, PICKUP + 5 * MIN).timeAsk!;
    expect(code(() => answer("driver", id, first.id, "accept"))).toBe("changed");
    pushes = [];
    answer("client", id, second.id, "decline");
    expect(row(id)).toMatchObject({ scheduledFor: PICKUP, timeAsk: null });
    expect(sent()).toEqual(["ride_time_declined>driver"]);
    expect(code(() => answer("client", id, second.id, "accept"))).toBe("changed");
    const third = ask("client", id, PICKUP + 3 * MIN).timeAsk!;
    pushes = [];
    expect(answer("client", id, third.id, "withdraw").timeAsk).toBeUndefined();
    expect(pushes).toEqual([]);
  });

  it("a booking nobody took changes at once, without a push", () => {
    const r = booking();
    pushes = [];
    const v = ask("client", r.id, PICKUP + 15 * MIN);
    expect(v).toMatchObject({ scheduledFor: PICKUP + 15 * MIN, dispatchStartedAt: PICKUP + 15 * MIN, status: "scheduled" });
    expect(v.timeAsk).toBeUndefined();
    expect(pushes).toEqual([]);
  });

  it("a ride for now: no old time, no 'set off' after it did, the no-show counts from the new time", () => {
    const id = nowRide();
    expect(code(() => ask("client", id, T0 + 91 * MIN))).toBe("bad_time");
    const a = ask("client", id, T0 + 20 * MIN).timeAsk!;
    expect(a.from).toBeNull();
    expect(pushes[0].params).toMatchObject({ from: null, booked: false });
    const v = answer("driver", id, a.id, "accept");
    expect(v).toMatchObject({ scheduledFor: T0 + 20 * MIN, departedAt: T0, dispatchStartedAt: T0, status: "accepted" });
    pushes = [];
    at((e) => e.depart("driver", id));
    expect(pushes).toEqual([]);
    at((e) => e.advance("driver", id, "arrived"));
    now = T0 + 20 * MIN + CFG.timers.noShowS * 1000 - 1000;
    expect(code(() => at((e) => e.cancelRide("driver", id, "no_show")))).toBe("too_early");
    now += 1000;
    at((e) => e.cancelRide("driver", id, "no_show"));
    expect(row(id).cancelReason).toBe("no_show");
  });
});

describe("an ask ends by itself (V157)", () => {
  const asked = () => {
    const id = claimed();
    return { id, a: ask("client", id, PICKUP + 10 * MIN).timeAsk! };
  };
  const stale = (id: string, askId: string) => {
    expect(state("driver").timeAsk).toBeNull();
    expect(view("client", id).timeAsk).toBeUndefined();
    expect(code(() => answer("client", id, askId, "withdraw"))).toBe("changed");
  };

  it("when the driver releases the booking", () => {
    const { id, a } = asked();
    at((e) => e.releaseBooking("driver", id));
    stale(id, a.id);
    at((e) => e.claimBooking("driver", id)); // the same driver again: the old ask stays gone
    stale(id, a.id);
    at((e) => e.releaseBooking("driver", id));
    at((e) => e.claimBooking("other", id));
    stale(id, a.id);
  });

  it("when the ride is offered again (redispatch), also to the next driver", () => {
    const id = nowRide();
    const a = ask("client", id, T0 + 20 * MIN).timeAsk!;
    at((e) => e.cancelRide("driver", id, "other"));
    expect(row(id).status).toBe("requested");
    stale(id, a.id);
    at((e) => e.setOnline("other", true));
    const offer = at((e) => e.heartbeat("other", PARK)).offer!;
    at((e) => e.decideOffer("other", offer.id, "accept"));
    expect(state("other").timeAsk).toBeNull();
  });

  it("when the time asked for has passed, and when the trip starts", () => {
    const { id, a } = asked();
    now = PICKUP + 10 * MIN;
    at((e) => e.sweep());
    expect(row(id).status).toBe("accepted");
    expect(view("client", id).timeAsk).toBeUndefined();
    expect(code(() => answer("client", id, a.id, "withdraw"))).toBe("changed");
    const b = ask("client", id, now + 5 * MIN).timeAsk!;
    at((e) => e.advance("driver", id, "arrived"));
    expect(view("client", id).timeAsk).toBeDefined();
    at((e) => e.advance("driver", id, "in_progress"));
    expect(code(() => answer("client", id, b.id, "withdraw"))).toBe("changed");
  });

  it("when the booking's start window begins the ask stays", () => {
    now = PICKUP - 31 * MIN; // 2.26: an ask made long before would have lapsed 30 minutes before the pickup
    const { id, a } = asked();
    now = PICKUP - 30 * MIN;
    expect(view("driver", id)).toMatchObject({ status: "accepted", timeAsk: { id: a.id } });
    expect(answer("driver", id, a.id, "accept")).toMatchObject({ status: "accepted", scheduledFor: PICKUP + 10 * MIN });
  });

  /** An accepted childcare appointment with the driver as carer. */
  function appointment(start: number, durationMin = 60) {
    at((e) => e.setOffers("driver", ["childcare"]));
    const pub = at((e) => e.getProfile("driver"))!.publicId!;
    const a = at((e) => e.requestService("client", { serviceId: "childcare", providerId: pub, startsAt: start, durationMin, place: HOME, note: "" }));
    at((e) => e.answerAppointment("driver", a.id, "accept"));
    return a.id;
  }

  it("when the appointment moves or ends early; the attached ride says who may ask", () => {
    const apptId = appointment(PICKUP - 90 * MIN);
    const r = booking(PICKUP, { appointmentId: apptId, leg: "back" });
    at((e) => e.claimBooking("driver", r.id));
    const attached = () => at((e) => e.getAppointment("client", apptId)).rides[0];
    expect(attached()).toMatchObject({ mine: true, canAskTime: true });
    const a = ask("client", r.id, PICKUP + 10 * MIN).timeAsk!;
    expect(attached().timeAsk).toMatchObject({ id: a.id, mine: true });
    expect(at((e) => e.getAppointment("driver", apptId)).rides[0]).not.toHaveProperty("canAskTime");
    db.rides[r.id].scheduledFor = PICKUP + 20 * MIN; // as an appointment change or heading home does
    stale(r.id, a.id);
    expect(attached().timeAsk).toBeUndefined();
  });

  it("an accepted change of the appointment's time ends it", () => {
    const apptId = appointment(PICKUP - 90 * MIN);
    const r = booking(PICKUP, { appointmentId: apptId, leg: "back" });
    at((e) => e.claimBooking("driver", r.id));
    const a = ask("client", r.id, PICKUP + 10 * MIN).timeAsk!;
    at((e) => e.proposeChange("client", apptId, { kind: "move", startsAt: PICKUP - 30 * MIN, durationMin: 60 }));
    at((e) => e.answerChange("driver", apptId, "accept"));
    expect(row(r.id).scheduledFor).not.toBe(PICKUP);
    stale(r.id, a.id);
  });

  it("refuses a time that runs into the driver's day, but only into something new", () => {
    const id = claimed();
    appointment(PICKUP + 20 * MIN);
    // 15 minutes of driving: from +5 it ends at +20, from +6 it runs into the appointment
    expect(code(() => ask("driver", id, PICKUP + 6 * MIN))).toBe("overlap");
    expect(code(() => ask("client", id, PICKUP + 10 * MIN))).toBe("overlap"); // whoever asks
    const b = ask("driver", id, PICKUP + 5 * MIN).timeAsk!;
    // one overlapping the old time too (ends at +10) is nothing new; it cannot be accepted as such, so it is moved there
    db.appointments![appointment(PICKUP + 600 * MIN)].startsAt = PICKUP - 50 * MIN;
    expect(answer("client", id, b.id, "accept").scheduledFor).toBe(PICKUP + 5 * MIN);
  });

  it("a ride for now taken during the carer's own running childcare can still be retimed", () => {
    const appt = appointment(T0 + 60 * MIN);
    const id = nowRide();
    db.appointments![appt].startsAt = T0 - 30 * MIN; // running now, until +30
    const a = ask("client", id, T0 + 10 * MIN).timeAsk!;
    expect(answer("driver", id, a.id, "accept").scheduledFor).toBe(T0 + 10 * MIN);
  });

  it("an appointment that begins only after the ride for now would have ended still clashes", () => {
    const id = nowRide(); // 15 minutes of driving: ends at +15
    db.appointments![appointment(T0 + 60 * MIN)].startsAt = T0 + 20 * MIN;
    expect(code(() => ask("client", id, T0 + 10 * MIN))).toBe("overlap");
  });

  it("another booking the driver took counts, and both accepts check again", () => {
    const id = claimed();
    const byRider = ask("client", id, PICKUP + 10 * MIN).timeAsk!;
    db.rides["x"] = { ...row(id), id: "x", riderId: "other", scheduledFor: PICKUP + 20 * MIN, timeAsk: null };
    expect(code(() => answer("driver", id, byRider.id, "accept"))).toBe("overlap");
    delete db.rides["x"];
    const a = ask("driver", id, PICKUP + 10 * MIN).timeAsk!;
    db.rides["x"] = { ...row(id), id: "x", riderId: "other", scheduledFor: PICKUP + 20 * MIN, timeAsk: null };
    expect(code(() => answer("client", id, a.id, "accept"))).toBe("overlap");
    expect(code(() => ask("driver", id, PICKUP + 10 * MIN))).toBe("overlap");
  });

  it("a moved account leaves a stale ask behind without breaking", () => {
    const { id, a } = asked();
    const { code: move } = at((e) => e.createTransfer("driver"));
    at((e) => e.redeemTransfer("newphone", move, "dev-new"));
    expect(row(id).driverId).toBe("newphone");
    expect(state("newphone").timeAsk).toBeNull();
    expect(code(() => answer("newphone", id, a.id, "accept"))).toBe("changed");
  });
});

describe("heading home and the attached ride (V155, V157)", () => {
  /** Childcare running for 220 of 300 minutes, the ride back home taken by the driver. */
  function running() {
    at((e) => e.setOffers("driver", ["childcare"]));
    const pub = at((e) => e.getProfile("driver"))!.publicId!;
    const start = T0 + 120 * MIN;
    const a = at((e) => e.requestService("client", { serviceId: "childcare", providerId: pub, startsAt: start, durationMin: 300, place: HOME, note: "" }));
    at((e) => e.answerAppointment("driver", a.id, "accept"));
    now = start + 220 * MIN;
    const t = now + 100 * MIN;
    const r = booking(t, { appointmentId: a.id, leg: "back" });
    at((e) => e.claimBooking("other", r.id));
    pushes = [];
    return { apptId: a.id, id: r.id, t };
  }

  it("an accepted ask on an attached ride sends nothing but the answer", () => {
    const { id, t } = running();
    const a = ask("client", id, t + 10 * MIN).timeAsk!;
    pushes = [];
    answer("other", id, a.id, "accept");
    expect(pushes.map((p) => `${p.kind}>${p.userId}`)).toEqual(["ride_time_accepted>client"]);
  });

  it("heading home moves the ride home and ends the ask", () => {
    const { apptId, id, t } = running();
    const a = ask("client", id, t + 10 * MIN).timeAsk!;
    at((e) => e.comingHome("client", apptId, 20));
    expect(row(id).scheduledFor).not.toBe(t);
    expect(state("other").timeAsk).toBeNull();
    expect(code(() => answer("other", id, a.id, "accept"))).toBe("changed");
  });
});

describe("an accepted ride keeps both people busy until it ends (V158)", () => {
  it("a booking of the driver in the gap, also one that only appears before the accept", () => {
    const id = nowRide();
    const a = ask("client", id, T0 + 75 * MIN).timeAsk!;
    const next = booking(T0 + 200 * MIN);
    at((e) => e.claimBooking("driver", next.id));
    row(next.id).scheduledFor = T0 + 40 * MIN;
    expect(code(() => answer("driver", id, a.id, "accept"))).toBe("overlap");
    expect(code(() => ask("client", id, T0 + 75 * MIN))).toBe("overlap");
    expect(code(() => ask("driver", id, T0 + 30 * MIN))).toBe("overlap"); // ends at +45
    ask("driver", id, T0 + 20 * MIN);
  });

  it("a booking of the rider in the gap counts too", () => {
    const id = nowRide();
    booking(T0 + 40 * MIN);
    expect(code(() => ask("client", id, T0 + 75 * MIN))).toBe("overlap");
  });

  it("one already before the old time's end is nothing new", () => {
    const id = claimed();
    Object.assign(row(id), { status: "accepted", acceptedAt: now });
    booking(PICKUP - 40 * MIN);
    expect(ask("client", id, PICKUP + 10 * MIN).timeAsk).toBeDefined();
    booking(PICKUP + 30 * MIN);
    row(Object.keys(db.rides).at(-1)!).scheduledFor = PICKUP + 20 * MIN;
    expect(code(() => ask("client", id, PICKUP + 10 * MIN))).toBe("overlap");
  });
});

describe("offers (V156, V158)", () => {
  it("an online driver whose own booked ride started gets no offers", () => {
    at((e) => e.setOnline("driver", true));
    const own = at((e) => e.bookRide("driver", { ...trip, scheduledFor: PICKUP }));
    at((e) => e.claimBooking("other", own.id));
    now = PICKUP - 10 * MIN;
    at((e) => e.heartbeat("driver", PARK));
    expect(row(own.id).status).toBe("accepted");
    at((e) => e.requestRide("client", trip));
    const st = at((e) => e.heartbeat("driver", PARK));
    expect([st.offer, st.nearbyRequests]).toEqual([null, null]);
  });

  it("a booking offered again shows its time; a ride for now none", () => {
    const id = claimed();
    now = PICKUP - 10 * MIN;
    at((e) => e.cancelRide("driver", id, "other"));
    at((e) => e.setOnline("other", true));
    expect(at((e) => e.heartbeat("other", PARK)).offer).toMatchObject({ rideId: id, scheduledFor: PICKUP });
    delete db.rides[id];
    db.offers = {};
    at((e) => e.requestRide("client", trip));
    expect(at((e) => e.heartbeat("other", PARK)).offer).toMatchObject({ scheduledFor: null });
  });
});

// ---------- 2.26 (FR-423–426, V159–V162). Same cases as sql-ride-time.test.ts (V19). ----------

const told = () => pushes.filter((p) => ["ride_time_asked", "ride_time_unanswered", "ride_late", "driver_late"].includes(p.kind)).map((p) => `${p.kind}>${p.userId}`);
const sweep = () => at((e) => e.sweep());
function carer(start: number, durationMin = 60) {
  at((e) => e.setOffers("driver", ["childcare"]));
  const pub = at((e) => e.getProfile("driver"))!.publicId!;
  const a = at((e) => e.requestService("client", { serviceId: "childcare", providerId: pub, startsAt: start, durationMin, place: HOME, note: "" }));
  at((e) => e.answerAppointment("driver", a.id, "accept"));
  return a.id;
}

describe("how long an ask waits (V159)", () => {
  const H = 60 * MIN;
  const w = (from: number | null, to: number, status: "scheduled" | "accepted" | "arrived" = "scheduled") => {
    const r = askWindow(T0, from, to, status);
    return [(r.until - T0) / MIN, r.remind === null ? null : (r.remind - T0) / MIN];
  };
  it("far: 12 hours, never into the last 30 minutes; near and for now: 5 minutes, at least 2", () => {
    expect(w(T0 + 24 * H, T0 + 24 * H + 10 * MIN)).toEqual([720, 60]);
    expect(w(T0 + 2 * H, T0 + 2 * H + 10 * MIN)).toEqual([90, 45]);
    expect(w(T0 + H + MIN, T0 + H + 5 * MIN)).toEqual([31, 15.5]);
    expect(w(T0 + H, T0 + H + 10 * MIN)).toEqual([5, 2.5]);
    expect(w(T0 + 3 * MIN, T0 + 10 * MIN)).toEqual([3, null]);
    expect(w(T0 + MIN, T0 + 10 * MIN)).toEqual([2, null]);
    expect(w(T0 - 10 * MIN, T0 + 5 * MIN, "arrived")).toEqual([2, null]);
    expect(w(T0 + 2 * H, T0 + 2 * H + MIN, "accepted")).toEqual([5, 2.5]);
    expect(w(null, T0 + 20 * MIN, "accepted")).toEqual([5, 2.5]);
    expect(w(null, T0 + 4 * MIN, "accepted")).toEqual([4, 2]);
    expect(w(null, T0 + 3 * MIN, "accepted")).toEqual([3, null]);
    expect(w(null, T0 + MIN, "accepted")).toEqual([1, null]);
    expect(askWindow(T0, null, T0 + 4 * MIN + 1, "accepted").remind).toBe(T0 + 2 * MIN); // whole ms
  });
  it("late for a start, whole minutes rounded up", () => {
    expect(lateForStart(null, 15, T0)).toBe(0);
    expect(lateForStart(T0 + 15 * MIN, 15, T0)).toBe(0);
    expect(lateForStart(T0 + 15 * MIN, 15, T0 + 1)).toBe(1);
    expect(lateForStart(T0 + H, 15, T0)).toBe(0);
    expect(lateForStart(T0, 15.5, T0)).toBe(16);
  });
});

describe("reminded once, then silence is said (V159)", () => {
  for (const [who, other] of [["client", "driver"], ["driver", "client"]] as const)
    it(`${who} asks: one reminder to ${other}, one "no answer" to ${who}`, () => {
      const id = claimed();
      const a = ask(who, id, PICKUP + 10 * MIN).timeAsk!;
      expect(a.until).toBe(PICKUP - 30 * MIN);
      pushes = [];
      now = T0 + 45 * MIN - 1;
      sweep();
      expect(told()).toEqual([]);
      now = T0 + 45 * MIN;
      sweep();
      sweep();
      expect(told()).toEqual([`ride_time_asked>${other}`]);
      expect(pushes[0].params).toMatchObject({ again: true, to: PICKUP + 10 * MIN, from: PICKUP, booked: true, who: who === "client" ? "Toria" : "Roman", at: PICKUP });
      expect(view(other, id).timeAsk).toMatchObject({ id: a.id, until: a.until });
      pushes = [];
      now = a.until!;
      expect(view(other, id).timeAsk).toBeUndefined(); // at the deadline it is over, swept or not
      sweep();
      sweep();
      expect(told()).toEqual([`ride_time_unanswered>${who}`]);
      expect(pushes[0].params).toMatchObject({ who: who === "client" ? "Roman" : "Toria", from: PICKUP });
      expect(row(id)).toMatchObject({ scheduledFor: PICKUP, timeAsk: null });
      expect(code(() => answer(other, id, a.id, "accept"))).toBe("changed");
    });

  it("an answer after the deadline gets changed, and the asker has been told", () => {
    const id = nowRide();
    const a = ask("client", id, T0 + 20 * MIN).timeAsk!;
    expect(a.until).toBe(T0 + 5 * MIN);
    pushes = [];
    now = T0 + 6 * MIN;
    expect(code(() => answer("driver", id, a.id, "accept"))).toBe("changed");
    expect(told()).toEqual(["ride_time_unanswered>client"]);
  });

  it("answered in time: nothing more is sent", () => {
    const id = claimed();
    const a = ask("client", id, PICKUP + 10 * MIN).timeAsk!;
    answer("driver", id, a.id, "decline");
    pushes = [];
    now = PICKUP - 30 * MIN;
    sweep();
    expect(told()).toEqual([]);
  });

  describe("an ask that ended another way says nothing", () => {
    const late = (id: string) => {
      pushes = [];
      now = PICKUP - 29 * MIN; // past the reminder and the deadline
      sweep();
      expect(told()).toEqual([]);
      expect(row(id).timeAsk ?? null).toBeNull();
    };
    const asked = () => {
      const id = claimed();
      ask("client", id, PICKUP + 10 * MIN);
      return id;
    };
    it("the trip starts", () => {
      const id = asked();
      Object.assign(row(id), { status: "in_progress", startedAt: now });
      late(id);
    });
    it("the ride is cancelled", () => {
      const id = asked();
      at((e) => e.cancelRide("client", id, "other"));
      late(id);
    });
    it("the driver releases it", () => {
      const id = asked();
      at((e) => e.releaseBooking("driver", id));
      late(id);
    });
    it("it is redispatched", () => {
      const id = asked();
      Object.assign(row(id), { status: "accepted", acceptedAt: now });
      at((e) => e.cancelRide("driver", id, "other"));
      late(id);
    });
    it("an appointment change moves it", () => {
      const apptId = carer(PICKUP - 90 * MIN);
      const r = booking(PICKUP, { appointmentId: apptId, leg: "back" });
      at((e) => e.claimBooking("driver", r.id));
      ask("client", r.id, PICKUP + 10 * MIN);
      at((e) => e.proposeChange("client", apptId, { kind: "move", startsAt: PICKUP - 30 * MIN, durationMin: 60 }));
      at((e) => e.answerChange("driver", apptId, "accept"));
      late(r.id);
    });
    it("heading home moves it", () => {
      const apptId = carer(T0 + 120 * MIN, 300);
      now = T0 + 340 * MIN;
      const t = now + 100 * MIN;
      const r = booking(t, { appointmentId: apptId, leg: "back" });
      at((e) => e.claimBooking("other", r.id));
      ask("client", r.id, t + 10 * MIN);
      at((e) => e.comingHome("client", apptId, 20));
      pushes = [];
      now = t - 29 * MIN;
      sweep();
      expect(told()).toEqual([]);
      expect(row(r.id).timeAsk).toBeNull();
    });
  });

  it("an ask from 2.25 (no deadline) lasts until the asked time and can be answered", () => {
    const id = claimed();
    const a = ask("client", id, PICKUP + 10 * MIN).timeAsk!;
    const raw = row(id).timeAsk!;
    delete raw.until;
    delete raw.remind;
    now = PICKUP - 29 * MIN;
    pushes = [];
    sweep();
    expect(told()).toEqual([]);
    expect(view("driver", id).timeAsk).not.toHaveProperty("until");
    expect(answer("driver", id, a.id, "accept").scheduledFor).toBe(PICKUP + 10 * MIN);
  });
});

describe("late for the appointment (V160)", () => {
  /** A ride there for the client, arriving 5 minutes early, driven by `driver`. */
  function there(driver: string | null = "other") {
    const apptId = carer(PICKUP + 20 * MIN);
    const r = booking(PICKUP, { appointmentId: apptId, leg: "there" });
    if (driver) at((e) => e.claimBooking(driver, r.id));
    pushes = [];
    return { apptId, id: r.id };
  }
  const agree = (asker: string, id: string, to: number, other: string) => answer(other, id, ask(asker, id, to).timeAsk!.id, "accept");
  const lates = () => pushes.filter((p) => p.kind === "ride_late");

  it("the carer hears how late, then that the passenger is on time again; unchanged says nothing", () => {
    const { apptId, id } = there();
    agree("client", id, PICKUP + 4 * MIN, "other");
    expect(lates()).toEqual([]);
    agree("client", id, PICKUP + 8 * MIN, "other");
    expect(lates()[0].params).toMatchObject({ minutes: 3 });
    pushes = [];
    agree("client", id, PICKUP + 14 * MIN, "other"); // late already, now later: told again
    expect(lates().map((p) => p.userId)).toEqual(["driver"]);
    expect(lates()[0]).toMatchObject({ appointmentId: apptId, rideId: null, params: { who: "Toria", minutes: 9, etaAt: PICKUP + 29 * MIN, at: PICKUP + 20 * MIN } });
    pushes = [];
    agree("other", id, PICKUP + 2 * MIN, "client");
    expect(lates()[0].params).toMatchObject({ minutes: 0, etaAt: PICKUP + 17 * MIN });
  });

  it("not the driver who agreed to it", () => {
    const { id } = there("driver");
    agree("client", id, PICKUP + 14 * MIN, "driver");
    expect(lates()).toEqual([]);
  });

  it("a booking nobody took tells at once", () => {
    const { id } = there(null);
    ask("client", id, PICKUP + 15 * MIN);
    expect(lates().map((p) => [p.userId, p.params.minutes])).toEqual([["driver", 10]]);
  });

  it("only the passenger sees the start and the minutes: never a driver (FR-114)", () => {
    const { apptId, id } = there(null);
    const none = (v: unknown) => expect(v).not.toHaveProperty("apptStartsAt");
    expect(view("client", id).apptStartsAt).toBe(PICKUP + 20 * MIN);
    const open = at((e) => e.openBookings("other", PARK));
    expect(open).toHaveLength(1);
    none(open[0].ride);
    at((e) => e.claimBooking("other", id));
    none(view("other", id));
    expect(at((e) => e.getAppointment("client", apptId)).rides[0]).toMatchObject({ estMin: 15, mine: true });
    expect(at((e) => e.getAppointment("driver", apptId)).rides[0]).not.toHaveProperty("estMin");
    at((e) => e.cancelRide("other", id, "other"));
    now = PICKUP - 10 * MIN;
    at((e) => e.setOnline("other", true));
    delete db.rides[id].excluded[0];
    db.rides[id].excluded = [];
    db.offers = {};
    const offer = at((e) => e.heartbeat("other", PARK)).offer!;
    expect(offer.rideId).toBe(id);
    none(offer);
  });

  it("a ride back says nothing about a start", () => {
    const apptId = carer(PICKUP - 90 * MIN);
    const r = booking(PICKUP, { appointmentId: apptId, leg: "back" });
    expect(view("client", r.id)).not.toHaveProperty("apptStartsAt");
  });
});

describe("running late (V161)", () => {
  it("a time agreed away and back does not bring the old note back", () => {
    const id = claimed();
    Object.assign(row(id), { status: "accepted", acceptedAt: now });
    at((e) => e.runningLate("driver", id, 10));
    for (const to of [PICKUP + 10 * MIN, PICKUP]) {
      const a = at((e) => e.askRideTime("driver", id, to)).timeAsk!;
      at((e) => e.answerRideTime("client", id, a.id, "accept"));
    }
    expect(row(id).scheduledFor).toBe(PICKUP);
    expect(view("client", id).late).toBeUndefined();
  });

  const late = (uid: string, id: string, min: number) => at((e) => e.runningLate(uid, id, min));
  const accepted = () => {
    const id = claimed();
    Object.assign(row(id), { status: "accepted", acceptedAt: now });
    return id;
  };

  it("the driver says it, both see it, the rider is told once per minutes and time", () => {
    const id = accepted();
    const v = late("driver", id, 10);
    expect(v.late).toEqual({ min: 10, at: T0, eta: PICKUP + 10 * MIN });
    expect(view("client", id).late).toEqual(v.late);
    expect(v.scheduledFor).toBe(PICKUP);
    expect(told()).toEqual(["driver_late>client"]);
    expect(pushes[0].params).toMatchObject({ minutes: 10, etaAt: PICKUP + 10 * MIN, driver: "Roman", at: PICKUP });
    now += 59_000;
    expect(late("driver", id, 10).late!.at).toBe(T0);
    expect(told()).toHaveLength(1);
    expect(late("driver", id, 15).late!.min).toBe(15);
    now += 61_000;
    late("driver", id, 15);
    expect(told()).toHaveLength(3);
  });

  it("who and when", () => {
    const id = claimed();
    expect(code(() => late("client", id, 5))).toBe("not_found");
    expect(code(() => late("other", id, 5))).toBe("not_found");
    expect(code(() => late("driver", "nope", 5))).toBe("not_found");
    expect(code(() => late("driver", id, 5))).toBe("illegal_transition");
    Object.assign(row(id), { status: "accepted", acceptedAt: now });
    expect(code(() => late("driver", id, 7))).toBe("bad_input");
    Object.assign(row(id), { status: "arrived", arrivedAt: now });
    expect(code(() => late("driver", id, 5))).toBe("illegal_transition");
  });

  it("ends when the driver arrives, or the time or the driver changes", () => {
    const id = accepted();
    late("driver", id, 5);
    const a = ask("client", id, PICKUP + 10 * MIN).timeAsk!;
    answer("driver", id, a.id, "accept");
    expect(view("client", id).late).toBeUndefined();
    late("driver", id, 5);
    at((e) => e.advance("driver", id, "arrived"));
    expect(view("client", id).late).toBeUndefined();
    row(id).status = "accepted";
    row(id).driverId = "other";
    expect(view("client", id).late).toBeUndefined();
  });

  it("a ride for now has no expected time", () => {
    const id = nowRide();
    expect(late("driver", id, 5).late).toMatchObject({ eta: null });
    expect(pushes[0].params).toMatchObject({ etaAt: null });
  });

  it("a silent driver who said so is given that much longer", () => {
    const id = accepted();
    late("driver", id, 15);
    now = PICKUP + 29 * MIN; // without the note: lost since PICKUP + 15
    sweep();
    expect(row(id).driverId).toBe("driver");
    now = PICKUP + 30 * MIN;
    sweep();
    expect(row(id)).toMatchObject({ status: "requested", driverId: null });
  });
});

describe("several asks (V162)", () => {
  it("timeAsks holds every live ask awaiting me, oldest first; timeAsk is the first", () => {
    const a = claimed();
    const b = claimed(PICKUP + 24 * 60 * MIN);
    ask("client", b, PICKUP + 24 * 60 * MIN + 5 * MIN);
    now += MIN;
    ask("client", a, PICKUP + 5 * MIN);
    const s = state("driver");
    expect(s.timeAsks!.map((r) => r.id)).toEqual([b, a]);
    expect(s.timeAsk!.id).toBe(b);
    expect(state("client")).toMatchObject({ timeAsk: null, timeAsks: [] });
  });
});
