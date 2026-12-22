// Siosia 2.25 (FR-420–422, V157, V158): a new pickup time by agreement, in the engine. Same cases as
// sql-ride-time.test.ts (V19).

import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/core/defaults";
import { Engine, emptyDb, type DbState, type EngineConfig, type PushEvent } from "../../src/core/engine";
import { timeAskLive, timeBounds } from "../../src/core/rideTime";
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
  const out = fn(e);
  pushes.push(...e.effects.push);
  return out;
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
const booking = (t = PICKUP, extra: { appointmentId?: string; leg?: "back" } = {}) => at((e) => e.bookRide("client", { ...trip, scheduledFor: t, ...extra }));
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
