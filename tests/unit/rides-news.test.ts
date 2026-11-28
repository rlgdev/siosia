// Siosia 2.18 part 1 server rules in the engine (the SQL twin is tests/unit/sql-rides-news.test.ts —
// same cases, V19): a live ride's news to the people it affects (RIDE-1, V132), a booking given back
// offered again (RIDE-3, V136), a ride in progress that ends without Complete (RIDE-2, V135), standby
// that a booked ride switched on (RIDE-5, V137).

import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import { Engine, emptyDb, type DbState, type EngineConfig, type PushEvent } from "../../src/core/engine";
import { destination } from "../../src/core/geo";
import { riderEndAt, rideOverdueMs } from "../../src/core/lifecycle";
import { ServerError, type LatLng, type RideView } from "../../src/core/types";
import { pushText, pushUrl } from "../../supabase/functions/_shared/push-text";

const MIN = 60_000;
const PICKUP = { lat: 52.2297, lng: 21.0122, label: "Centrum" };
const DROPOFF = { ...destination(PICKUP, 60, 3), label: "Praga" };
const NEAR: LatLng = destination(PICKUP, 0, 1);
const CFG: EngineConfig = { ...DEFAULT_CONFIG, services: DEFAULT_SERVICES, inviteCode: "PILOT" };
const TZ = "Europe/Warsaw";

let db: DbState;
let now: number;
let pushes: PushEvent[];
const at = <T>(fn: (e: Engine) => T): T => {
  const e = new Engine(db, CFG, now);
  const out = fn(e);
  pushes.push(...e.effects.push);
  return out;
};
const code = (fn: () => unknown): string => {
  try {
    fn();
    return "ok";
  } catch (e) {
    return e instanceof ServerError ? e.code : String(e);
  }
};
const sent = () => pushes.map((p) => `${p.kind}>${p.userId}`).sort();
const news = () => pushes.filter((p) => p.kind.startsWith("ride_")).map((p) => `${p.kind}>${p.userId}`).sort();
const last = (kind: string, uid: string) => pushes.filter((p) => p.kind === kind && p.userId === uid).at(-1)!;
const bell = (uid: string) => at((e) => e.notifications(uid)).items.map((n) => n.kind);

function user(uid: string, nick: string, vehicle = false) {
  at((e) => e.join(uid, "pilot", `dev-${uid}`));
  at((e) => e.saveProfile(uid, nick, "en"));
  if (vehicle) at((e) => e.saveVehicle(uid, { make: "Toyota", model: "Yaris", colour: "Red", plate: `wx ${uid}`, seats: 4 }));
}
const request = (uid = "rider"): RideView =>
  at((e) => e.requestRide(uid, { pickup: PICKUP, dropoff: DROPOFF, estKm: 3.42, estMin: 10, fareIsEstimate: false }));
/** The rider's ride accepted by `driver`. */
function accepted(driver = "d1", rider = "rider"): RideView {
  const r = request(rider);
  at((e) => e.setOnline(driver, true));
  const o = at((e) => e.heartbeat(driver, NEAR)).offer!;
  at((e) => e.decideOffer(driver, o.id, "accept"));
  return r;
}
/** …and under way. */
function underway(driver = "d1"): RideView {
  const r = accepted(driver);
  at((e) => e.advance(driver, r.id, "arrived"));
  at((e) => e.advance(driver, r.id, "in_progress"));
  return at((e) => e.getRide("rider", r.id));
}

beforeEach(() => {
  db = emptyDb();
  now = Date.UTC(2026, 10, 30, 9, 0, 0);
  pushes = [];
  user("rider", "Ola");
  for (const d of ["d1", "d2", "d3"]) user(d, d.toUpperCase(), true);
  pushes = [];
});

describe("2.18 a live ride's news (RIDE-1, FR-394, V132)", () => {
  it("the rider cancels: the driver hears it, with a push and a bell entry, opening the ride", () => {
    const r = accepted();
    pushes = [];
    at((e) => e.cancelRide("rider", r.id));
    expect(news()).toEqual(["ride_cancelled>d1"]);
    const p = last("ride_cancelled", "d1");
    expect(p.params).toMatchObject({ by: "rider", rider: "Ola", pickup: "Centrum" });
    expect(bell("d1")[0]).toBe("ride_cancelled");
    expect(pushText("ride_cancelled", p.params, "en", TZ, r.id)).toEqual({
      title: "Ola cancelled the ride",
      body: "Pickup at Centrum is off — no need to go there.",
      tag: `ride:${r.id}`
    });
    expect(pushText("ride_cancelled", p.params, "pl", TZ, r.id).title).toBe("Ola anuluje kurs");
    expect(pushUrl("ride_cancelled", p.params, null, r.id)).toBe(`./?open=history&ride=${r.id}`);
    // a request nobody took yet: nobody else to tell
    const again = request();
    pushes = [];
    at((e) => e.cancelRide("rider", again.id));
    expect(news()).toEqual([]);
  });

  it("the driver marks a no-show: the rider hears it", () => {
    const r = accepted();
    at((e) => e.advance("d1", r.id, "arrived"));
    now += 6 * MIN;
    at((e) => e.heartbeat("d1", null));
    pushes = [];
    at((e) => e.cancelRide("d1", r.id, "no_show"));
    expect(news()).toEqual(["ride_cancelled>rider"]);
    expect(pushText("ride_cancelled", last("ride_cancelled", "rider").params, "en", TZ, r.id).title).toBe("D1 ended the ride");
  });

  it("a request nobody took expires: the rider hears it", () => {
    const r = request();
    pushes = [];
    now += CFG.timers.expiryS * 1000 + 1000;
    at((e) => e.sweep());
    expect(news()).toEqual(["ride_expired>rider"]);
    expect(pushText("ride_expired", last("ride_expired", "rider").params, "en", TZ, r.id)).toMatchObject({
      title: "No driver found",
      body: "Nobody took your ride from Centrum. Ask again if you still need it."
    });
  });

  it("the driver gives up: the rider hears the ride is offered to others; a silent driver is told it is no longer theirs", () => {
    const r = accepted();
    pushes = [];
    at((e) => e.cancelRide("d1", r.id, "vehicle_problem"));
    expect(news()).toEqual(["ride_searching>rider"]);
    const p = last("ride_searching", "rider").params;
    expect(p).toMatchObject({ reason: "driver", driver: "D1" });
    expect(pushText("ride_searching", p, "en", TZ, r.id).body).toBe("D1 can't take your ride from Centrum, so we offer it to other drivers. The fare stays.");
    expect(pushUrl("ride_searching", p, null, r.id)).toBe("./");

    // d2 takes it, then goes silent for 15 min
    const o = at((e) => e.heartbeat("d2", NEAR));
    at((e) => e.setOnline("d2", true));
    const card = at((e) => e.heartbeat("d2", NEAR)).offer ?? o.offer!;
    at((e) => e.decideOffer("d2", card.id, "accept"));
    pushes = [];
    now += 15 * MIN + 1000;
    at((e) => e.sweep());
    expect(news()).toEqual(["ride_searching>rider", "ride_taken_away>d2"]);
    expect(last("ride_searching", "rider").params.reason).toBe("driver_lost");
    expect(pushText("ride_taken_away", last("ride_taken_away", "d2").params, "en", TZ, r.id).body).toBe(
      "No sign of you for 15 minutes, so Ola's ride from Centrum went to other drivers."
    );
    expect(bell("d2")[0]).toBe("ride_taken_away");
  });

  it("a booking whose driver is still busy at its time goes to other drivers — the driver hears it; one that lapses tells both", () => {
    const b = at((e) => e.bookRide("rider", { pickup: PICKUP, dropoff: DROPOFF, estKm: 3, estMin: 10, fareIsEstimate: false, scheduledFor: now + 60 * MIN }));
    at((e) => e.claimBooking("d1", b.id));
    // d1 is driving someone else when the booking is due
    user("rider2", "Ewa");
    accepted("d1", "rider2");
    pushes = [];
    now += 76 * MIN; // past the booked time + 15 min
    at((e) => e.heartbeat("d1", null));
    at((e) => e.sweep());
    expect(news()).toContain("ride_taken_away>d1");
    expect(last("ride_taken_away", "d1").params.reason).toBe("busy");
    expect(at((e) => e.getRide("rider", b.id)).status).toBe("requested");

    // a booking that lapses while its rider is still on another ride: the rider hears; its driver too
    const b2 = at((e) => e.bookRide("rider2", { pickup: PICKUP, dropoff: DROPOFF, estKm: 3, estMin: 10, fareIsEstimate: false, scheduledFor: now + 60 * MIN }));
    at((e) => e.claimBooking("d2", b2.id));
    pushes = [];
    now += 76 * MIN;
    at((e) => e.heartbeat("d1", null));
    at((e) => e.sweep());
    expect(at((e) => e.getRide("rider2", b2.id)).status).toBe("expired");
    expect(news()).toEqual(expect.arrayContaining(["ride_expired>rider2", "ride_cancelled>d2"]));
    expect(last("ride_expired", "rider2").params.reason).toBe("busy");
    expect(last("ride_cancelled", "d2").params.reason).toBe("expired");
    // the rider's words say why — never "Nobody took your ride" (d2 had it)
    const words = pushText("ride_expired", last("ride_expired", "rider2").params, "en", TZ, b2.id);
    expect(words.title).toBe("Booking lapsed");
    expect(words.body).toMatch(/you were still on another ride, so the booking lapsed/);
    expect(pushText("ride_expired", last("ride_expired", "rider2").params, "pl", TZ, b2.id).title).toBe("Rezerwacja wygasła");
  });

  it("an appointment's ride: its passenger hears a failure as appt_ride_failed, not twice", () => {
    at((e) => e.setOffers("d3", ["childcare"]));
    const a = at((e) =>
      e.requestService("rider", { serviceId: "childcare", providerId: at((x) => x.getProfile("d3"))!.publicId!, startsAt: now + 26 * 60 * MIN, durationMin: 180, place: PICKUP, note: "" })
    );
    at((e) => e.answerAppointment("d3", a.id, "accept"));
    const b = at((e) =>
      e.bookRide("rider", { pickup: PICKUP, dropoff: DROPOFF, estKm: 3, estMin: 10, fareIsEstimate: false, scheduledFor: a.startsAt - 60 * MIN, appointmentId: a.id, leg: "there" })
    );
    now = b.scheduledFor! - 15 * MIN; // opened to dispatch
    at((e) => e.sweep());
    expect(at((e) => e.getRide("rider", b.id)).status).toBe("requested");
    pushes = [];
    now = b.scheduledFor! + 16 * MIN + CFG.timers.expiryS * 1000;
    at((e) => e.sweep());
    expect(at((e) => e.getRide("rider", b.id)).status).toBe("expired");
    expect(sent()).toContain("appt_ride_failed>rider");
    expect(sent()).not.toContain("ride_expired>rider");
  });

  it("an appointment's ride the driver ends as a no-show: its passenger hears it once, as appt_ride_failed", () => {
    at((e) => e.setOffers("d3", ["childcare"]));
    const a = at((e) =>
      e.requestService("rider", { serviceId: "childcare", providerId: at((x) => x.getProfile("d3"))!.publicId!, startsAt: now + 26 * 60 * MIN, durationMin: 180, place: PICKUP, note: "" })
    );
    at((e) => e.answerAppointment("d3", a.id, "accept"));
    const b = at((e) =>
      e.bookRide("rider", { pickup: PICKUP, dropoff: DROPOFF, estKm: 3, estMin: 10, fareIsEstimate: false, scheduledFor: a.startsAt - 60 * MIN, appointmentId: a.id, leg: "there" })
    );
    at((e) => e.claimBooking("d1", b.id));
    now = b.scheduledFor! - 29 * MIN; // started: d1 on the way
    at((e) => e.sweep());
    at((e) => e.advance("d1", b.id, "arrived"));
    now = b.scheduledFor! + 6 * MIN; // a booked ride's wait counts from its time
    at((e) => e.heartbeat("d1", null));
    pushes = [];
    at((e) => e.cancelRide("d1", b.id, "no_show"));
    expect(at((e) => e.getRide("rider", b.id)).status).toBe("cancelled");
    expect(sent().filter((x) => x.endsWith(">rider"))).toEqual(["appt_ride_failed>rider"]);
    expect(sent()).toContain("appt_ride_failed>d3");
  });
});

describe("2.18 a booking given back is offered again (RIDE-3, FR-396, V136)", () => {
  it("announced to every driver who could take it but the one who gave it back; the rider's words stay true", () => {
    const b = at((e) => e.bookRide("rider", { pickup: PICKUP, dropoff: DROPOFF, estKm: 3, estMin: 10, fareIsEstimate: false, scheduledFor: now + 3 * 60 * MIN }));
    expect(sent()).toEqual(["booking_new>d1", "booking_new>d2", "booking_new>d3"]);
    at((e) => e.claimBooking("d1", b.id));
    pushes = [];
    at((e) => e.releaseBooking("d1", b.id));
    expect(sent()).toEqual(["booking_new>d2", "booking_new>d3", "booking_released>rider"]);
    expect(pushText("booking_released", last("booking_released", "rider").params, "en", TZ, b.id).body).toMatch(/we offer it to other drivers again/);
    expect(bell("d2")[0]).toBe("booking_new");
    // a driver who deletes their profile gives theirs back too
    at((e) => e.claimBooking("d2", b.id));
    pushes = [];
    at((e) => e.deleteProfile("d2"));
    expect(sent()).toEqual(["booking_new>d1", "booking_new>d3", "booking_released>rider"]);
  });
});

describe("2.18 a ride in progress that ends without Complete (RIDE-2, FR-395, V135)", () => {
  it("max(3 × the estimate, 60 min)", () => {
    expect(rideOverdueMs(10)).toBe(60 * MIN);
    expect(rideOverdueMs(30)).toBe(90 * MIN);
    expect(riderEndAt({ status: "in_progress", startedAt: 1000, requestedAt: 0, estMin: 25 })).toBe(1000 + 75 * MIN);
    expect(riderEndAt({ status: "arrived", startedAt: null, requestedAt: 0, estMin: 25 })).toBeNull();
  });

  it("ends by itself, completed by the system, once the driver has been silent that long — never while they heartbeat", () => {
    const r = underway();
    // the driver's app keeps beating: the ride stays (the driver only forgot Complete)
    for (let i = 0; i < 7; i++) {
      now += 10 * MIN;
      at((e) => e.heartbeat("d1", null));
    }
    expect(at((e) => e.getRide("rider", r.id)).status).toBe("in_progress");
    // silent from now on
    pushes = [];
    now += 60 * MIN - 1000;
    at((e) => e.sweep());
    expect(at((e) => e.getRide("rider", r.id)).status).toBe("in_progress");
    now += 1000;
    at((e) => e.sweep());
    const v = at((e) => e.getRide("rider", r.id));
    expect(v).toMatchObject({ status: "completed", cancelledBy: "system", cancelReason: "driver_silent", actualKm: null, actualMin: null, fare: r.fare });
    expect(at((e) => e.myState("rider")).ride).toBeNull(); // the rider is free again
    expect(news()).toEqual(["ride_ended>d1", "ride_ended>rider"]);
    expect(pushText("ride_ended", last("ride_ended", "rider").params, "en", TZ, r.id).title).toBe("Ride ended by itself");
    expect(pushText("ride_ended", last("ride_ended", "rider").params, "en", TZ, r.id).body).toMatch(/the driver's phone/);
    expect(pushText("ride_ended", last("ride_ended", "d1").params, "en", TZ, r.id).body).toMatch(/^No sign of your phone/); // the driver's own
    expect(at((e) => e.getRide("rider", r.id)).endedAt).toBe(now); // swept the moment it became overdue
    expect(pushUrl("ride_ended", last("ride_ended", "rider").params, null, r.id)).toBe(`./?open=history&ride=${r.id}`);
    // costs and earnings count it like any completed ride
    expect(at((e) => e.earnings("d1"))).toMatchObject({ todayCount: 1, todayTotal: r.fare });
  });

  it("a ride stuck in progress long before (a backlog from before 2.18) ends at the moment it became overdue, quietly", () => {
    const r = underway();
    const started = at((e) => e.getRide("rider", r.id)).startedAt!;
    now += 90 * 24 * 60 * MIN; // nothing swept it for 90 days
    pushes = [];
    at((e) => e.sweep());
    const v = at((e) => e.getRide("rider", r.id));
    expect(v).toMatchObject({ status: "completed", cancelledBy: "system", cancelReason: "driver_silent" });
    expect(v.endedAt).toBe(started + rideOverdueMs(10)); // in its own day and week, not today's
    expect(news()).toEqual([]); // no "ride ended" 90 days on
    expect(at((e) => e.earnings("d1"))).toMatchObject({ todayCount: 0 });
  });

  it("the rider's End ride: too early before its time, then completed by the rider; the driver is told", () => {
    const r = underway();
    expect(code(() => at((e) => e.riderEnd("d1", r.id)))).toBe("not_found");
    expect(code(() => at((e) => e.riderEnd("rider", r.id)))).toBe("too_early");
    now += 59 * MIN;
    at((e) => e.heartbeat("d1", null));
    expect(code(() => at((e) => e.riderEnd("rider", r.id)))).toBe("too_early");
    now += MIN;
    at((e) => e.heartbeat("d1", null)); // the driver's app is open — only Complete was forgotten
    pushes = [];
    const v = at((e) => e.riderEnd("rider", r.id));
    expect(v).toMatchObject({ status: "completed", cancelledBy: "rider", cancelReason: "rider_ended", actualKm: null });
    expect(news()).toEqual(["ride_ended>d1"]);
    expect(pushText("ride_ended", last("ride_ended", "d1").params, "en", TZ, r.id).title).toBe("Ola ended the ride");
    expect(code(() => at((e) => e.riderEnd("rider", r.id)))).toBe("illegal_transition");
    expect(at((e) => e.myState("d1")).ride).toBeNull();
    expect(at((e) => e.myState("rider")).pendingReceipt?.id).toBe(r.id);
  });
});

describe("2.18 standby a booked ride switched on (RIDE-5, FR-397, V137)", () => {
  /** d1's claimed booking, started (the driver on duty, standby on). */
  function started(): RideView {
    const b = at((e) => e.bookRide("rider", { pickup: PICKUP, dropoff: DROPOFF, estKm: 3, estMin: 10, fareIsEstimate: false, scheduledFor: now + 60 * MIN }));
    at((e) => e.claimBooking("d1", b.id));
    now += 31 * MIN;
    at((e) => e.sweep());
    expect(at((e) => e.getRide("rider", b.id)).status).toBe("accepted");
    expect(at((e) => e.myState("d1")).standby).toBe(true);
    return b;
  }

  it("ends when that ride is cancelled — no more new-request notifications", () => {
    const b = started();
    at((e) => e.cancelRide("rider", b.id));
    expect(at((e) => e.myState("d1")).standby).toBe(false);
    // the ride had put the driver online: that ends too, so the open app's next beat brings nothing back
    expect(at((e) => e.heartbeat("d1", PICKUP))).toMatchObject({ driverOnline: false, standby: false, standbyBooked: false });
    pushes = [];
    request("rider");
    expect(sent()).not.toContain("request_new>d1");
  });

  it("ends when that ride is taken away; stays when the driver went online themselves", () => {
    const b = started();
    now += 45 * MIN; // 15 min past the booked time, the driver silent all along
    at((e) => e.sweep());
    expect(at((e) => e.getRide("rider", b.id)).status).toBe("requested");
    expect(at((e) => e.myState("d1")).standby).toBe(false);

    // the driver chose to go online: standby is theirs, a ride's end leaves it
    at((e) => e.cancelRide("rider", b.id));
    const r = accepted("d2");
    at((e) => e.setOnline("d2", true));
    at((e) => e.cancelRide("rider", r.id));
    expect(at((e) => e.myState("d2")).standby).toBe(true);
  });

  it("standby the driver started by going online stays theirs when a booking starts — its cancel leaves it", () => {
    const b = at((e) => e.bookRide("rider", { pickup: PICKUP, dropoff: DROPOFF, estKm: 3, estMin: 10, fareIsEstimate: false, scheduledFor: now + 60 * MIN }));
    at((e) => e.claimBooking("d1", b.id));
    at((e) => e.setOnline("d1", true)); // the driver's own standby
    now += 2 * MIN;
    at((e) => e.sweep()); // the phone locked: offline, standby still on
    expect(at((e) => e.myState("d1"))).toMatchObject({ driverOnline: false, standby: true, standbyBooked: false });
    now += 29 * MIN;
    at((e) => e.sweep()); // the booking starts
    expect(at((e) => e.getRide("rider", b.id)).status).toBe("accepted");
    expect(at((e) => e.myState("d1"))).toMatchObject({ standby: true, standbyBooked: false });
    at((e) => e.cancelRide("rider", b.id));
    expect(at((e) => e.myState("d1")).standby).toBe(true);
    pushes = [];
    now += 2 * MIN;
    at((e) => e.sweep());
    request("rider");
    expect(sent()).toContain("request_new>d1"); // still told, as they chose
  });

  it("standby a booked ride switched on says so (standbyBooked)", () => {
    started();
    expect(at((e) => e.myState("d1")).standbyBooked).toBe(true);
  });

  it("Stop notifications: going offline while already offline ends standby", () => {
    started();
    // the booked ride done, the driver's app gone quiet — offline, standby still on
    const ride = at((e) => e.myState("d1")).ride!;
    at((e) => e.advance("d1", ride.id, "arrived"));
    at((e) => e.advance("d1", ride.id, "in_progress"));
    at((e) => e.advance("d1", ride.id, "completed", 3));
    now += 2 * MIN;
    at((e) => e.sweep());
    expect(at((e) => e.myState("d1"))).toMatchObject({ driverOnline: false, standby: true });
    at((e) => e.setOnline("d1", false));
    expect(at((e) => e.myState("d1")).standby).toBe(false);
  });
});
