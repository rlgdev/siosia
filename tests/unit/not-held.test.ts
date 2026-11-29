// Siosia 2.18 part 2 in the engine (siosia-spec-v2.0.md "Amendment 2.18", FR-400–409, V139–V145):
// "it did not take place" (PAY-6, APT-2), a move proposed while it runs lapses at the booked end
// (APT-2), the passenger told when a change cancels their ride (APT-3), lapses and withdrawals told
// and traced (CH-12), Accept by the proposal's id (APT-6), the 30-day and length checks (APT-7,
// APT-8), windows from a move into the past (APT-9), series expiry (APT-10), series rides at the
// date's place / 0 km / heading home (APT-11), rides not booked for want of room (APT-12).
// SQL twins in sql-not-held.test.ts.

import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import { Engine, emptyDb, type DbState, type EngineConfig, type PushEvent } from "../../src/core/engine";
import { ServerError, type AppointmentView, type ChangeInput, type Leg, type Place, type RepeatInput } from "../../src/core/types";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const HOME: Place = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const SCHOOL: Place = { lat: 52.2478135, lng: 20.995617, label: "Krakowskie Przedmieście 26" };
const PARK: Place = { lat: 52.2297, lng: 21.0122, label: "Plac Zamkowy" };
const SERVICES = DEFAULT_SERVICES.map((s) => (s.id === "childcare" ? { ...s, price: { perHour: 40 } } : s));
let CFG: EngineConfig;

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
const pub = (uid: string) => at((e) => e.getProfile(uid))!.publicId!;
function user(uid: string, nick: string, vehicle = false) {
  at((e) => e.join(uid, "pilot", `dev-${uid}`));
  at((e) => e.saveProfile(uid, nick, "en"));
  if (vehicle) at((e) => e.saveVehicle(uid, { make: "Porsche", model: "Taycan", colour: "Zielony", plate: `W ${uid}`, seats: 4 }));
}
function request(startMin: number, o: { duration?: number; place?: Place | null; repeat?: RepeatInput } = {}): AppointmentView {
  return at((e) =>
    e.requestService("client", {
      serviceId: "childcare",
      providerId: pub("siosia"),
      startsAt: now + startMin * MIN,
      durationMin: o.duration ?? 180,
      place: o.place === undefined ? HOME : o.place,
      note: "",
      repeat: o.repeat
    })
  );
}
function planned(startMin: number, o: { duration?: number; place?: Place | null } = {}): AppointmentView {
  const a = request(startMin, o);
  at((e) => e.answerAppointment("siosia", a.id, "accept"));
  return a;
}
const book = (uid: string, pickupMin: number, appointmentId: string, leg: Leg, from: Place = PARK, to: Place = HOME) =>
  at((e) => e.bookRide(uid, { pickup: from, dropoff: to, estKm: 3, estMin: 10, fareIsEstimate: false, scheduledFor: now + pickupMin * MIN, appointmentId, leg }));
const propose = (uid: string, id: string, input: ChangeInput) => at((e) => e.proposeChange(uid, id, input));
const answerC = (uid: string, id: string, d: "accept" | "decline" = "accept", changeId?: string) => at((e) => e.answerChange(uid, id, d, changeId));
const withdraw = (uid: string, id: string) => at((e) => e.withdrawChange(uid, id));
const view = (uid: string, id: string) => at((e) => e.getAppointment(uid, id));
const appt = (id: string) => db.appointments![id];
const ride = (id: string) => db.rides[id];
const sweep = () => at((e) => e.sweep());
const sent = () => pushes.map((p) => `${p.kind}>${p.userId}`);
const NOT_HELD: ChangeInput = { kind: "not_held" };

beforeEach(() => {
  CFG = { ...DEFAULT_CONFIG, services: SERVICES, inviteCode: "PILOT", masters: [] };
  db = emptyDb();
  now = Date.UTC(2026, 9, 20, 10, 0); // Tue 20 Oct 2026, 12:00 in Warsaw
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

describe("it did not take place (FR-400, PAY-6, V139)", () => {
  it("from the start on, the two parties only; the other party asked; accepted it leaves costs, its rides as they are", () => {
    const a = planned(60);
    const back = book("client", 60 + 180 + 10, a.id, "back", HOME, PARK);
    expect(code(() => propose("client", a.id, NOT_HELD))).toBe("illegal_transition"); // not started yet
    now += 90 * MIN; // under way
    // 2.20 (FR-412): a stranger may not; the client's family may (its side) — see change.test.ts
    expect(code(() => propose("driver", a.id, NOT_HELD))).toBe("not_found");
    expect(code(() => propose("client", a.id, { kind: "not_held", note: "x".repeat(201) }))).toBe("bad_input");
    pushes = [];
    const v = propose("client", a.id, { kind: "not_held", note: " she was ill " });
    expect(v.change).toMatchObject({ kind: "not_held", mine: true, price: 0, rides: [], note: "she was ill", startsAt: a.startsAt, durationMin: 180 });
    expect(v.change!.expiresAt).toBe(now + 7 * DAY);
    expect(sent()).toEqual(["appt_change_proposed>siosia"]);
    expect(pushes[0].params).toMatchObject({ change: "not_held", who: "Toria", fromAt: a.startsAt, fromEnd: a.startsAt + 3 * HOUR, text: "she was ill" });
    pushes = [];
    // an app before 2.18 (no id) cannot show "it did not take place": its Accept is refused
    expect(code(() => answerC("siosia", a.id))).toBe("changed");
    expect(appt(a.id).status).toBe("accepted");
    expect(sent()).toEqual([]);
    const ok = answerC("siosia", a.id, "accept", v.change!.id);
    expect(ok).toMatchObject({ status: "not_held", cost: null, change: null });
    expect(appt(a.id).endedAt).toBe(now);
    expect(sent()).toEqual(["appt_change_accepted>client"]);
    expect(pushes[0].params).toMatchObject({ change: "not_held", who: "Siosia" });
    // its rides stay exactly as they are
    expect(ride(back.id).status).toBe("scheduled");
    // History lists it; Planned no longer; the sweep never makes it done
    now += 4 * HOUR;
    sweep();
    expect(appt(a.id).status).toBe("not_held");
    expect(at((e) => e.timeline("client")).some((x) => x.kind === "appointment" && x.appointment.id === a.id)).toBe(true);
    expect(at((e) => e.planned("client")).appointments.map((x) => x.id)).not.toContain(a.id);
    // no cost, no report line, nothing to settle; a rating is no longer possible
    expect(at((e) => e.report("client", null, "me")).spent.servicesTotal).toBe(0);
    expect(at((e) => e.report("client", null, "me")).due).toEqual([]);
    expect(code(() => at((e) => e.rateAppointment("client", a.id, 5, "")))).toBe("illegal_transition");
  });

  it("a done one until 30 days after its end; the lapse never past that; a counter of theirs is declined", () => {
    const a = planned(60);
    now = appt(a.id).startsAt + 3 * HOUR + 29 * DAY;
    sweep();
    expect(appt(a.id).status).toBe("done");
    propose("siosia", a.id, { kind: "move", startsAt: appt(a.id).startsAt - HOUR });
    pushes = [];
    const v = propose("client", a.id, NOT_HELD); // counters Siosia's move
    expect(v.change!.expiresAt).toBe(appt(a.id).startsAt + 3 * HOUR + 30 * DAY);
    expect(sent()).toEqual(["appt_change_declined>siosia", "appt_change_proposed>siosia"]);
    now += DAY + MIN;
    expect(code(() => answerC("siosia", a.id))).toBe("illegal_transition"); // lapsed in the sweep
    expect(code(() => propose("client", a.id, NOT_HELD))).toBe("window_closed");
  });

  it("already settled by a dobry Pancio: what it settled is owed back, its tip with it (2.16 rules)", () => {
    const a = planned(60);
    now = appt(a.id).startsAt + 4 * HOUR;
    sweep();
    at((e) => e.tipAppointment("client", a.id, 10));
    at((e) => e.settleUp("siosia", pub("client")));
    expect(appt(a.id).settledAmount).toBe(130);
    expect(at((e) => e.dueItems("siosia", pub("client")))).toEqual([]);
    const nh = propose("siosia", a.id, NOT_HELD);
    answerC("client", a.id, "accept", nh.change!.id);
    expect(appt(a.id).status).toBe("not_held");
    // Siosia owes the 130 back: as any correction after a dobry Pancio (2.16), the item's due went
    // below 0 — the ledger item, the To settle line both ways, the payment mark
    expect(at((e) => e.dueItems("siosia", pub("client")))).toEqual([
      expect.objectContaining({ kind: "appointment", id: a.id, amount: -130, tip: 0, direction: "in", changed: true })
    ]);
    expect(at((e) => e.report("siosia", null, "me")).due).toEqual([expect.objectContaining({ net: -130 })]);
    expect(at((e) => e.report("client", null, "me")).due).toEqual([expect.objectContaining({ net: 130 })]);
    expect(view("client", a.id).pay).toMatchObject({ due: true });
    // settling that up clears it for good
    at((e) => e.settleUp("client", pub("siosia")));
    expect(appt(a.id).settledAmount).toBe(0);
    expect(at((e) => e.dueItems("siosia", pub("client")))).toEqual([]);
    expect(view("client", a.id).pay).toMatchObject({ due: false });
  });

  it("the conversation's event line names it; its topic reads as called off", () => {
    const a = planned(60);
    now += 2 * HOUR;
    const nh = propose("client", a.id, NOT_HELD);
    answerC("siosia", a.id, "accept", nh.change!.id);
    const conv = at((e) => e.conversation("client", pub("siosia"), {}));
    const topic = conv.topics.find((x) => x.room === `appt:${a.id}`)!;
    expect(topic.status).toBe("cancelled");
    expect(topic.events!.filter((x) => x.kind === "change")).toEqual([
      expect.objectContaining({ by: "me", change: expect.objectContaining({ kind: "not_held", status: "accepted" }) })
    ]);
  });
});

describe("change proposals (FR-401–405)", () => {
  it("APT-2: a move ahead proposed while it runs lapses at the booked end, its proposer told", () => {
    const a = planned(60);
    now += 90 * MIN;
    const v = propose("client", a.id, { kind: "move", startsAt: now + 2 * DAY });
    expect(v.change!.expiresAt).toBe(appt(a.id).startsAt + 3 * HOUR);
    pushes = [];
    now = appt(a.id).startsAt + 3 * HOUR;
    sweep();
    expect(appt(a.id).status).toBe("done");
    expect(Object.values(db.changes!)[0].status).toBe("expired");
    expect(sent()).toContain("appt_change_lapsed>client");
    expect(code(() => answerC("siosia", a.id))).toBe("illegal_transition");
  });

  it("APT-3: a ride the change leaves too little time for is cancelled — its passenger and driver told", () => {
    const a = planned(4 * 60);
    const there = book("siosia", 3 * 60, a.id, "there");
    at((e) => e.claimBooking("driver", there.id));
    propose("client", a.id, { kind: "move", startsAt: now + 60 * MIN });
    pushes = [];
    answerC("siosia", a.id);
    expect(ride(there.id)).toMatchObject({ status: "cancelled", cancelReason: "appointment_changed" });
    expect(sent().sort()).toEqual(["appt_change_accepted>client", "booking_cancelled>driver", "ride_cancelled>siosia"]);
    expect(pushes.find((p) => p.kind === "ride_cancelled")!).toMatchObject({ rideId: there.id, params: { by: "system", reason: "appointment_changed", pickup: PARK.label, driver: "Roman" } });
    // the bell keeps it too
    expect(at((e) => e.notifications("siosia")).items.some((n) => n.kind === "ride_cancelled")).toBe(true);
  });

  it("CH-12: a lapse tells the proposer, a withdrawal the other party; the appointment keeps a one-line trace", () => {
    const a = planned(4 * 60);
    propose("client", a.id, { kind: "move", startsAt: appt(a.id).startsAt + HOUR });
    expect(view("client", a.id).changeTrace).toBeUndefined(); // pending: no trace
    pushes = [];
    withdraw("client", a.id);
    expect(sent()).toEqual(["appt_change_withdrawn>siosia"]);
    expect(view("siosia", a.id).changeTrace).toMatchObject({ kind: "move", status: "withdrawn", by: "client", mine: false, startsAt: appt(a.id).startsAt + HOUR, durationMin: 180, at: now });
    expect(view("client", a.id).changeTrace).toMatchObject({ mine: true });
    expect(view("mum", a.id).changeTrace).toBeDefined(); // 2.20: the family sees its side's trace too
    propose("siosia", a.id, { kind: "move", durationMin: 240 });
    pushes = [];
    now = Object.values(db.changes!).find((c) => c.status === "proposed")!.expiresAt;
    sweep();
    expect(sent().filter((x) => x.startsWith("appt_change"))).toEqual(["appt_change_lapsed>siosia"]);
    expect(pushes.find((p) => p.kind === "appt_change_lapsed")!.params).toMatchObject({ who: "Siosia", change: "move", end: appt(a.id).startsAt + 4 * HOUR });
    expect(view("client", a.id).changeTrace).toMatchObject({ status: "expired", by: "provider", mine: false, durationMin: 240 });
    // a cancelled appointment: no trace (its cancel says it all), and no lapse news for its change
    const b = planned(6 * 60);
    propose("client", b.id, { kind: "move", startsAt: appt(b.id).startsAt + HOUR });
    pushes = [];
    at((e) => e.cancelAppointment("siosia", b.id, null, "one"));
    expect(sent().filter((s) => s.startsWith("appt_change"))).toEqual([]);
    expect(view("client", b.id).changeTrace).toBeUndefined();
  });

  it("APT-6: Accept and Decline by the proposal on screen — another one pending now is changed", () => {
    const a = planned(4 * 60);
    propose("client", a.id, { kind: "move", startsAt: appt(a.id).startsAt + HOUR });
    const first = view("siosia", a.id).change!.id;
    withdraw("client", a.id);
    propose("client", a.id, { kind: "move", startsAt: appt(a.id).startsAt + 2 * HOUR });
    expect(code(() => answerC("siosia", a.id, "accept", first))).toBe("changed");
    expect(code(() => answerC("siosia", a.id, "decline", first))).toBe("changed");
    const second = view("siosia", a.id).change!.id;
    expect(answerC("siosia", a.id, "accept", second).startsAt).toBe(a.startsAt + 2 * HOUR);
    // without an id (an app before 2.18): the pending one, as before
    propose("client", a.id, { kind: "move", startsAt: appt(a.id).startsAt - HOUR });
    expect(answerC("siosia", a.id).startsAt).toBe(a.startsAt + HOUR);
    // …but never "it did not take place", which that app cannot show; its Decline still works
    now = appt(a.id).startsAt + 30 * MIN;
    propose("client", a.id, NOT_HELD);
    expect(code(() => answerC("siosia", a.id))).toBe("changed");
    expect(code(() => answerC("siosia", a.id, "decline"))).toBe("ok");
    expect(appt(a.id).status).toBe("accepted");
  });

  it("APT-7: a start left as it is skips the 30-day horizon; APT-8: the current length is always allowed", () => {
    const a = planned(4 * 60);
    appt(a.id).startsAt = now + 42 * DAY; // a series date 6 weeks out
    expect(code(() => propose("client", a.id, { kind: "move", place: SCHOOL }))).toBe("ok");
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: appt(a.id).startsAt + HOUR }))).toBe("bad_time");
    const b = planned(6 * 60);
    appt(b.id).durationMin = 195; // after a live +15 min change (off the 30-minute step)
    expect(code(() => propose("client", b.id, { kind: "move", startsAt: appt(b.id).startsAt + HOUR }))).toBe("ok");
    expect(code(() => propose("client", b.id, { kind: "move", durationMin: 225 }))).toBe("bad_duration");
  });
});

describe("windows, series and their rides (FR-406–409)", () => {
  it("APT-9: moved into the past, its rating, kid rating, length and chat count 24 h from the move", () => {
    const a = planned(60);
    now = appt(a.id).startsAt + 3 * HOUR + 2 * DAY; // done two days ago
    sweep();
    propose("client", a.id, { kind: "move", startsAt: appt(a.id).startsAt - DAY });
    now += HOUR;
    answerC("siosia", a.id);
    expect(appt(a.id).recordedAt).toBe(now);
    expect(view("client", a.id).recordedAt).toBe(now);
    expect(code(() => at((e) => e.setActualTime("siosia", a.id, 210)))).toBe("ok");
    expect(code(() => propose("client", a.id, { kind: "length", minutes: 240 }))).toBe("ok");
    expect(code(() => at((e) => e.sendMessage("client", `appt:${a.id}`, "thanks")))).toBe("ok");
    now += 23 * HOUR;
    expect(code(() => at((e) => e.rateAppointment("client", a.id, 5, "")))).toBe("ok");
    now += 2 * HOUR;
    expect(code(() => at((e) => e.rateAppointment("siosia", a.id, 5, "")))).toBe("window_closed");
    expect(code(() => at((e) => e.setActualTime("siosia", a.id, 180)))).toBe("window_closed");
  });

  it("APT-10: a series whose first date was withdrawn expires at the earliest date still requested", () => {
    const s = request(2 * 60, { repeat: { every: 1, count: 3 } });
    at((e) => e.cancelAppointment("client", s.id, null, "one"));
    now = s.startsAt + MIN;
    sweep();
    expect(db.series![s.series!.id].status).toBe("requested");
    const second = Object.values(db.appointments!).find((x) => x.seriesId === s.series!.id && x.seq === 2)!;
    expect(second.status).toBe("requested");
    pushes = [];
    now = second.startsAt;
    sweep();
    expect(db.series![s.series!.id].status).toBe("expired");
    expect(second.status).toBe("expired");
    expect(sent()).toEqual(["appt_expired>client"]);
  });

  it("APT-11: a moved series date's ride goes to its own place; a place change leaving 0 km cancels the ride; heading home ends with a move", () => {
    const s = request(20 * 24 * 60, { duration: 120, repeat: { every: 1, count: 3 } });
    at((e) => e.answerAppointment("siosia", s.id, "accept"));
    const dates = Object.values(db.appointments!).filter((x) => x.seriesId === s.series!.id).sort((x, y) => x.seq! - y.seq!);
    // the third date (day 34) is beyond the booking horizon: its place moves before its ride is booked
    propose("client", dates[2].id, { kind: "move", place: SCHOOL });
    answerC("siosia", dates[2].id);
    at((e) => e.setRideTemplate("client", s.series!.id, { leg: "there", pickup: PARK, dropoff: HOME, offsetMin: -30, estKm: 3, estMin: 10, fareIsEstimate: false }));
    expect(Object.values(db.rides).map((r) => r.appointmentId).sort()).toEqual([dates[0].id, dates[1].id].sort());
    now += 7 * DAY;
    db.series![s.series!.id].templatesAt = now - 2 * DAY;
    sweep();
    const third = Object.values(db.rides).find((r) => r.appointmentId === dates[2].id)!;
    expect(third.dropoff).toEqual(SCHOOL);
    expect(third.pickup).toEqual(PARK);
    expect(third.fareIsEstimate).toBe(true);
    // 0 km: the appointment moves to where its ride there starts
    const a = planned(4 * 60);
    const there = book("client", 3 * 60, a.id, "there", PARK, HOME);
    propose("siosia", a.id, { kind: "move", place: PARK });
    expect(view("client", a.id).change!.rides).toEqual([expect.objectContaining({ leg: "there", effect: "cancel", zero: true, to: null })]);
    pushes = [];
    answerC("client", a.id);
    expect(ride(there.id)).toMatchObject({ status: "cancelled", cancelReason: "appointment_changed" });
    expect(pushes.find((p) => p.kind === "ride_cancelled")).toMatchObject({ userId: "client", params: { reason: "same_place" } });
    // heading home does not survive a move
    const b = planned(60);
    now = appt(b.id).startsAt + HOUR;
    at((e) => e.comingHome("client", b.id, 20));
    expect(view("siosia", b.id).coming).not.toBeNull();
    propose("client", b.id, { kind: "move", place: SCHOOL });
    answerC("siosia", b.id);
    expect(view("siosia", b.id).coming).toBeNull();
  });

  it("APT-12: a series ride not booked for want of room — its passenger sees it and hears it once", () => {
    CFG = { ...CFG, booking: { ...CFG.booking, maxOpen: 1 } };
    const own = planned(10 * 60);
    const mine = book("client", 9 * 60, own.id, "there");
    const s = request(2 * 24 * 60, { duration: 120, repeat: { every: 1, count: 2 } });
    at((e) => e.answerAppointment("siosia", s.id, "accept"));
    pushes = [];
    at((e) => e.setRideTemplate("client", s.series!.id, { leg: "there", pickup: PARK, dropoff: HOME, offsetMin: -30, estKm: 3, estMin: 10, fareIsEstimate: false }));
    const first = Object.values(db.appointments!).find((x) => x.seriesId === s.series!.id && x.seq === 1)!;
    expect(Object.values(db.rides).filter((r) => r.appointmentId === first.id)).toEqual([]);
    expect(view("client", first.id).ridesSkipped).toEqual(["there"]);
    expect(view("siosia", first.id).ridesSkipped).toBeUndefined(); // not their ride
    expect(sent().filter((x) => x.startsWith("appt_ride_skipped"))).toEqual(["appt_ride_skipped>client", "appt_ride_skipped>client"]);
    expect(pushes.find((p) => p.kind === "appt_ride_skipped")!.params).toMatchObject({ leg: "there", count: 1 });
    // the next daily run: told no second time; with room again it is booked and the line goes
    pushes = [];
    db.series![s.series!.id].templatesAt = now - 2 * DAY;
    sweep();
    expect(sent()).toEqual([]);
    at((e) => e.cancelRide("client", mine.id));
    db.series![s.series!.id].templatesAt = now - 2 * DAY;
    sweep();
    expect(Object.values(db.rides).filter((r) => r.appointmentId === first.id && r.status === "scheduled").length).toBe(1);
    expect(view("client", first.id).ridesSkipped).toBeUndefined();
  });
});
