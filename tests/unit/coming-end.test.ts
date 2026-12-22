// Siosia 2.24 (FR-418, V155): "I'm heading home" ends a running childcare appointment where the client
// will be — within the booked time — and the ride home booked with it follows 10 minutes after. No
// approval, both sides told. Same cases as sql-coming-end.test.ts (V19).

import { beforeEach, describe, expect, it } from "vitest";
import { comingEndLength, isChildcare } from "../../src/core/comingEnd";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import { Engine, emptyDb, type DbState, type EngineConfig, type PushEvent } from "../../src/core/engine";
import type { AppointmentView, ChangeInput, Leg, Place } from "../../src/core/types";

const MIN = 60_000;
/** 20 Oct 2026, Warsaw is UTC+2: 19:00 UTC = 21:00 there. */
const utc = (h: number, m: number, s = 0) => Date.UTC(2026, 9, 20, h, m, s);
const HOME: Place = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const PARK: Place = { lat: 52.2297, lng: 21.0122, label: "Plac Zamkowy" };
const SERVICES = DEFAULT_SERVICES.map((s) => (s.id === "childcare" ? { ...s, price: { perHour: 40 } } : s));
const CFG: EngineConfig = { ...DEFAULT_CONFIG, services: SERVICES, inviteCode: "PILOT", masters: [] };

let db: DbState;
let now: number;
let pushes: PushEvent[];
const at = <T>(fn: (e: Engine) => T): T => {
  const e = new Engine(db, CFG, now);
  const out = fn(e);
  pushes.push(...e.effects.push);
  return out;
};
const pub = (uid: string) => at((e) => e.getProfile(uid))!.publicId!;
function user(uid: string, nick: string, vehicle = false) {
  at((e) => e.join(uid, "pilot", `dev-${uid}`));
  at((e) => e.saveProfile(uid, nick, "en"));
  if (vehicle) at((e) => e.saveVehicle(uid, { make: "Porsche", model: "Taycan", colour: "Zielony", plate: `W ${uid}`, seats: 4 }));
}

/** An accepted appointment 14:00–19:00 UTC (provider Siosia), asked for at 10:00. */
function planned(o: { service?: string; duration?: number; start?: number } = {}): AppointmentView {
  const a = at((e) =>
    e.requestService("client", { serviceId: o.service ?? "childcare", providerId: pub("siosia"), startsAt: o.start ?? utc(14, 0), durationMin: o.duration ?? 300, place: HOME, note: "" })
  );
  at((e) => e.answerAppointment("siosia", a.id, "accept"));
  return a;
}
const book = (appointmentId: string, pickup: number, leg: Leg = "back", uid = "client") =>
  at((e) => e.bookRide(uid, { pickup: PARK, dropoff: HOME, estKm: 5, estMin: 15, fareIsEstimate: false, scheduledFor: pickup, appointmentId, leg }));
const coming = (uid: string, id: string, min: number) => at((e) => e.comingHome(uid, id, min));
const appt = (id: string) => db.appointments![id];
const rideOf = (id: string) => Object.values(db.rides).find((r) => r.appointmentId === id)!;
const view = (uid: string, id: string) => at((e) => e.getAppointment(uid, id));
const propose = (uid: string, id: string, input: ChangeInput) => at((e) => e.proposeChange(uid, id, input));
const told = () => pushes.filter((p) => p.kind === "client_coming").map((p) => `${p.userId}:${p.params.role ?? "-"}`).sort();

beforeEach(() => {
  db = emptyDb();
  now = utc(10, 0);
  pushes = [];
  user("client", "Toria");
  user("siosia", "Siosia");
  user("driver", "Roman", true);
  user("mum", "Mama");
  at((e) => e.setOffers("siosia", ["learning", "childcare"]));
  at((e) => e.inviteToFamily("client", pub("mum")));
  at((e) => e.answerInvite("mum", e.family("mum").incoming[0].id, "join"));
  pushes = [];
});

describe("the rule (V155)", () => {
  const a = { startsAt: utc(14, 0), durationMin: 300 };
  it("ETA down to the minute, up to the next 5-minute mark; within 15 minutes and the booked length", () => {
    expect(comingEndLength(a, utc(17, 40), 20)).toBe(240);
    expect(comingEndLength(a, utc(17, 40, 30), 20)).toBe(240); // 20:00, not 20:05
    expect(comingEndLength(a, utc(17, 41), 20)).toBe(245);
    expect(comingEndLength(a, utc(17, 40), 0)).toBe(225); // later than now
    expect(comingEndLength(a, utc(14, 1), 0)).toBe(15);
    expect(comingEndLength(a, utc(18, 50), 60)).toBe(300);
    expect(comingEndLength({ ...a, durationMin: 240, bookedMin: 300 }, utc(17, 40), 45)).toBe(265);
  });
  it("only while it runs", () => {
    expect(comingEndLength(a, utc(13, 59), 20)).toBeNull();
    expect(comingEndLength(a, utc(19, 0), 20)).toBeNull();
    expect([isChildcare("childcare"), isChildcare("yolo_halloween", "childcare"), isChildcare("learning", undefined)]).toEqual([true, true, false]);
  });
});

describe("heading home ends the childcare (FR-418)", () => {
  it("the owner's case: booked till 21:00, at 19:40 twenty minutes — ends 20:00, ride 20:10, price follows, both told", () => {
    const a = planned();
    book(a.id, utc(19, 10));
    now = utc(17, 40, 30);
    pushes = [];
    const v = coming("client", a.id, 20);
    expect(v).toMatchObject({ durationMin: 240, endsAt: utc(18, 0), bookedMin: 300, price: 160 });
    expect(rideOf(a.id)).toMatchObject({ status: "scheduled", scheduledFor: utc(18, 10), dispatchStartedAt: utc(18, 10) });
    expect(view("siosia", a.id)).toMatchObject({ endsAt: utc(18, 0), bookedMin: 300 });
    expect(told()).toEqual(["client:client", "siosia:provider"]);
    for (const p of pushes.filter((x) => x.kind === "client_coming"))
      expect(p.params).toMatchObject({ ended: true, minutes: 20, etaAt: utc(18, 0, 30), client: "Toria", end: utc(18, 0), time: utc(18, 10) });
  });

  it("the carer's ride home booked by the client's side (FR-414) moves too", () => {
    const a = planned();
    now = utc(17, 0);
    at((e) => e.bookRideFor("mum", { appointmentId: a.id, leg: "back", pickup: HOME, dropoff: PARK, estKm: 5, estMin: 15, fareIsEstimate: false, scheduledFor: utc(19, 10) }));
    now = utc(17, 40);
    coming("client", a.id, 20);
    expect(rideOf(a.id)).toMatchObject({ riderId: "siosia", scheduledFor: utc(18, 10) });
  });

  it("a ride landing inside the 30-minute booking lead is moved, never cancelled", () => {
    const a = planned();
    book(a.id, utc(19, 10));
    now = utc(17, 40);
    coming("client", a.id, 10);
    expect(appt(a.id).durationMin).toBe(230);
    expect(rideOf(a.id)).toMatchObject({ status: "scheduled", scheduledFor: utc(18, 0) });
  });

  it("a ride already dispatched stays as booked; no ride time in the words", () => {
    const a = planned();
    book(a.id, utc(19, 10));
    rideOf(a.id).status = "requested";
    now = utc(17, 40);
    pushes = [];
    coming("client", a.id, 20);
    expect(appt(a.id).durationMin).toBe(240);
    expect(rideOf(a.id)).toMatchObject({ status: "requested", scheduledFor: utc(19, 10) });
    expect(pushes.find((p) => p.kind === "client_coming")!.params).not.toHaveProperty("time");
  });

  it("the driver who took the ride home is told it moved", () => {
    const a = planned();
    book(a.id, utc(19, 10));
    at((e) => e.claimBooking("driver", rideOf(a.id).id));
    now = utc(17, 40);
    pushes = [];
    coming("client", a.id, 20);
    const moved = pushes.filter((p) => p.kind === "booking_moved");
    expect(moved.map((p) => p.userId)).toEqual(["driver"]);
    expect(moved[0].params).toMatchObject({ fromAt: utc(19, 10), dropped: false });
    expect(rideOf(a.id).driverId).toBe("driver");
  });

  it("an ETA after the booked end changes nothing: the notice only, as before", () => {
    const a = planned();
    book(a.id, utc(19, 10));
    now = utc(18, 40);
    pushes = [];
    const v = coming("client", a.id, 30);
    expect(v).toMatchObject({ durationMin: 300, bookedMin: null, price: 200 });
    expect(rideOf(a.id).scheduledFor).toBe(utc(19, 10));
    expect(told()).toEqual(["siosia:-"]);
    expect(pushes[0].params).not.toHaveProperty("ended");
  });

  it("a later ETA moves the end back, up to the booked end; a repeat that changes it rings within the minute", () => {
    const a = planned();
    book(a.id, utc(19, 10));
    now = utc(17, 40);
    coming("client", a.id, 20);
    pushes = [];
    now += 10_000;
    coming("client", a.id, 46);
    expect(appt(a.id)).toMatchObject({ durationMin: 270, bookedMin: 300, price: 180 });
    expect(rideOf(a.id).scheduledFor).toBe(utc(18, 40));
    expect(told()).toEqual(["client:client", "siosia:provider"]);
    now += 10_000;
    coming("client", a.id, 600);
    expect(appt(a.id)).toMatchObject({ durationMin: 300, bookedMin: null, price: 200 });
    expect(rideOf(a.id).scheduledFor).toBe(utc(19, 10));
    // unchanged now: within the minute, silent
    pushes = [];
    now += 10_000;
    coming("client", a.id, 600);
    expect(told()).toEqual([]);
  });

  it("an unchanged end leaves a ride booked since where it is", () => {
    const a = planned();
    now = utc(17, 40);
    coming("client", a.id, 20);
    book(a.id, utc(18, 45));
    now += MIN * 2;
    coming("client", a.id, 18);
    expect(rideOf(a.id).scheduledFor).toBe(utc(18, 45));
  });

  it("the provider busy meanwhile: the shorter end stays", () => {
    const a = planned();
    now = utc(17, 40);
    coming("client", a.id, 20);
    const b = at((e) => e.requestService("mum", { serviceId: "childcare", providerId: pub("siosia"), startsAt: utc(18, 30), durationMin: 60, place: HOME, note: "" }));
    at((e) => e.answerAppointment("siosia", b.id, "accept"));
    now += 2 * MIN;
    pushes = [];
    coming("client", a.id, 60);
    expect(appt(a.id)).toMatchObject({ durationMin: 240, bookedMin: 300 });
    expect(told()).toEqual(["siosia:-"]);
  });

  it("before the start, once done, and for a lesson: the notice only", () => {
    const a = planned();
    now = utc(13, 45);
    coming("client", a.id, 20);
    expect(appt(a.id).durationMin).toBe(300);
    now = utc(19, 30);
    coming("client", a.id, 20);
    expect(appt(a.id)).toMatchObject({ status: "done", durationMin: 300 });
    now = utc(10, 0);
    const l = planned({ service: "learning", start: utc(21, 0), duration: 60 });
    now = utc(21, 10);
    pushes = [];
    coming("client", l.id, 5);
    expect(appt(l.id)).toMatchObject({ durationMin: 60 });
    expect(told()).toEqual(["siosia:-"]);
  });

  it("a YOLO event ends the same way", () => {
    const a = planned({ service: "yolo_halloween" });
    now = utc(17, 40);
    coming("client", a.id, 20);
    expect(appt(a.id).durationMin).toBe(240);
  });

  it("a family member heading home: provider, client and sender told once each", () => {
    const a = planned();
    now = utc(17, 40);
    pushes = [];
    coming("mum", a.id, 20);
    expect(told()).toEqual(["client:client", "mum:client", "siosia:provider"]);
    expect(pushes[0].params.client).toBe("Mama");
  });

  it("a pending proposal is settled: the sender's side replaced silently, the other side declined and told", () => {
    const a = planned();
    now = utc(17, 0);
    propose("mum", a.id, { kind: "length", minutes: 240 });
    now = utc(17, 40);
    pushes = [];
    coming("client", a.id, 20);
    expect(Object.values(db.changes!).map((c) => c.status)).toEqual(["replaced"]);
    expect(pushes.filter((p) => p.kind === "appt_change_declined")).toEqual([]);
    propose("siosia", a.id, { kind: "length", minutes: 270 });
    now += 2 * MIN;
    pushes = [];
    coming("client", a.id, 30);
    expect(Object.values(db.changes!).map((c) => c.status)).toEqual(["replaced", "declined"]);
    expect(pushes.filter((p) => p.kind === "appt_change_declined").map((p) => p.userId)).toEqual(["siosia"]);
  });

  it("an accepted change makes its length the booked one", () => {
    const a = planned();
    now = utc(17, 40);
    coming("client", a.id, 20);
    propose("siosia", a.id, { kind: "length", minutes: 255 });
    at((e) => e.answerChange("client", a.id, "accept"));
    expect(appt(a.id)).toMatchObject({ durationMin: 255, bookedMin: null });
  });

  it("0 minutes: ends at the next mark", () => {
    const a = planned();
    now = utc(17, 40);
    coming("client", a.id, 0);
    expect(appt(a.id).durationMin).toBe(225);
  });
});
