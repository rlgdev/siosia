// Siosia 2.14 change proposals in the engine (FR-334â€“340, V90â€“V94): who may propose, the move and
// length windows, no_change, counter-proposals and replacing, withdraw and lapse, the checks again at
// acceptance (overlap; 2.14.2: a ride under way stays as booked, never ride_started), reminders, price and cost, rides following (shift, clamp,
// too soon, pickups and fares, the place followed), drivers kept or dropped, the view per role,
// toAnswer, series dates moved and gaps at the rule's slot, cancel / delete / merge.

import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import { computeFare } from "../../src/core/fare";
import { haversineKm } from "../../src/core/geo";
import { addWeeksWallClock } from "../../src/core/time";
import { Engine, emptyDb, type DbState, type EngineConfig, type PushEvent } from "../../src/core/engine";
import { ServerError, type AppointmentView, type ChangeInput, type Leg, type Place, type RepeatInput } from "../../src/core/types";

const MIN = 60_000;
const HOUR = 60 * MIN;
const HOME: Place = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const SCHOOL: Place = { lat: 52.2478135, lng: 20.995617, label: "Krakowskie PrzedmieĹ›cie 26" };
const PARK: Place = { lat: 52.2297, lng: 21.0122, label: "Plac Zamkowy" };
/** About 100 m from HOME (a ride there "at the place"). */
const NEAR_HOME: Place = { lat: 52.2328843, lng: 21.0066459, label: "Plac Defilad 3" };
/** About 1 km from HOME (does not follow). */
const AWAY: Place = { lat: 52.2409843, lng: 21.0066459, label: "Plac Zamkowy 4" };
const KRAKOW: Place = { lat: 50.0614, lng: 19.9366, label: "Rynek GĹ‚Ăłwny" };
// Childcare at 40 an hour (a catalog rate), learning at a fixed 100.
const SERVICES = DEFAULT_SERVICES.map((s) =>
  s.id === "childcare" ? { ...s, price: { perHour: 40 } } : s.id === "learning" ? { ...s, price: { fixed: 100 } } : s
);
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

function request(uid: string, startMin: number, o: { service?: string; duration?: number; place?: Place | null; repeat?: RepeatInput } = {}): AppointmentView {
  return at((e) =>
    e.requestService(uid, {
      serviceId: o.service ?? "childcare",
      providerId: pub("siosia"),
      startsAt: now + startMin * MIN,
      durationMin: o.duration ?? 180,
      place: o.place === undefined ? HOME : o.place,
      note: "",
      repeat: o.repeat
    })
  );
}
/** An accepted childcare (provider Siosia) starting in `startMin` minutes. */
function planned(startMin: number, o: { service?: string; duration?: number; place?: Place | null } = {}): AppointmentView {
  const a = request("client", startMin, o);
  at((e) => e.answerAppointment("siosia", a.id, "accept"));
  return a;
}
const book = (uid: string, pickupMin: number, appointmentId: string, leg: Leg, from: Place = PARK, to: Place = HOME) =>
  at((e) => e.bookRide(uid, { pickup: from, dropoff: to, estKm: 20, estMin: 30, fareIsEstimate: false, scheduledFor: now + pickupMin * MIN, appointmentId, leg }));
const propose = (uid: string, id: string, input: ChangeInput) => at((e) => e.proposeChange(uid, id, input));
const answerC = (uid: string, id: string, d: "accept" | "decline" = "accept") => at((e) => e.answerChange(uid, id, d));
const withdraw = (uid: string, id: string) => at((e) => e.withdrawChange(uid, id));
const view = (uid: string, id: string) => at((e) => e.getAppointment(uid, id));
const appt = (id: string) => db.appointments![id];
const ride = (id: string) => db.rides[id];
const kinds = () => pushes.map((p) => p.kind);
const pushesOf = (kind: string) => pushes.filter((p) => p.kind === kind);
const changes = () => Object.values(db.changes ?? {});
const moveBy = (id: string, min: number, extra: Partial<ChangeInput> = {}): ChangeInput => ({ kind: "move", startsAt: appt(id).startsAt + min * MIN, ...extra });

beforeEach(() => {
  db = emptyDb();
  now = Date.UTC(2026, 9, 20, 10, 0); // Tue 20 Oct 2026, 12:00 in Warsaw
  pushes = [];
  user("client", "Toria");
  user("siosia", "Siosia");
  user("driver", "Roman", true);
  user("driver2", "Karol", true);
  user("other", "Ewa");
  user("mum", "Mama");
  at((e) => e.setOffers("siosia", ["learning", "childcare"]));
  at((e) => e.inviteToFamily("client", pub("mum")));
  at((e) => e.answerInvite("mum", e.family("mum").incoming[0].id, "join"));
  pushes = [];
});

describe("who may propose, and the view per role (FR-334, V90, V93)", () => {
  it("the two sides only (2.20: a party's family too); drivers and strangers get not_found and see no change", () => {
    const a = planned(4 * 60);
    for (const u of ["other", "driver"]) expect(code(() => propose(u, a.id, moveBy(a.id, 60)))).toBe("not_found");
    expect(code(() => propose("client", "nope", moveBy(a.id, 60)))).toBe("not_found");
    propose("client", a.id, moveBy(a.id, 60, { note: "  later please  " }));
    const mine = view("client", a.id).change!;
    expect(mine).toMatchObject({ kind: "move", by: "client", mine: true, startsAt: appt(a.id).startsAt + HOUR, durationMin: 180, note: "later please", minutes: null });
    expect(mine.proposer).toBeUndefined();
    expect(view("siosia", a.id).change).toMatchObject({ by: "client", mine: false, proposer: "Toria" });
    // 2.20 (FR-412): the client's family sees it as their side's â€” it is not theirs to answer
    expect(view("mum", a.id).role).toBe("family");
    expect(view("mum", a.id).change).toMatchObject({ by: "client", mine: true, proposer: "Toria" });
    expect(code(() => answerC("mum", a.id))).toBe("not_found");
  });

  // 2.20 (FR-412, V148): home early â€” someone in the client's family shortens the live appointment
  // with the provider's yes; the provider's family answers for the provider's side too.
  it("the family acts for its side: propose, the other side answers, the own side withdraws; toAnswer follows", () => {
    user("nanaKin", "Ania");
    at((e) => e.inviteToFamily("siosia", pub("nanaKin")));
    at((e) => e.answerInvite("nanaKin", e.family("nanaKin").incoming[0].id, "join"));
    const a = planned(60, { duration: 240 });
    now += 2 * HOUR; // under way since an hour, 4 h booked
    pushes = [];
    propose("mum", a.id, { kind: "length", minutes: 90, note: "home early" });
    expect(pushesOf("appt_change_proposed")).toHaveLength(1);
    expect(pushesOf("appt_change_proposed")[0]).toMatchObject({ userId: "siosia", params: { who: "Mama", minutes: 90, text: "home early" } });
    expect(view("mum", a.id).change).toMatchObject({ kind: "length", by: "client", mine: true });
    expect(view("mum", a.id).change!.proposer).toBeUndefined();
    expect(view("client", a.id).change).toMatchObject({ by: "client", mine: true, proposer: "Mama" });
    expect(view("siosia", a.id).change).toMatchObject({ by: "client", mine: false, proposer: "Mama" });
    expect(view("nanaKin", a.id).change).toMatchObject({ by: "client", mine: false });
    // the client's side never answers it; the provider's side does
    expect(code(() => answerC("client", a.id))).toBe("not_found");
    expect(at((e) => e.myState("siosia")).toAnswer).toBe(1);
    expect(at((e) => e.myState("nanaKin")).toAnswer).toBe(1);
    expect(at((e) => e.myState("client")).toAnswer).toBe(0);
    expect(at((e) => e.myState("mum")).toAnswer).toBe(0);
    // a new one from the client replaces Mama's (same side), nobody hears a decline
    pushes = [];
    propose("client", a.id, { kind: "length", minutes: 120 });
    expect(changes().filter((c) => c.status === "replaced")).toHaveLength(1);
    expect(pushesOf("appt_change_declined")).toHaveLength(0);
    // Mama withdraws it for her side (the provider hears)
    pushes = [];
    withdraw("mum", a.id);
    expect(pushesOf("appt_change_withdrawn")[0]).toMatchObject({ userId: "siosia", params: { who: "Mama" } });
    // Mama again; the provider's family accepts it: the appointment is 90 min now
    propose("mum", a.id, { kind: "length", minutes: 90 });
    expect(code(() => withdraw("siosia", a.id))).toBe("not_found");
    pushes = [];
    answerC("nanaKin", a.id);
    expect(appt(a.id).durationMin).toBe(90);
    expect(pushesOf("appt_change_accepted")[0]).toMatchObject({ userId: "mum", params: { who: "Ania" } });
    // and the other way: the provider proposes, the client's family answers
    propose("siosia", a.id, { kind: "length", minutes: 105 });
    expect(view("mum", a.id).change).toMatchObject({ by: "provider", mine: false });
    expect(at((e) => e.myState("mum")).toAnswer).toBe(1);
    expect(code(() => answerC("nanaKin", a.id))).toBe("not_found");
    answerC("mum", a.id, "decline");
    expect(appt(a.id).durationMin).toBe(90);
  });

  // 2.21 (FR-414, V150): home early — the client's family books the provider's ride home
  it("the client's side books the provider's ride home: her ride, she hears who; nobody else may", () => {
    const a = planned(60, { duration: 240 });
    now += 2 * HOUR; // under way
    const input = { pickup: HOME, dropoff: PARK, estKm: 5, estMin: 12, fareIsEstimate: true, scheduledFor: now + 40 * MIN, appointmentId: a.id, leg: "back" as const };
    for (const u of ["siosia", "other", "driver"]) expect(code(() => at((e) => e.bookRideFor(u, input))), u).toBe("not_found");
    pushes = [];
    const v = at((e) => e.bookRideFor("mum", input));
    const r = Object.values(db.rides).find((x) => x.appointmentId === a.id)!;
    expect(r).toMatchObject({ riderId: "siosia", bookedBy: "mum", leg: "back", status: "scheduled", scheduledFor: now + 40 * MIN });
    expect(v.rides).toEqual([expect.objectContaining({ passenger: "provider", leg: "back", mine: false, bookedBy: "Mama", bookedByMe: true })]);
    expect(pushesOf("appt_ride_added")).toEqual([expect.objectContaining({ userId: "siosia", params: expect.objectContaining({ who: "Mama", leg: "back" }) })]);
    expect(view("siosia", a.id).rides[0]).toMatchObject({ mine: true, bookedBy: "Mama", bookedByMe: false, dropoff: expect.objectContaining({ label: PARK.label }) });
    // her ride: one back ride at most; she may cancel it
    expect(code(() => at((e) => e.bookRideFor("client", input)))).toBe("ride_exists");
    expect(code(() => at((e) => e.cancelRide("siosia", r.id)))).toBe("ok");
    // too soon, or before the start, as her own booking
    expect(code(() => at((e) => e.bookRideFor("client", { ...input, scheduledFor: now + 5 * MIN })))).toBe("bad_time");
  });

  // Review of 2.20: Planned lists a done one with a pending change for the family too; the trace is per side;
  // someone in both families acts for neither.
  it("the family: a done one under To answer, the trace of its side's proposal, both families → neither", () => {
    const a = planned(60, { duration: 180 });
    now += 60 * MIN + 3 * HOUR + MIN; // done
    at((e) => e.sweep());
    propose("siosia", a.id, { kind: "length", minutes: 120 });
    expect(at((e) => e.planned("mum")).appointments.map((x) => x.id)).toContain(a.id);
    answerC("mum", a.id, "decline");
    now += MIN;
    propose("mum", a.id, { kind: "length", minutes: 150 });
    now += MIN;
    withdraw("mum", a.id);
    expect(view("mum", a.id).changeTrace).toMatchObject({ status: "withdrawn", by: "client", mine: true });
    expect(view("client", a.id).changeTrace).toMatchObject({ by: "client", mine: true });
    expect(view("siosia", a.id).changeTrace).toMatchObject({ by: "client", mine: false });
    expect(view("mum", a.id).family!.both).toBeUndefined();
    // Siosia joins the family too: Mama is now in both parties' families
    at((e) => e.inviteToFamily("client", pub("siosia")));
    at((e) => e.answerInvite("siosia", e.family("siosia").incoming[0].id, "join"));
    expect(view("mum", a.id).family).toMatchObject({ both: true });
    expect(code(() => propose("mum", a.id, { kind: "length", minutes: 150 }))).toBe("not_found");
  });

  it("the other party hears once, with the old and the new range (FR-338)", () => {
    const a = planned(4 * 60);
    const old = appt(a.id).startsAt;
    pushes = [];
    propose("client", a.id, moveBy(a.id, 60, { note: "dentist" }));
    expect(kinds()).toEqual(["appt_change_proposed"]);
    expect(pushes[0].userId).toBe("siosia");
    expect(pushes[0].appointmentId).toBe(a.id);
    expect(pushes[0].params).toMatchObject({ at: old + HOUR, end: old + 4 * HOUR, fromAt: old, fromEnd: old + 3 * HOUR, change: "move", who: "Toria", text: "dentist", place: HOME.label });
    expect(pushes[0].params.fromPlace).toBeUndefined();
    pushes = [];
    propose("client", a.id, { kind: "move", place: SCHOOL });
    expect(pushes[0].params).toMatchObject({ at: old, place: SCHOOL.label, fromPlace: HOME.label });
    expect(pushes[0].params.text).toBeUndefined();
  });
});

describe("move: window and checks (FR-334)", () => {
  it("only an accepted (or done) appointment; since 2.14.1 also after its start (FR-342)", () => {
    const r = request("client", 4 * 60);
    expect(code(() => propose("client", r.id, moveBy(r.id, 60)))).toBe("illegal_transition");
    const a = planned(2 * 60);
    now += 2 * HOUR + MIN;
    expect(code(() => propose("client", a.id, moveBy(a.id, 60)))).toBe("ok");
  });

  it("start, length, place and note follow the request rules; nothing different is no_change", () => {
    const a = planned(4 * 60);
    const start = appt(a.id).startsAt;
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now + 20 * MIN }))).toBe("bad_time");
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now + 31 * 86_400_000 }))).toBe("bad_time");
    expect(code(() => propose("client", a.id, { kind: "move", durationMin: 45 }))).toBe("bad_duration");
    expect(code(() => propose("client", a.id, { kind: "move", durationMin: 200 }))).toBe("bad_duration");
    expect(code(() => propose("client", a.id, { kind: "move", durationMin: 180.5 }))).toBe("bad_duration");
    expect(code(() => propose("client", a.id, { kind: "move", place: null }))).toBe("bad_input");
    expect(code(() => propose("client", a.id, { kind: "move", place: { ...SCHOOL, label: "  " } }))).toBe("bad_input");
    expect(code(() => propose("client", a.id, { kind: "move", place: { lat: 999, lng: 0, label: "x" } }))).toBe("bad_input");
    expect(code(() => propose("client", a.id, moveBy(a.id, 60, { note: "x".repeat(201) })))).toBe("bad_input");
    expect(code(() => propose("client", a.id, { kind: "move" }))).toBe("no_change");
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: start, durationMin: 180, place: { ...HOME, label: ` ${HOME.label} ` } }))).toBe("no_change");
    expect(code(() => propose("client", a.id, { kind: "minutes" as never }))).toBe("bad_input");
    expect(changes()).toHaveLength(0);
    expect(code(() => propose("client", a.id, { kind: "move", durationMin: 240 }))).toBe("ok");
  });
});

describe("length: window and checks (FR-335)", () => {
  it("live or done within 24 h; minutes 15â€“1440 by 15; the same is no_change", () => {
    const a = planned(60);
    expect(code(() => propose("client", a.id, { kind: "length", minutes: 240 }))).toBe("illegal_transition"); // not started
    now += 90 * MIN;
    expect(code(() => propose("client", a.id, { kind: "length", minutes: 250 }))).toBe("bad_duration");
    expect(code(() => propose("client", a.id, { kind: "length", minutes: 0 }))).toBe("bad_duration");
    expect(code(() => propose("client", a.id, { kind: "length", minutes: 1455 }))).toBe("bad_duration");
    expect(code(() => propose("client", a.id, { kind: "length", minutes: 180 }))).toBe("no_change");
    // 2.14.1: a live one may be moved too, but a start ahead keeps the booking lead.
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now + 20 * MIN }))).toBe("bad_time");
    expect(code(() => propose("siosia", a.id, { kind: "length", minutes: 240 }))).toBe("ok");
    expect(view("client", a.id).change).toMatchObject({ kind: "length", by: "provider", durationMin: 240, minutes: null, price: 160 });
    // Done: within 24 h of the end, then window_closed.
    now = appt(a.id).startsAt + 3 * HOUR + MIN;
    expect(view("client", a.id).status).toBe("done");
    expect(code(() => propose("siosia", a.id, { kind: "length", minutes: 180 }))).toBe("no_change");
    now += 24 * HOUR;
    expect(code(() => propose("siosia", a.id, { kind: "length", minutes: 150 }))).toBe("window_closed");
  });
});

describe("one pending change (FR-336)", () => {
  it("my own is replaced; the other party's becomes declined and its proposer hears", () => {
    const a = planned(4 * 60);
    propose("client", a.id, moveBy(a.id, 60));
    pushes = [];
    propose("client", a.id, moveBy(a.id, 90));
    expect(kinds()).toEqual(["appt_change_proposed"]);
    expect(changes().map((c) => c.status)).toEqual(["replaced", "proposed"]);
    pushes = [];
    propose("siosia", a.id, moveBy(a.id, 120));
    expect(changes().map((c) => c.status)).toEqual(["replaced", "declined", "proposed"]);
    expect(kinds()).toEqual(["appt_change_declined", "appt_change_proposed"]);
    expect(pushes[0]).toMatchObject({ userId: "client", params: { who: "Siosia", change: "move", at: appt(a.id).startsAt + 90 * MIN } });
    expect(pushes[1].userId).toBe("client");
    expect(view("siosia", a.id).change).toMatchObject({ by: "provider", mine: true, startsAt: appt(a.id).startsAt + 2 * HOUR });
  });

  it("withdraw: the proposer only; 2.18 (FR-403): the other party is told; answering then is illegal_transition", () => {
    const a = planned(4 * 60);
    expect(code(() => withdraw("client", a.id))).toBe("not_found"); // none at all
    expect(code(() => answerC("siosia", a.id))).toBe("not_found");
    propose("client", a.id, moveBy(a.id, 60));
    expect(code(() => withdraw("siosia", a.id))).toBe("not_found");
    expect(code(() => answerC("client", a.id))).toBe("not_found"); // the proposer cannot answer
    expect(code(() => answerC("siosia", a.id, "maybe" as never))).toBe("bad_input");
    pushes = [];
    expect(withdraw("client", a.id).change).toBeNull();
    expect(pushes.map((p) => `${p.kind}>${p.userId}`)).toEqual(["appt_change_withdrawn>siosia"]);
    expect(pushes[0].params).toMatchObject({ change: "move", who: "Toria", at: appt(a.id).startsAt + HOUR, fromAt: appt(a.id).startsAt });
    expect(changes()[0].status).toBe("withdrawn");
    expect(code(() => answerC("siosia", a.id))).toBe("illegal_transition");
    expect(code(() => withdraw("client", a.id))).toBe("illegal_transition");
  });

  it("a move lapses when it could no longer be accepted (the booking lead before the earlier start), a length 24 h after the later end â€” nobody told", () => {
    const a = planned(4 * 60);
    const start = appt(a.id).startsAt;
    const lead = CFG.booking.minLeadMin * MIN;
    propose("client", a.id, { kind: "move", startsAt: start - HOUR });
    expect(view("siosia", a.id).change!.expiresAt).toBe(start - HOUR - lead);
    pushes = [];
    now = start - HOUR - lead;
    at((e) => e.sweep());
    expect(changes()[0].status).toBe("expired");
    // 2.18 (FR-403, CH-12): its proposer hears it lapsed (and nobody else)
    expect(pushes.filter((p) => p.kind.startsWith("appt_change")).map((p) => `${p.kind}>${p.userId}`)).toEqual(["appt_change_lapsed>client"]);
    expect(code(() => answerC("siosia", a.id))).toBe("illegal_transition");

    const b = planned(2 * 24 * 60);
    now = appt(b.id).startsAt + HOUR;
    propose("client", b.id, { kind: "length", minutes: 240 });
    expect(view("client", b.id).change!.expiresAt).toBe(appt(b.id).startsAt + 4 * HOUR + 24 * HOUR);

    // An appointment no longer accepted or done takes its change along (withdrawn), even past its moment.
    const c = planned(3 * 24 * 60);
    propose("client", c.id, moveBy(c.id, 60));
    appt(c.id).status = "expired";
    now = appt(c.id).startsAt + MIN;
    at((e) => e.sweep());
    expect(changes().find((x) => x.appointmentId === c.id)!.status).toBe("withdrawn");
  });

  it("cancelling the appointment, or a party deleting their profile, withdraws it", () => {
    const a = planned(4 * 60);
    propose("client", a.id, moveBy(a.id, 60));
    at((e) => e.cancelAppointment("siosia", a.id, null, "one"));
    expect(changes()[0].status).toBe("withdrawn");
    const b = planned(6 * 60);
    propose("siosia", b.id, moveBy(b.id, 60));
    at((e) => e.deleteProfile("client"));
    expect(changes()[1].status).toBe("withdrawn");
  });

  it("toAnswer counts the changes waiting for me (V93)", () => {
    const a = planned(4 * 60);
    const b = planned(8 * 60);
    const base = at((e) => e.myState("siosia")).toAnswer;
    propose("client", a.id, moveBy(a.id, 60));
    propose("client", b.id, moveBy(b.id, 60));
    expect(at((e) => e.myState("siosia")).toAnswer).toBe(base + 2);
    expect(at((e) => e.myState("client")).toAnswer).toBe(0);
    answerC("siosia", a.id, "decline");
    expect(at((e) => e.myState("siosia")).toAnswer).toBe(base + 1);
  });

  it("P1 lists a finished appointment with a new length pending, to its two sides only (2.20: the families too)", () => {
    const a = planned(2 * 24 * 60);
    const b = planned(60);
    now = appt(b.id).startsAt + 3 * HOUR + 30 * MIN;
    at((e) => e.sweep());
    expect(appt(b.id).status).toBe("done");
    expect(at((e) => e.planned("siosia")).appointments.map((x) => x.id)).toEqual([a.id]);
    propose("client", b.id, { kind: "length", minutes: 120 });
    propose("client", a.id, { kind: "move", durationMin: 120 });
    expect(at((e) => e.planned("siosia")).appointments.map((x) => [x.id, x.status, x.change?.mine])).toEqual([
      [b.id, "done", false],
      [a.id, "accepted", false]
    ]);
    expect(at((e) => e.planned("client")).appointments.map((x) => x.id)).toEqual([b.id, a.id]);
    expect(at((e) => e.planned("mum")).appointments.map((x) => x.id)).toEqual([b.id, a.id]);
    expect(at((e) => e.planned("other")).appointments.map((x) => x.id)).toEqual([]);
    expect(at((e) => e.myState("siosia")).toAnswer).toBe(2);
    withdraw("client", b.id);
    expect(at((e) => e.planned("siosia")).appointments.map((x) => x.id)).toEqual([a.id]);
  });

  it("the proposer follows the account when it moves (merge re-keys proposed_by)", () => {
    const a = planned(4 * 60);
    propose("client", a.id, moveBy(a.id, 60));
    expect(at((e) => e.mergeAccounts("client", "client2", "operator"))).toBe("move");
    expect(changes()[0].proposedBy).toBe("client2");
    pushes = [];
    answerC("siosia", a.id);
    expect(pushesOf("appt_change_accepted").map((p) => p.userId)).toEqual(["client2"]);
  });
});

describe("accept (FR-337, V91)", () => {
  it("decline: the proposer hears, nothing moves", () => {
    const a = planned(4 * 60);
    const start = appt(a.id).startsAt;
    propose("siosia", a.id, moveBy(a.id, 60));
    pushes = [];
    answerC("client", a.id, "decline");
    expect(kinds()).toEqual(["appt_change_declined"]);
    expect(pushes[0]).toMatchObject({ userId: "siosia", params: { who: "Toria", at: start + HOUR, fromAt: start } });
    expect(appt(a.id).startsAt).toBe(start);
  });

  it("a move takes start, length, place; the price follows the stored rate; the proposer hears", () => {
    const a = planned(4 * 60);
    const start = appt(a.id).startsAt;
    expect(appt(a.id).price).toBe(120);
    propose("client", a.id, { kind: "move", startsAt: start + HOUR, durationMin: 240, place: SCHOOL });
    expect(view("siosia", a.id).change!.price).toBe(160);
    pushes = [];
    const v = answerC("siosia", a.id);
    expect(v).toMatchObject({ startsAt: start + HOUR, durationMin: 240, place: SCHOOL, price: 160, change: null });
    expect(kinds()).toEqual(["appt_change_accepted"]);
    expect(pushes[0]).toMatchObject({ userId: "client", params: { at: start + HOUR, end: start + 5 * HOUR, fromAt: start, fromEnd: start + 3 * HOUR, place: SCHOOL.label, fromPlace: HOME.label, who: "Siosia" } });
    expect(changes()[0]).toMatchObject({ status: "accepted", answeredAt: now });
  });

  it("a fixed price stays", () => {
    const a = planned(4 * 60, { service: "learning", duration: 60 });
    expect(appt(a.id).price).toBe(100);
    propose("client", a.id, { kind: "move", durationMin: 120 });
    expect(view("client", a.id).change!.price).toBe(100);
    answerC("siosia", a.id);
    expect(appt(a.id)).toMatchObject({ durationMin: 120, price: 100 });
  });

  it("everything is checked again: the new time must still be ahead, the provider free (overlap)", () => {
    const a = planned(4 * 60);
    propose("client", a.id, { kind: "move", startsAt: now + 6 * HOUR });
    const b = request("client", 7 * 60, { duration: 60 });
    at((e) => e.answerAppointment("siosia", b.id, "accept"));
    expect(code(() => answerC("siosia", a.id))).toBe("overlap");
    at((e) => e.cancelAppointment("client", b.id, null, "one"));
    // A move to 40 min ahead: fine when proposed and up to the booking lead before it (B15: never a
    // pending change that can only fail with bad_time), lapsed after that.
    const c = planned(10 * 60);
    propose("client", c.id, { kind: "move", startsAt: now + 40 * MIN });
    now += 15 * MIN;
    expect(code(() => answerC("siosia", c.id))).toBe("illegal_transition");
    expect(changes().find((x) => x.appointmentId === c.id)!.status).toBe("expired");
    now -= 15 * MIN;
    expect(code(() => answerC("siosia", a.id))).toBe("ok");
  });

  it("reminders: the slots already past for the new start count as sent, the rest go out again", () => {
    const a = planned(3 * 24 * 60);
    now = appt(a.id).startsAt - 23 * HOUR;
    at((e) => e.sweep());
    expect(appt(a.id).reminded).toEqual([1440]);
    // Later by two days: the day-before reminder is due again.
    propose("client", a.id, moveBy(a.id, 2 * 24 * 60));
    answerC("siosia", a.id);
    expect(appt(a.id).reminded).toEqual([]);
    pushes = [];
    now = appt(a.id).startsAt - 24 * HOUR;
    at((e) => e.sweep());
    expect(pushesOf("appt_reminder").map((p) => p.userId).sort()).toEqual(["client", "siosia"]);
    // Earlier, to 90 min ahead: both slots already past â€” no burst.
    propose("siosia", a.id, { kind: "move", startsAt: now + 90 * MIN });
    answerC("client", a.id);
    expect(appt(a.id).reminded).toEqual([1440, 120]);
    pushes = [];
    at((e) => e.sweep());
    expect(pushesOf("appt_reminder")).toEqual([]);
  });

  it("a longer live session: duration and price follow; a done one: actual minutes and a corrected summary", () => {
    const a = planned(60);
    now += 2 * HOUR;
    propose("siosia", a.id, { kind: "length", minutes: 240 });
    answerC("client", a.id);
    expect(appt(a.id)).toMatchObject({ status: "accepted", durationMin: 240, price: 160 });
    now = appt(a.id).startsAt + 4 * HOUR;
    at((e) => e.sweep());
    expect(appt(a.id).status).toBe("done");
    expect(view("client", a.id).cost).toMatchObject({ minutes: 240, total: 160, corrected: false });
    propose("client", a.id, { kind: "length", minutes: 210 });
    expect(view("siosia", a.id).change).toMatchObject({ durationMin: 240, minutes: 210, price: 140, endsAt: appt(a.id).startsAt + 210 * MIN, rides: [] });
    pushes = [];
    answerC("siosia", a.id);
    expect(appt(a.id)).toMatchObject({ actualMin: 210, durationMin: 240, price: 160 });
    expect(view("client", a.id).cost).toMatchObject({ minutes: 210, total: 140, corrected: true });
    expect(kinds()).toEqual(["appt_change_accepted", "appt_summary", "appt_summary"]);
    expect(pushesOf("appt_summary").map((p) => p.userId).sort()).toEqual(["client", "mum"]);
    // Back to the booked time: actual minutes clear.
    propose("client", a.id, { kind: "length", minutes: 240 });
    answerC("siosia", a.id);
    expect(appt(a.id).actualMin).toBeNull();
  });
});

describe("rides follow (FR-337, V92)", () => {
  it("there by the start's shift, back by the end's shift; the preview says so", () => {
    const a = planned(5 * 60);
    const start = appt(a.id).startsAt;
    const there = book("client", 4 * 60, a.id, "there");
    const back = book("client", 8 * 60 + 5, a.id, "back", HOME, PARK);
    propose("siosia", a.id, { kind: "move", startsAt: start + HOUR, durationMin: 240 });
    const rides = view("client", a.id).change!.rides;
    expect(rides).toEqual([
      expect.objectContaining({ rideId: there.id, leg: "there", passenger: "client", mine: true, from: start - HOUR, to: start, effect: "move" }),
      expect.objectContaining({ rideId: back.id, leg: "back", from: start + 3 * HOUR + 5 * MIN, to: start + 5 * HOUR + 5 * MIN, effect: "move" })
    ]);
    expect(view("siosia", a.id).change!.rides[0].mine).toBe(false);
    // Places and fare unchanged: none shown, even to the passenger (FR-114: only when they change).
    expect(rides[0].pickup).toBeUndefined();
    expect(rides[0].fare).toBeUndefined();
    answerC("client", a.id);
    expect(ride(there.id)).toMatchObject({ status: "scheduled", scheduledFor: start, dispatchStartedAt: start, pickup: PARK, fare: there.fare });
    expect(ride(back.id).scheduledFor).toBe(start + 5 * HOUR + 5 * MIN);
  });

  it("a shorter appointment pulls the back ride no earlier than the new start", () => {
    const a = planned(5 * 60);
    const start = appt(a.id).startsAt;
    const back = book("client", 5 * 60 + 10, a.id, "back", HOME, PARK);
    propose("client", a.id, { kind: "move", durationMin: 60 });
    expect(view("siosia", a.id).change!.rides[0]).toMatchObject({ from: start + 10 * MIN, to: start, effect: "move" });
    answerC("siosia", a.id);
    expect(ride(back.id).scheduledFor).toBe(start);
  });

  it("a ride whose new time is too soon is cancelled (appointment_changed) and its driver told", () => {
    const a = planned(3 * 60);
    const there = book("client", 2 * 60, a.id, "there");
    at((e) => e.claimBooking("driver", there.id));
    propose("client", a.id, { kind: "move", startsAt: now + 60 * MIN });
    expect(view("client", a.id).change!.rides[0]).toMatchObject({ effect: "cancel", to: null });
    pushes = [];
    answerC("siosia", a.id);
    expect(ride(there.id)).toMatchObject({ status: "cancelled", cancelledBy: "system", cancelReason: "appointment_changed" });
    // No appt_ride_failed: a ride the change cancelled goes like a cancelled appointment's; 2.18
    // (FR-402, APT-3): its passenger hears it was cancelled.
    expect(kinds().sort()).toEqual(["appt_change_accepted", "booking_cancelled", "ride_cancelled"]);
    expect(pushesOf("booking_cancelled")[0].userId).toBe("driver");
    expect(pushesOf("ride_cancelled")[0]).toMatchObject({ userId: "client", params: { by: "system", reason: "appointment_changed" } });
    expect(view("client", a.id).rides).toEqual([]);
    // Booked again by hand.
    expect(code(() => book("client", 20, a.id, "there"))).toBe("bad_time");
    expect(code(() => book("client", 30, a.id, "there"))).toBe("ok");
  });

  it("2.14.2: a ride dispatched before accepting stays as booked (underway) and the change goes through (FR-346, V97)", () => {
    const a = planned(5 * 60);
    const there = book("client", 4 * 60, a.id, "there");
    at((e) => e.claimBooking("driver", there.id));
    propose("client", a.id, moveBy(a.id, 60));
    now += 3 * 60 * MIN + 31 * MIN; // the driver's time to go
    at((e) => e.sweep());
    expect(ride(there.id).status).toBe("accepted");
    expect(view("siosia", a.id).change!.rides[0]).toMatchObject({ rideId: there.id, effect: "underway", from: there.scheduledFor, to: there.scheduledFor });
    // A new proposal touching it is fine too (it was ride_started before 2.14.2).
    expect(code(() => propose("siosia", a.id, moveBy(a.id, 30)))).toBe("ok");
    expect(code(() => answerC("client", a.id))).toBe("ok");
    expect(ride(there.id)).toMatchObject({ status: "accepted", scheduledFor: there.scheduledFor, driverId: "driver" });
  });

  it("my new pickup with the phone's estimate: fare by the booking rules, shown to me only", () => {
    const a = planned(5 * 60);
    const there = book("client", 4 * 60, a.id, "there");
    expect(code(() => propose("siosia", a.id, { kind: "move", pickups: [{ leg: "there", pickup: SCHOOL, estKm: 3, estMin: 9, fareIsEstimate: true }] }))).toBe("forbidden");
    expect(code(() => propose("client", a.id, { kind: "move", pickups: [{ leg: "back", pickup: SCHOOL, estKm: 3, estMin: 9, fareIsEstimate: true }] }))).toBe("bad_leg");
    expect(code(() => propose("client", a.id, { kind: "move", pickups: [{ leg: "there", pickup: SCHOOL, estKm: 0, estMin: 9, fareIsEstimate: true }] }))).toBe("bad_input");
    expect(code(() => propose("client", a.id, { kind: "move", pickups: [{ leg: "side" as Leg, pickup: SCHOOL, estKm: 3, estMin: 9, fareIsEstimate: true }] }))).toBe("bad_leg");
    expect(code(() => propose("client", a.id, { kind: "move", pickups: [{ leg: "there", pickup: SCHOOL, estKm: 3, estMin: 1441, fareIsEstimate: true }] }))).toBe("bad_input");
    const twice = { leg: "there" as Leg, pickup: SCHOOL, estKm: 3, estMin: 9, fareIsEstimate: true };
    expect(code(() => propose("client", a.id, { kind: "move", pickups: [twice, twice] }))).toBe("bad_input");
    expect(code(() => propose("client", a.id, { kind: "move", pickups: [{ leg: "there", pickup: KRAKOW, estKm: 300, estMin: 200, fareIsEstimate: true }] }))).toBe("too_far");
    // A pickup alone is a change (same time); the estimate never under the straight line.
    propose("client", a.id, { kind: "move", pickups: [{ leg: "there", pickup: SCHOOL, estKm: 0.5, estMin: 9, fareIsEstimate: true }] });
    const km = haversineKm(SCHOOL, HOME);
    const fare = computeFare(CFG.tariff, km, 9);
    expect(view("client", a.id).change!.rides[0]).toMatchObject({ effect: "move", to: there.scheduledFor, pickup: SCHOOL, dropoff: HOME, fare });
    const theirs = view("siosia", a.id).change!.rides[0];
    expect(theirs.effect).toBe("move");
    expect(theirs.pickup).toBeUndefined();
    expect(theirs.fare).toBeUndefined();
    answerC("siosia", a.id);
    expect(ride(there.id)).toMatchObject({ pickup: SCHOOL, estKm: Math.round(km * 10) / 10, estMin: 9, fare, fareIsEstimate: true, scheduledFor: there.scheduledFor });
  });

  it("outside the service area at acceptance â†’ outside_area", () => {
    const a = planned(5 * 60);
    book("client", 4 * 60, a.id, "there");
    propose("client", a.id, { kind: "move", pickups: [{ leg: "there", pickup: SCHOOL, estKm: 3, estMin: 9, fareIsEstimate: false }] });
    const e2 = new Engine(db, { ...CFG, serviceArea: { lat: 50, lng: 19, radiusKm: 20 } }, now);
    // The view never fails: that ride shows as kept.
    expect(e2.getAppointment("siosia", a.id).change!.rides[0]).toMatchObject({ effect: "keep" });
    expect(code(() => e2.answerChange("siosia", a.id, "accept"))).toBe("outside_area");
  });

  it("a new place: rides at the old place (â‰¤ 150 m) follow it, others stay", () => {
    const a = planned(5 * 60);
    const there = book("client", 4 * 60, a.id, "there", PARK, NEAR_HOME);
    const back = book("client", 8 * 60 + 5, a.id, "back", NEAR_HOME, PARK);
    const far = book("siosia", 4 * 60, a.id, "there", PARK, AWAY); // ~1 km from HOME: stays
    propose("siosia", a.id, { kind: "move", place: SCHOOL });
    const mine = view("client", a.id).change!.rides;
    expect(mine.map((x) => [x.rideId, x.effect, x.dropoff?.label ?? null])).toEqual([
      [there.id, "move", SCHOOL.label],
      [far.id, "keep", null],
      [back.id, "move", PARK.label]
    ]);
    answerC("client", a.id);
    expect(ride(there.id)).toMatchObject({ pickup: PARK, dropoff: SCHOOL, fareIsEstimate: true });
    expect(ride(back.id)).toMatchObject({ pickup: SCHOOL, dropoff: PARK, fareIsEstimate: true });
    expect(ride(far.id)).toMatchObject({ pickup: PARK, dropoff: AWAY, estKm: 20, fare: far.fare });
  });

  it("the place followed keeps the old route's ratio to the straight line (clamped 1â€“3)", () => {
    const a = planned(5 * 60, { place: HOME });
    const there = book("client", 4 * 60, a.id, "there", SCHOOL, NEAR_HOME);
    propose("siosia", a.id, { kind: "move", place: PARK });
    const oldStraight = haversineKm(SCHOOL, NEAR_HOME);
    const ratio = Math.min(3, Math.max(1, 20 / Math.max(oldStraight, 0.1)));
    const km = haversineKm(SCHOOL, PARK) * ratio;
    const min = Math.max(1, Math.round((30 * km) / 20));
    answerC("client", a.id);
    expect(ratio).toBe(3);
    expect(ride(there.id)).toMatchObject({ dropoff: PARK, estKm: Math.round(km * 10) / 10, estMin: min, fare: computeFare(CFG.tariff, km, min), fareIsEstimate: true });
  });

  it("a driver who is still free keeps the booking and hears it moved", () => {
    const a = planned(5 * 60);
    const there = book("client", 4 * 60, a.id, "there");
    at((e) => e.claimBooking("driver", there.id));
    propose("client", a.id, moveBy(a.id, 60));
    pushes = [];
    answerC("siosia", a.id);
    expect(ride(there.id).driverId).toBe("driver");
    const moved = pushesOf("booking_moved");
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({ userId: "driver", rideId: there.id, params: { at: there.scheduledFor! + HOUR, fromAt: there.scheduledFor, pickup: PARK.label, dropped: false } });
    expect(pushesOf("booking_new")).toEqual([]);
  });

  it("a driver whose other booking clashes at the new time is dropped; the ride is offered again", () => {
    const a = planned(5 * 60);
    const there = book("client", 4 * 60, a.id, "there");
    at((e) => e.claimBooking("driver", there.id));
    const otherRide = at((e) => e.bookRide("other", { pickup: PARK, dropoff: SCHOOL, estKm: 5, estMin: 15, fareIsEstimate: false, scheduledFor: now + 5 * 60 * MIN }));
    at((e) => e.claimBooking("driver", otherRide.id));
    propose("client", a.id, moveBy(a.id, 60));
    pushes = [];
    answerC("siosia", a.id);
    expect(ride(there.id).driverId).toBeNull();
    expect(pushesOf("booking_moved")[0]).toMatchObject({ userId: "driver", params: { dropped: true, fromAt: there.scheduledFor } });
    expect(pushesOf("booking_new").map((p) => p.userId).sort()).toEqual(["driver", "driver2"]);
    // The other party hears there is no driver yet (as the SQL rides trigger tells it).
    expect(pushesOf("appt_ride_lost").map((p) => p.userId)).toEqual(["siosia"]);
    expect(view("siosia", a.id).rides[0]).toMatchObject({ status: "pending", driver: null });
  });

  it("a driver who provides an accepted appointment at the new time is dropped too", () => {
    const a = planned(5 * 60);
    const there = book("client", 4 * 60, a.id, "there");
    at((e) => e.claimBooking("driver", there.id));
    at((e) => e.setOffers("driver", ["childcare"]));
    const busy = at((e) =>
      e.requestService("other", { serviceId: "childcare", providerId: pub("driver"), startsAt: now + 5 * 60 * MIN, durationMin: 60, place: HOME, note: "" })
    );
    at((e) => e.answerAppointment("driver", busy.id, "accept"));
    propose("client", a.id, moveBy(a.id, 60));
    answerC("siosia", a.id);
    expect(ride(there.id).driverId).toBeNull();
  });
});

describe("series: moved dates and gaps at the rule's slot (FR-340)", () => {
  it("a moved date is listed with its slot; cancelled, its gap is the slot", () => {
    const a = request("client", 24 * 60, { repeat: { every: 1, count: 3 } });
    at((e) => e.answerAppointment("siosia", a.id, "accept"));
    const occ = Object.values(db.appointments!).filter((x) => x.seriesId).sort((x, y) => x.seq! - y.seq!);
    const first = occ[0].startsAt;
    const slot2 = addWeeksWallClock(first, 1, CFG.timezone);
    expect(occ[1].startsAt).toBe(slot2);
    let s = view("client", a.id).series!;
    expect(s).toMatchObject({ first, durationMin: 180, place: HOME, moved: [] });
    propose("client", occ[1].id, { kind: "move", startsAt: slot2 + HOUR });
    answerC("siosia", occ[1].id);
    s = view("client", a.id).series!;
    expect(s.moved).toEqual([{ orig: slot2, start: slot2 + HOUR, end: slot2 + 4 * HOUR, place: HOME }]);
    expect(s.starts[1]).toBe(slot2 + HOUR);
    // the series keeps its own place (the calendar's repeating event), whatever date is viewed
    expect(view("client", occ[1].id).series!.place).toEqual(HOME);
    at((e) => e.cancelAppointment("client", occ[1].id, null, "one"));
    s = view("client", a.id).series!;
    expect(s.moved).toEqual([]);
    expect(s.gaps).toEqual([slot2]);
  });
});

// B15 (2026-11-03, the 2.14 pre-release review): the real findings, each pinned (twins in sql-change).
describe("2.14 review fixes (B15)", () => {
  const car = (uid: string) => at((e) => e.saveVehicle(uid, { make: "Kia", model: "Ceed", colour: "Szary", plate: `W ${uid}`, seats: 4 }));

  it("the provider driving their own appointment's ride: an extension and a move are accepted, the ride follows (V91)", () => {
    car("siosia");
    // a back ride the provider drives, extended while live
    const a = planned(60);
    const s = appt(a.id).startsAt;
    const back = book("client", 60 + 180, a.id, "back", HOME, PARK);
    at((e) => e.claimBooking("siosia", back.id));
    now = s + 30 * MIN;
    propose("client", a.id, { kind: "length", minutes: 240 });
    expect(code(() => answerC("siosia", a.id))).toBe("ok");
    expect(ride(back.id)).toMatchObject({ scheduledFor: s + 240 * MIN, driverId: "siosia" });
    // a move later with the back ride, and earlier with the there ride she drives
    const b = planned(2 * 24 * 60);
    const sb = appt(b.id).startsAt;
    const there = book("client", 2 * 24 * 60 - 30, b.id, "there");
    const back2 = book("client", 2 * 24 * 60 + 180, b.id, "back", HOME, PARK);
    at((e) => e.claimBooking("siosia", back2.id));
    propose("client", b.id, moveBy(b.id, 60));
    pushes = [];
    expect(code(() => answerC("siosia", b.id))).toBe("ok");
    expect(ride(back2.id)).toMatchObject({ scheduledFor: sb + 240 * MIN, driverId: "siosia" });
    expect(pushesOf("booking_moved").map((p) => [p.userId, p.params.dropped])).toEqual([["siosia", false]]);
    at((e) => e.releaseBooking("siosia", back2.id));
    at((e) => e.claimBooking("siosia", there.id));
    propose("client", b.id, moveBy(b.id, -15));
    expect(code(() => answerC("siosia", b.id))).toBe("ok");
    expect(ride(there.id)).toMatchObject({ scheduledFor: sb + 15 * MIN, driverId: "siosia" });
  });

  it("a driver on both legs is judged at both new times and keeps them (V92)", () => {
    const a = planned(5 * 60);
    const s = appt(a.id).startsAt;
    const there = book("client", 5 * 60 - 30, a.id, "there");
    const back = book("client", 5 * 60 + 180, a.id, "back", HOME, PARK);
    at((e) => e.claimBooking("driver", there.id));
    at((e) => e.claimBooking("driver", back.id));
    propose("client", a.id, moveBy(a.id, 180));
    pushes = [];
    answerC("siosia", a.id);
    expect([ride(there.id), ride(back.id)].map((r) => [r.scheduledFor, r.driverId])).toEqual([
      [s + 150 * MIN, "driver"],
      [s + 360 * MIN, "driver"]
    ]);
    expect(pushesOf("booking_moved").map((p) => p.params.dropped)).toEqual([false, false]);
    expect(kinds()).not.toContain("appt_ride_lost");
    expect(kinds()).not.toContain("booking_new");
  });

  it("my new pickup and a moved place: the there ride still goes to the new place (FR-337)", () => {
    const a = planned(5 * 60);
    const there = book("client", 4 * 60, a.id, "there", PARK, NEAR_HOME);
    propose("client", a.id, { kind: "move", place: SCHOOL, pickups: [{ leg: "there", pickup: AWAY, estKm: 5, estMin: 12, fareIsEstimate: false }] });
    expect(view("client", a.id).change!.rides[0]).toMatchObject({ effect: "move", pickup: AWAY, dropoff: SCHOOL });
    answerC("siosia", a.id);
    expect(ride(there.id)).toMatchObject({ pickup: AWAY, dropoff: SCHOOL, estMin: 12, fareIsEstimate: false });
    expect(ride(there.id).estKm).toBe(Math.round(Math.max(5, haversineKm(AWAY, SCHOOL)) * 10) / 10);
  });

  it("a length proposed live, viewed after the end: the booked length and the new end; acceptable until it lapses", () => {
    const a = planned(60);
    const s = appt(a.id).startsAt;
    now = s + 30 * MIN;
    propose("client", a.id, { kind: "length", minutes: 240 });
    now = s + 190 * MIN;
    at((e) => e.sweep());
    expect(appt(a.id).status).toBe("done");
    expect(view("siosia", a.id).change).toMatchObject({ durationMin: 180, minutes: 240, endsAt: s + 240 * MIN, expiresAt: s + 240 * MIN + 24 * HOUR });
    // past the end + 24 h but before the stored lapse: still acceptable (never a dead Accept)
    now = s + 180 * MIN + 24 * HOUR + 30 * MIN;
    expect(code(() => answerC("siosia", a.id))).toBe("ok");
    expect(appt(a.id).actualMin).toBe(240);
  });

  it("the note is trimmed of all white space; odd pickup numbers are refused or kept to 3 decimals", () => {
    const a = planned(4 * 60);
    propose("client", a.id, moveBy(a.id, 60, { note: "\n" }));
    expect(view("client", a.id).change!.note).toBe("");
    expect(pushesOf("appt_change_proposed").at(-1)!.params).not.toHaveProperty("text");
    propose("client", a.id, moveBy(a.id, 60, { note: "ok\n\t" }));
    expect(view("client", a.id).change!.note).toBe("ok");
    const b = planned(9 * 60);
    book("client", 9 * 60 - 30, b.id, "there");
    const pick = (o: object) => ({ kind: "move" as const, pickups: [{ leg: "there" as const, pickup: AWAY, estKm: 5, estMin: 12, fareIsEstimate: false, ...o }] });
    expect(code(() => propose("client", b.id, pick({ estKm: Infinity })))).toBe("bad_input");
    expect(code(() => propose("client", b.id, pick({ estKm: 0.0004 })))).toBe("bad_input");
    expect(code(() => propose("client", b.id, pick({ estKm: 100_001 })))).toBe("bad_input");
    propose("client", b.id, pick({ estKm: 5.12345, estMin: 1e-300, fareIsEstimate: "maybe" as unknown as boolean }));
    expect(changes().find((c) => c.appointmentId === b.id && c.status === "proposed")!.pickups[0]).toMatchObject({ estKm: 5.123, estMin: 0, fareIsEstimate: false });
  });

  it("a master's fixed fare stays on a moved ride whose place followed", () => {
    const MASTERS = [{ id: "mt", token: "mt-link-token-0123456789", nickname: "Toria", icon: null, fixedFare: 18, role: "rider" as const }];
    const M = <T>(fn: (e: Engine) => T): T => {
      const e = new Engine(db, { ...CFG, masters: MASTERS }, now);
      const out = fn(e);
      pushes.push(...e.effects.push);
      return out;
    };
    db.users.client.masterId = "mt";
    const a = planned(5 * 60);
    const there = M((e) => e.bookRide("client", { pickup: PARK, dropoff: NEAR_HOME, estKm: 20, estMin: 30, fareIsEstimate: true, scheduledFor: now + 4 * 60 * MIN, appointmentId: a.id, leg: "there" }));
    expect(ride(there.id)).toMatchObject({ fare: 18, fareIsEstimate: false });
    M((e) => e.proposeChange("siosia", a.id, { kind: "move", place: SCHOOL }));
    M((e) => e.answerChange("client", a.id, "accept"));
    expect(ride(there.id)).toMatchObject({ dropoff: SCHOOL, fare: 18, fareIsEstimate: false });
  });

  it("the proposer follows the account when it moves to another phone (redeemTransfer re-keys proposedBy)", () => {
    const a = planned(4 * 60);
    propose("client", a.id, moveBy(a.id, 60));
    const { code: t } = at((e) => e.createTransfer("client"));
    at((e) => e.join("client2", "pilot", "dev-c2"));
    at((e) => e.redeemTransfer("client2", t, "dev-c2"));
    expect(changes()[0].proposedBy).toBe("client2");
    expect(view("client2", a.id).change).toMatchObject({ mine: true, by: "client" });
    expect(withdraw("client2", a.id).change).toBeNull();
  });
});

describe("2.14.2 a ride under way warns, never blocks (FR-346, V97)", () => {
  /** The ride exactly as it was: status, time, places, fare, driver. */
  const snap = (id: string) => {
    const r = ride(id);
    return { status: r.status, scheduledFor: r.scheduledFor, dispatchStartedAt: r.dispatchStartedAt, pickup: r.pickup, dropoff: r.dropoff, fare: r.fare, driverId: r.driverId };
  };
  const driverPushes = () => pushes.filter((p) => p.kind === "booking_moved" || p.kind === "booking_cancelled" || p.kind === "booking_new");

  it("during the event, the back ride already requested: a longer session is proposed and accepted, the ride untouched", () => {
    const a = planned(60);
    const s = appt(a.id).startsAt;
    const back = book("client", 60 + 180, a.id, "back", HOME, PARK);
    now = s + 165 * MIN; // 15 min before the end: the unclaimed booking has opened to dispatch
    at((e) => e.sweep());
    expect(ride(back.id).status).toBe("requested");
    const before = snap(back.id);
    expect(code(() => propose("client", a.id, { kind: "length", minutes: 240 }))).toBe("ok");
    for (const u of ["client", "siosia"])
      expect(view(u, a.id).change!.rides).toEqual([
        expect.objectContaining({ rideId: back.id, leg: "back", effect: "underway", from: s + 180 * MIN, to: s + 180 * MIN })
      ]);
    // FR-114: nothing re-placed, so no new places or fare even for the passenger.
    expect(view("client", a.id).change!.rides[0].pickup).toBeUndefined();
    pushes = [];
    expect(code(() => answerC("siosia", a.id))).toBe("ok");
    expect(appt(a.id)).toMatchObject({ status: "accepted", durationMin: 240, price: 160 });
    expect(snap(back.id)).toEqual(before);
    expect(driverPushes()).toEqual([]);
    expect(kinds()).toEqual(["appt_change_accepted"]);
  });

  it("the there ride accepted, then arrived, while the appointment is moved earlier: underway, accepted, driver not told", () => {
    const a = planned(2 * 60);
    const s = appt(a.id).startsAt;
    const there = book("client", 90, a.id, "there");
    at((e) => e.claimBooking("driver", there.id));
    now += 60 * MIN; // the claimed booking starts (leadMin before its time)
    at((e) => e.sweep());
    expect(ride(there.id).status).toBe("accepted");
    // Earlier by 90 min: a scheduled ride would be cancelled (too soon); this one stays as booked.
    propose("siosia", a.id, { kind: "move", startsAt: s - 90 * MIN });
    expect(view("client", a.id).change!.rides[0]).toMatchObject({ rideId: there.id, effect: "underway", to: there.scheduledFor });
    at((e) => e.advance("driver", there.id, "arrived"));
    const before = snap(there.id);
    expect(before.status).toBe("arrived");
    pushes = [];
    expect(code(() => answerC("client", a.id))).toBe("ok");
    expect(appt(a.id)).toMatchObject({ status: "accepted", startsAt: s - 90 * MIN });
    expect(snap(there.id)).toEqual(before);
    expect(driverPushes()).toEqual([]);
  });

  it("a ride being driven (in_progress) is listed as underway and left alone", () => {
    const a = planned(90);
    const s = appt(a.id).startsAt;
    const there = book("client", 60, a.id, "there");
    at((e) => e.claimBooking("driver", there.id));
    now += 31 * MIN;
    at((e) => e.sweep());
    at((e) => e.advance("driver", there.id, "arrived"));
    at((e) => e.advance("driver", there.id, "in_progress"));
    const before = snap(there.id);
    propose("client", a.id, moveBy(a.id, 60));
    expect(view("siosia", a.id).change!.rides).toEqual([expect.objectContaining({ rideId: there.id, effect: "underway", mine: false })]);
    expect(view("client", a.id).change!.rides[0]).toMatchObject({ effect: "underway", mine: true });
    expect(code(() => answerC("siosia", a.id))).toBe("ok");
    expect(appt(a.id).startsAt).toBe(s + HOUR);
    expect(snap(there.id)).toEqual(before);
  });

  it("a new pickup for my ride already under way is refused (ride_started); one booked ahead still follows the 2.14 rules", () => {
    const a = planned(5 * 60);
    const there = book("client", 4 * 60, a.id, "there");
    const back = book("client", 8 * 60 + 5, a.id, "back", HOME, PARK);
    at((e) => e.claimBooking("driver", there.id));
    now += 3 * 60 * MIN + 31 * MIN;
    at((e) => e.sweep());
    expect(ride(there.id).status).toBe("accepted");
    const pick = (leg: Leg) => ({ kind: "move" as const, pickups: [{ leg, pickup: SCHOOL, estKm: 3, estMin: 9, fareIsEstimate: true }] });
    expect(code(() => propose("client", a.id, pick("there")))).toBe("ride_started");
    // Someone else's ride on that leg is still forbidden, before anything else.
    expect(code(() => propose("siosia", a.id, pick("there")))).toBe("forbidden");
    expect(changes()).toHaveLength(0);
    // The back ride is still booked ahead: its pickup is fine, and the there ride shows underway.
    propose("client", a.id, { ...pick("back"), startsAt: appt(a.id).startsAt + HOUR });
    const rides = view("client", a.id).change!.rides;
    expect(rides.map((x) => [x.rideId, x.effect])).toEqual([
      [there.id, "underway"],
      [back.id, "move"]
    ]);
    expect(rides[1]).toMatchObject({ pickup: SCHOOL, to: back.scheduledFor! + HOUR });
    const before = snap(there.id);
    answerC("siosia", a.id);
    expect(snap(there.id)).toEqual(before);
    expect(ride(back.id)).toMatchObject({ status: "scheduled", pickup: SCHOOL, scheduledFor: back.scheduledFor! + HOUR });
  });

  it("my pickup proposed while booked, the ride dispatched before accepting: accepted, the ride keeps its pickup", () => {
    const a = planned(5 * 60);
    const there = book("client", 4 * 60, a.id, "there");
    propose("client", a.id, { kind: "move", startsAt: appt(a.id).startsAt + 30 * MIN, pickups: [{ leg: "there", pickup: SCHOOL, estKm: 3, estMin: 9, fareIsEstimate: true }] });
    expect(view("client", a.id).change!.rides[0]).toMatchObject({ effect: "move", pickup: SCHOOL });
    now += 4 * 60 * MIN - 20 * MIN; // the unclaimed booking opens to dispatch
    at((e) => e.sweep());
    expect(ride(there.id).status).toBe("requested");
    expect(view("client", a.id).change!.rides[0]).toMatchObject({ effect: "underway" });
    expect(view("client", a.id).change!.rides[0].pickup).toBeUndefined();
    const before = snap(there.id);
    expect(code(() => answerC("siosia", a.id))).toBe("ok");
    expect(snap(there.id)).toEqual(before);
    expect(ride(there.id).pickup).toEqual(PARK);
  });

  // Review fix: at accepting, a pickup whose ride of mine is no longer live is never a refusal (FR-346).
  const pickThere = (a: AppointmentView): ChangeInput => ({
    kind: "move",
    startsAt: appt(a.id).startsAt + 3 * HOUR,
    pickups: [{ leg: "there", pickup: SCHOOL, estKm: 3, estMin: 9, fareIsEstimate: true }]
  });

  it("my pickup proposed while booked; the ride is dispatched and expires before accepting: accepted, the ride left as it is", () => {
    const a = planned(5 * 60);
    const s = appt(a.id).startsAt;
    const there = book("client", 4 * 60, a.id, "there");
    expect(code(() => propose("client", a.id, pickThere(a)))).toBe("ok");
    now += 4 * 60 * MIN - 20 * MIN; // opens to dispatch, no driver claims it
    at((e) => e.sweep());
    expect(ride(there.id).status).toBe("requested");
    now = there.scheduledFor! + 16 * MIN; // 15 min after its time: expired
    at((e) => e.sweep());
    expect(ride(there.id).status).toBe("expired");
    expect(view("client", a.id).change!.rides).toEqual([]);
    const before = snap(there.id);
    expect(code(() => answerC("siosia", a.id))).toBe("ok");
    expect(appt(a.id)).toMatchObject({ status: "accepted", startsAt: s + 3 * HOUR });
    expect(snap(there.id)).toEqual(before);
  });

  it("my pickup proposed while booked; the ride is driven to the end before accepting: accepted", () => {
    const a = planned(5 * 60);
    const s = appt(a.id).startsAt;
    const there = book("client", 4 * 60, a.id, "there");
    at((e) => e.claimBooking("driver", there.id));
    propose("client", a.id, pickThere(a));
    now += 3 * 60 * MIN + 31 * MIN;
    at((e) => e.sweep());
    for (const to of ["arrived", "in_progress", "completed"] as const) at((e) => e.advance("driver", there.id, to));
    expect(ride(there.id).status).toBe("completed");
    const before = snap(there.id);
    expect(code(() => answerC("siosia", a.id))).toBe("ok");
    expect(appt(a.id).startsAt).toBe(s + 3 * HOUR);
    expect(snap(there.id)).toEqual(before);
  });

  it("my pickup proposed while booked; I cancel that ride and the other party has one on the leg: accepted, not forbidden", () => {
    const a = planned(5 * 60);
    const s = appt(a.id).startsAt;
    const there = book("client", 4 * 60, a.id, "there");
    const theirs = book("siosia", 4 * 60 + 40, a.id, "there", PARK, AWAY);
    propose("client", a.id, pickThere(a));
    at((e) => e.cancelRide("client", there.id));
    expect(ride(there.id).status).toBe("cancelled");
    // proposing it now is still refused: the leg's live ride is someone else's (the pending one stays)
    expect(code(() => propose("client", a.id, { ...pickThere(a), startsAt: s + 4 * HOUR }))).toBe("forbidden");
    expect(code(() => answerC("siosia", a.id))).toBe("ok");
    expect(appt(a.id).startsAt).toBe(s + 3 * HOUR);
    // the other party's ride follows the start with its own places; mine stays cancelled
    expect(ride(theirs.id)).toMatchObject({ status: "scheduled", scheduledFor: theirs.scheduledFor! + 3 * HOUR, pickup: PARK, dropoff: AWAY });
    expect(ride(there.id).status).toBe("cancelled");
  });

  it("the view's underway is the server's: a booking held while its driver is busy is not (it still follows); once started it is", () => {
    const a = planned(5 * 60);
    const s = appt(a.id).startsAt;
    const there = book("client", 4 * 60, a.id, "there");
    at((e) => e.claimBooking("driver", there.id));
    expect(view("client", a.id).rides[0]).toMatchObject({ rideId: there.id, status: "confirmed", underway: false });
    // the driver is still on another trip when the booking's lead comes: it is held, still scheduled
    db.rides.busy = { ...ride(there.id), id: "busy", appointmentId: null, leg: null, riderId: "other", driverId: "driver", status: "in_progress", scheduledFor: null };
    now += 3 * 60 * MIN + 31 * MIN;
    // its app beats all along (2.18, V135: a driver silent that long would see the trip end by itself)
    db.drivers.driver = { online: true, lastSeen: now };
    at((e) => e.sweep());
    expect(ride(there.id).status).toBe("scheduled");
    for (const u of ["client", "siosia"]) expect(view(u, a.id).rides[0]).toMatchObject({ status: "confirmed", underway: false });
    propose("siosia", a.id, moveBy(a.id, 60));
    expect(view("client", a.id).change!.rides[0]).toMatchObject({ rideId: there.id, effect: "move" });
    withdraw("siosia", a.id);
    // the other trip ends: the booking starts â†’ underway, and a change leaves it as booked
    db.rides.busy.status = "completed";
    at((e) => e.sweep());
    expect(ride(there.id).status).toBe("accepted");
    expect(view("siosia", a.id).rides[0]).toMatchObject({ status: "confirmed", underway: true });
    propose("siosia", a.id, { kind: "move", startsAt: s + HOUR });
    expect(view("client", a.id).change!.rides[0]).toMatchObject({ rideId: there.id, effect: "underway" });
  });

  it("scheduled rides still follow or are cancelled beside one under way; a move into the past leaves the one under way too", () => {
    const a = planned(5 * 60);
    const s = appt(a.id).startsAt;
    const there = book("client", 4 * 60, a.id, "there");
    const mine = book("siosia", 4 * 60 + 40, a.id, "there", PARK, AWAY);
    const back = book("client", 8 * 60 + 5, a.id, "back", HOME, PARK);
    at((e) => e.claimBooking("driver", back.id));
    at((e) => e.claimBooking("driver2", there.id));
    now += 3 * 60 * MIN + 31 * MIN; // the there ride's driver sets off; the provider's own is still booked
    at((e) => e.sweep());
    expect([ride(there.id).status, ride(mine.id).status]).toEqual(["accepted", "scheduled"]);
    // Earlier by 2 h (a start already behind us, 2.14.1): the provider's own ride (at s â’ 20) would now
    // be too soon â†’ cancelled; the back ride follows the end.
    propose("client", a.id, { kind: "move", startsAt: s - 2 * HOUR });
    expect(view("siosia", a.id).change!.rides.map((x) => [x.rideId, x.effect])).toEqual([
      [there.id, "underway"],
      [mine.id, "cancel"],
      [back.id, "move"]
    ]);
    pushes = [];
    answerC("siosia", a.id);
    expect(ride(there.id)).toMatchObject({ status: "accepted", scheduledFor: there.scheduledFor, driverId: "driver2" });
    expect(ride(mine.id)).toMatchObject({ status: "cancelled", cancelReason: "appointment_changed" });
    expect(ride(back.id)).toMatchObject({ status: "scheduled", scheduledFor: back.scheduledFor! - 2 * HOUR, driverId: "driver" });
    expect(pushesOf("booking_moved").map((p) => [p.userId, p.rideId, p.params.dropped])).toEqual([["driver", back.id, false]]);
    expect(pushesOf("booking_moved").concat(pushesOf("booking_cancelled")).some((p) => p.userId === "driver2")).toBe(false);
    // 2.14.1 into the past: done at once; the ride under way stays, the booked back ride is cancelled.
    propose("siosia", a.id, { kind: "move", startsAt: now - 24 * HOUR });
    expect(view("client", a.id).change!.rides.map((x) => [x.rideId, x.effect])).toEqual([
      [there.id, "underway"],
      [back.id, "cancel"]
    ]);
    answerC("client", a.id);
    expect(appt(a.id).status).toBe("done");
    expect(ride(there.id)).toMatchObject({ status: "accepted", driverId: "driver2" });
    expect(ride(back.id).status).toBe("cancelled");
  });
});

describe("2.14.1 moves into the past (FR-342â€“345, V96)", () => {
  const DAY = 24 * HOUR;

  it("a planned appointment moved to yesterday: done at once with the first summary, its rides cancelled (FR-343)", () => {
    const a = planned(4 * 60);
    const there = book("client", 3 * 60, a.id, "there");
    const y = now - DAY;
    propose("client", a.id, { kind: "move", startsAt: y });
    const c = view("siosia", a.id).change!;
    expect(c).toMatchObject({ startsAt: y, endsAt: y + 3 * HOUR, expiresAt: now + 7 * DAY, price: 120 });
    expect(c.rides).toEqual([expect.objectContaining({ rideId: there.id, effect: "cancel", to: null })]);
    pushes = [];
    expect(answerC("siosia", a.id)).toMatchObject({ status: "done", startsAt: y, change: null });
    expect(appt(a.id)).toMatchObject({ status: "done", startsAt: y, endedAt: y + 3 * HOUR, actualMin: null, price: 120, summarySent: true });
    expect(ride(there.id)).toMatchObject({ status: "cancelled", cancelledBy: "system", cancelReason: "appointment_changed" });
    expect(kinds()).toEqual(["ride_cancelled", "appt_change_accepted", "appt_summary", "appt_summary", "appt_summary"]);
    expect(pushesOf("appt_summary").map((p) => p.userId).sort()).toEqual(["client", "mum", "siosia"]);
    expect(pushesOf("appt_summary")[0].params).toMatchObject({ minutes: 180, total: 120, corrected: false });
    expect(view("client", a.id).cost).toMatchObject({ minutes: 180, total: 120, corrected: false });
    // The sweep does not send it again.
    pushes = [];
    at((e) => e.sweep());
    expect(pushesOf("appt_summary")).toEqual([]);
  });

  it("a live appointment moved to an earlier start stays live; a target ahead from a live one lapses by the lead before it", () => {
    const a = planned(60);
    const start = appt(a.id).startsAt;
    now = start + 30 * MIN;
    propose("siosia", a.id, { kind: "move", startsAt: start - 30 * MIN });
    expect(view("client", a.id).change!.expiresAt).toBe(now + 7 * DAY);
    answerC("client", a.id);
    expect(appt(a.id)).toMatchObject({ status: "accepted", startsAt: start - 30 * MIN, durationMin: 180, price: 120 });
    // The current start is behind: only the booking lead before the new one bounds it.
    propose("client", a.id, { kind: "move", startsAt: now + 2 * HOUR });
    expect(view("client", a.id).change!.expiresAt).toBe(now + 2 * HOUR - CFG.booking.minLeadMin * MIN);
  });

  it("a done appointment moved within 30 days: new time, correction cleared, price by rate, a corrected summary, no rides, settled â†’ due again", () => {
    const a = planned(60);
    const start = appt(a.id).startsAt;
    const there = book("client", 30, a.id, "there");
    now = start + 3 * HOUR + MIN;
    at((e) => e.sweep());
    expect(appt(a.id).status).toBe("done");
    propose("siosia", a.id, { kind: "length", minutes: 150 });
    answerC("client", a.id);
    expect(view("client", a.id).cost).toMatchObject({ minutes: 150, total: 100, corrected: true });
    expect(at((e) => e.settleUp("client", pub("siosia")))).toEqual({ count: 1, net: -100 });
    now += 5 * DAY;
    // No pickups: a done appointment's move touches no rides.
    expect(
      code(() => propose("client", a.id, { kind: "move", startsAt: start - 2 * HOUR, pickups: [{ leg: "there", pickup: PARK, estKm: 5, estMin: 10, fareIsEstimate: false }] }))
    ).toBe("bad_leg");
    const r0 = structuredClone(ride(there.id));
    // It stays in the past: a new end ahead is bad_time.
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now - HOUR }))).toBe("bad_time");
    const to = start - 2 * DAY;
    propose("client", a.id, { kind: "move", startsAt: to, durationMin: 240, place: SCHOOL });
    const c = view("siosia", a.id).change!;
    expect(c).toMatchObject({ kind: "move", startsAt: to, durationMin: 240, endsAt: to + 4 * HOUR, price: 160, rides: [], minutes: null, expiresAt: now + 7 * DAY });
    pushes = [];
    answerC("siosia", a.id);
    expect(appt(a.id)).toMatchObject({ status: "done", startsAt: to, durationMin: 240, place: SCHOOL, actualMin: null, endedAt: to + 4 * HOUR, price: 160 });
    expect(view("client", a.id).cost).toMatchObject({ minutes: 240, total: 160, corrected: false });
    expect(kinds()).toEqual(["appt_change_accepted", "appt_summary", "appt_summary"]);
    expect(pushesOf("appt_summary").map((p) => p.userId).sort()).toEqual(["client", "mum"]);
    expect(pushesOf("appt_summary")[0].params).toMatchObject({ minutes: 240, total: 160, corrected: true });
    expect(ride(there.id)).toEqual(r0);
    // Settled at 100: the difference is due again (V78).
    expect(at((e) => e.report("client", null, "me")).due).toEqual([expect.objectContaining({ weOwe: { services: 60, rides: 0 } })]);
  });

  it("a fixed price stays when a done one is moved", () => {
    const a = planned(60, { service: "learning", duration: 60 });
    const start = appt(a.id).startsAt;
    now = start + 2 * HOUR;
    at((e) => e.sweep());
    propose("client", a.id, { kind: "move", startsAt: start - HOUR, durationMin: 120 });
    expect(view("siosia", a.id).change!.price).toBe(100);
    answerC("siosia", a.id);
    expect(appt(a.id)).toMatchObject({ status: "done", durationMin: 120, price: 100, endedAt: start + HOUR });
    expect(view("client", a.id).cost).toMatchObject({ minutes: 120, total: 100 });
  });

  it("windows: a start 30 days back at most, one ahead keeps the lead, done until 30 days after its end (FR-342)", () => {
    const a = planned(4 * 60);
    const end = appt(a.id).startsAt + 3 * HOUR;
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now - 30 * DAY - MIN }))).toBe("bad_time");
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now + MIN }))).toBe("bad_time");
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now + 29 * MIN }))).toBe("bad_time");
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now - 30 * DAY }))).toBe("ok");
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now }))).toBe("ok");
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now + 30 * MIN }))).toBe("ok");
    now = end + 30 * DAY;
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now - DAY }))).toBe("ok");
    expect(appt(a.id).status).toBe("done");
    now += MIN;
    expect(code(() => propose("client", a.id, { kind: "move", startsAt: now - 2 * DAY }))).toBe("window_closed");
    expect(code(() => answerC("siosia", a.id))).toBe("window_closed");
  });

  it("a move into the past lapses 7 days after it was proposed; a pending one survives the appointment becoming done (FR-344)", () => {
    const a = planned(60);
    const start = appt(a.id).startsAt;
    const t0 = now;
    propose("client", a.id, { kind: "move", startsAt: t0 - 2 * HOUR });
    expect(changes()[0].expiresAt).toBe(t0 + 7 * DAY);
    now = start + 3 * HOUR + MIN;
    at((e) => e.sweep());
    expect(appt(a.id).status).toBe("done");
    expect(changes()[0].status).toBe("proposed");
    pushes = [];
    answerC("siosia", a.id);
    expect(appt(a.id)).toMatchObject({ status: "done", startsAt: t0 - 2 * HOUR, endedAt: t0 + HOUR });
    expect(kinds()).toEqual(["appt_change_accepted", "appt_summary", "appt_summary"]);
    propose("siosia", a.id, { kind: "move", startsAt: t0 - 3 * HOUR });
    const c = changes()[1];
    expect(c.expiresAt).toBe(now + 7 * DAY);
    now = c.expiresAt - MIN;
    at((e) => e.sweep());
    expect(c.status).toBe("proposed");
    now += MIN;
    pushes = [];
    at((e) => e.sweep());
    expect(c.status).toBe("expired");
    expect(pushes.filter((p) => p.kind.startsWith("appt_change")).map((p) => `${p.kind}>${p.userId}`)).toEqual(["appt_change_lapsed>siosia"]);
  });

  it("the provider's schedule is checked only for a target still ahead or under way (FR-343)", () => {
    const t0 = now;
    const b = planned(60); // t0+60 â€¦ t0+240
    const a = planned(6 * 60);
    now = t0 + 200 * MIN;
    propose("client", a.id, { kind: "move", startsAt: t0 + 100 * MIN, durationMin: 120 }); // ends t0+220, ahead
    expect(code(() => answerC("siosia", a.id))).toBe("overlap");
    propose("client", a.id, { kind: "move", startsAt: t0 + 60 * MIN, durationMin: 120 }); // ends t0+180, past
    expect(code(() => answerC("siosia", a.id))).toBe("ok");
    expect(appt(a.id).status).toBe("done");
    expect(appt(b.id).status).toBe("accepted");
  });

  it("the weekly report follows the new date", () => {
    const a = planned(60);
    const start = appt(a.id).startsAt;
    now = start + 4 * HOUR;
    at((e) => e.sweep());
    const spent = (week: string | null) => at((e) => e.report("client", week, "me")).spent.servicesTotal;
    expect(spent(null)).toBe(120);
    expect(spent("2026-10-12")).toBe(0);
    propose("client", a.id, { kind: "move", startsAt: start - 7 * DAY });
    answerC("siosia", a.id);
    expect(spent(null)).toBe(0);
    expect(spent("2026-10-12")).toBe(120);
  });
});
