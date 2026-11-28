// Siosia 2.16 in the engine (the SQL twin is tests/unit/sql-settle-period.test.ts — same cases, V19):
// dobry Pancio up to a chosen day, the period and the items recorded, the ledger, reminders with a
// period, week marks per side, item marks, taking back "Mark as paid", one rounding rule
// (FR-365–379, V107–V112; PAY-1, PAY-3, PAY-5, PAY-11, PAY-12, PAY-13).

import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import { Engine, emptyDb, type DbState, type EngineConfig, type PushEvent } from "../../src/core/engine";
import { destination } from "../../src/core/geo";
import { priceFor, round2 } from "../../src/core/money";
import { ServerError, type AppointmentView, type LatLng, type Place, type RideView } from "../../src/core/types";
import { pushText, pushUrl } from "../../supabase/functions/_shared/push-text";

const MIN = 60_000;
const HOUR = 60 * MIN;
const HOME: Place = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const PICKUP = { lat: 52.2297, lng: 21.0122, label: "Centrum" };
const DROPOFF = { ...destination(PICKUP, 60, 3), label: "Praga" };
const CFG: EngineConfig = { ...DEFAULT_CONFIG, services: DEFAULT_SERVICES, inviteCode: "PILOT" };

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
const sent = () => pushes.map((p) => `${p.kind}>${p.userId}`).sort();
const report = (uid: string, week: string | null = null) => at((e) => e.report(uid, week, "family"));

function user(uid: string, nick: string, vehicle = false) {
  at((e) => e.join(uid, "pilot", `dev-${uid}`));
  at((e) => e.saveProfile(uid, nick, "en"));
  if (vehicle) at((e) => e.saveVehicle(uid, { make: "Toyota", model: "Yaris", colour: "Red", plate: `wx ${uid}`, seats: 4 }));
}
/** dad's accepted appointment with the nanny (3 h at 40/h = 120) starting at `start`; the clock then at its end. */
function doneOn(start: number): AppointmentView {
  now = start - 26 * HOUR;
  const a = at((e) =>
    e.requestService("dad", { serviceId: "childcare", providerId: pub("nanny"), startsAt: start, durationMin: 180, place: HOME, note: "" })
  );
  at((e) => e.answerAppointment("nanny", a.id, "accept"));
  now = a.endsAt;
  at((e) => e.sweep());
  return a;
}
/** The nanny's ride with dad at the wheel, completed now. */
function ride(): RideView {
  const r = at((e) => e.requestRide("nanny", { pickup: PICKUP, dropoff: DROPOFF, estKm: 3.42, estMin: 8.6, fareIsEstimate: false }));
  const near: LatLng = destination(PICKUP, 0, 1);
  at((e) => e.setOnline("dad", true));
  const offer = at((e) => e.heartbeat("dad", near)).offer!;
  at((e) => e.decideOffer("dad", offer.id, "accept"));
  for (const to of ["arrived", "in_progress", "completed"] as const) at((e) => e.advance("dad", r.id, to, 3));
  at((e) => e.setOnline("dad", false));
  return at((e) => e.getRide("nanny", r.id));
}

// Tue 27 Oct: the nanny's ride (she owes the family its fare); Wed 28 Oct, Thu 5 Nov, Tue 10 Nov:
// dad's appointments with her (120 each); the clock: Wed 11 Nov, 12:00 in Warsaw (week of 9 Nov).
let r0: RideView;
let a0: AppointmentView;
let a1: AppointmentView;
let a2: AppointmentView;
const NOW = Date.UTC(2026, 10, 11, 11, 0);

beforeEach(() => {
  db = emptyDb();
  now = Date.UTC(2026, 9, 20, 10, 0);
  pushes = [];
  user("dad", "Roman", true);
  user("mum", "Anna");
  user("nanny", "Toria");
  user("other", "Ewa");
  at((e) => e.setOffers("nanny", ["childcare"]));
  at((e) => e.inviteToFamily("dad", pub("mum")));
  at((e) => e.answerInvite("mum", e.family("mum").incoming[0].id, "join"));
  const k = at((e) => e.proposeContract("dad", { to: pub("nanny"), as: "family", rates: [{ serviceId: "childcare", perHour: 40 }], note: "" }));
  at((e) => e.answerContract("nanny", k.id, "accept"));
  now = Date.UTC(2026, 9, 27, 8, 0);
  r0 = ride();
  a0 = doneOn(Date.UTC(2026, 9, 28, 12, 0));
  a1 = doneOn(Date.UTC(2026, 10, 5, 12, 0));
  a2 = doneOn(Date.UTC(2026, 10, 10, 12, 0));
  now = NOW;
  pushes = [];
});

describe("2.16 settling a chosen period (FR-365–377, V107–V109)", () => {
  it("the ledger: every item with its date, kind, amount, tip, direction and week", () => {
    const party = report("nanny").due[0].party;
    expect(at((e) => e.dueItems("nanny", party))).toEqual([
      { kind: "ride", id: r0.id, at: r0.endedAt, serviceId: null, amount: r0.fare, tip: 0, direction: "out", week: "2026-10-26", changed: false },
      { kind: "appointment", id: a0.id, at: a0.startsAt, serviceId: "childcare", amount: 120, tip: 0, direction: "in", week: "2026-10-26", changed: false },
      { kind: "appointment", id: a1.id, at: a1.startsAt, serviceId: "childcare", amount: 120, tip: 0, direction: "in", week: "2026-11-02", changed: false },
      { kind: "appointment", id: a2.id, at: a2.startsAt, serviceId: "childcare", amount: 120, tip: 0, direction: "in", week: "2026-11-09", changed: false }
    ]);
    // the family sees the same items the other way
    expect(at((e) => e.dueItems("mum", pub("nanny"))).map((i) => i.direction)).toEqual(["in", "out", "out", "out"]);
    expect(code(() => at((e) => e.dueItems("mum", pub("dad"))))).toBe("forbidden");
    expect(code(() => at((e) => e.dueItems("mum", "nobody")))).toBe("not_found");
    expect(at((e) => e.dueItems("other", pub("nanny")))).toEqual([]);
  });

  it("a cut-off in the middle: only the period is settled; its items, period and both ways are recorded; the rest stays due", () => {
    const total = round2(360 - r0.fare);
    const party = report("nanny").due[0].party;
    expect(report("nanny").due[0]).toMatchObject({ net: total, count: 4 });
    // up to Sun 8 Nov: the ride, a0 and a1 — a2 (Tue 10 Nov) stays
    const net = round2(240 - r0.fare);
    expect(code(() => at((e) => e.settleUp("nanny", party, { net: net + 1, count: 3 }, "2026-11-08")))).toBe("changed");
    expect(code(() => at((e) => e.settleUp("nanny", party, { net, count: 4 }, "2026-11-08")))).toBe("changed");
    expect(pushes).toEqual([]);
    expect(code(() => at((e) => e.settleUp("nanny", party, { net, count: 3 }, "2026-11-31")))).toBe("bad_input");
    expect(code(() => at((e) => e.settleUp("nanny", party, { net, count: 3 }, "8 Nov")))).toBe("bad_input");
    expect(code(() => at((e) => e.settleUp("nanny", party, null, "2026-10-20")))).toBe("illegal_transition"); // nothing up to then
    expect(at((e) => e.settleUp("nanny", party, { net, count: 3 }, "2026-11-08"))).toEqual({ count: 3, net, from: "2026-10-27", to: "2026-11-08", rest: 120, restCount: 1 });
    expect(sent()).toEqual(["pay_settled>dad", "pay_settled>mum"]);
    const params = pushes[0].params;
    expect(params).toMatchObject({ sender: "Toria", total: net, count: 3, status: "received", party: pub("nanny"), periodFrom: "2026-10-27", periodTo: "2026-11-08", rest: 120, restCount: 1, restWeek: true });
    expect(pushText("pay_settled", params, "en", "Europe/Warsaw").body).toBe(
      `Toria marked 27 Oct – 8 Nov as received: ${net.toFixed(2)} PLN (3 items). 120.00 PLN from this week is still open. Tap to add a comment.`
    );
    expect(pushText("pay_settled", params, "pl", "Europe/Warsaw").body).toBe(
      `Toria oznacza 27 paź – 8 lis jako otrzymane: ${net.toFixed(2).replace(".", ",")} PLN (3 pozycje). 120,00 PLN z tego tygodnia jest jeszcze otwarte. Stuknij, aby dodać komentarz.`
    );
    // 2.16 (FR-371): it opens Settle up with that side (an older app: the report)
    expect(pushUrl("pay_settled", params)).toBe(`./?open=report&settle=${pub("nanny")}`);
    // the balance after is the total minus the period's net, not zero
    expect(report("nanny").due).toEqual([expect.objectContaining({ net: 120, count: 1, since: a2.startsAt })]);
    expect(report("dad").due).toEqual([expect.objectContaining({ net: -120, count: 1 })]);
    // recorded: the period, both ways, one row per item
    const s = db.settlements!.find((x) => x.kind === "settle")!;
    expect(s).toMatchObject({ periodFrom: "2026-10-27", periodTo: "2026-11-08", amountIn: 240, amountOut: r0.fare, amount: net, itemCount: 3 });
    expect(db.settlementItems!.filter((x) => x.settlementId === s.id).map((x) => x.amount).sort((x, y) => x - y)).toEqual([-r0.fare, 120, 120]);
    // both sides see the period and the items, each their own way
    const theirs = report("dad").settlements[0];
    expect(theirs).toMatchObject({ mine: false, direction: "out", amount: net, count: 3, periodFrom: "2026-10-27", periodTo: "2026-11-08" });
    expect(theirs.items).toEqual([
      { kind: "ride", id: r0.id, at: r0.endedAt, serviceId: null, amount: r0.fare, direction: "in" },
      { kind: "appointment", id: a0.id, at: a0.startsAt, serviceId: "childcare", amount: 120, direction: "out" },
      { kind: "appointment", id: a1.id, at: a1.startsAt, serviceId: "childcare", amount: 120, direction: "out" }
    ]);
    expect(report("nanny").settlements[0].items!.map((i) => i.direction)).toEqual(["out", "in", "in"]);
    // the item marks: a1 settled that day, a2 still to pay — for the parties and the family
    expect(at((e) => e.getAppointment("mum", a1.id)).pay).toEqual({ due: false, settledAt: NOW });
    expect(at((e) => e.getAppointment("nanny", a2.id)).pay).toEqual({ due: true, settledAt: null });
    expect(at((e) => e.getRide("dad", r0.id)).pay).toEqual({ due: false, settledAt: NOW });
  });

  it("a remainder on an older settled item is swept in by a later period, as a row of its own", () => {
    const party = report("nanny").due[0].party;
    at((e) => e.settleUp("nanny", party, null, "2026-11-08"));
    at((e) => e.tipAppointment("mum", a1.id, 10)); // after its dobry Pancio
    const items = at((e) => e.dueItems("nanny", party));
    expect(items).toEqual([
      expect.objectContaining({ id: a1.id, amount: 10, tip: 10, week: "2026-11-02", changed: true }),
      expect.objectContaining({ id: a2.id, amount: 120, changed: false })
    ]);
    expect(at((e) => e.getAppointment("dad", a1.id)).pay).toEqual({ due: true, settledAt: NOW });
    // the week's mark includes the tip (PAY-3): 10 of that week is to pay
    const week = report("dad", "2026-11-02");
    expect(week.spent.services[0]).toMatchObject({ total: 120, due: 10 });
    expect(week.weekDue).toEqual([expect.objectContaining({ party: pub("nanny"), who: "Toria", net: -10, count: 1 })]);
    // the same day again sweeps the remainder in — not a2
    now += MIN;
    expect(at((e) => e.settleUp("nanny", party, { net: 10, count: 1 }, "2026-11-08"))).toEqual({ count: 1, net: 10, from: "2026-11-05", to: "2026-11-08", rest: 120, restCount: 1 });
    expect(db.settlementItems!.filter((x) => x.appointmentId === a1.id).map((x) => x.amount)).toEqual([120, 10]);
    expect(at((e) => e.dueItems("nanny", party))).toEqual([expect.objectContaining({ id: a2.id })]);
  });

  it("the period's net may point the other way from the total: received / paid / even is the period's", () => {
    const party = report("nanny").due[0].party;
    // up to Tue 27 Oct: only the ride — the nanny pays the family, though overall they owe her
    expect(at((e) => e.settleUp("nanny", party, null, "2026-10-27"))).toEqual({ count: 1, net: -r0.fare, from: "2026-10-27", to: "2026-10-27", rest: 360, restCount: 3 });
    const params = pushes[0].params;
    expect(params).toMatchObject({ status: "paid", total: r0.fare, rest: 360, restCount: 3, restWeek: false });
    expect(pushText("pay_settled", params, "en", "Europe/Warsaw").body).toBe(
      `Toria marked 27 Oct as paid: ${r0.fare.toFixed(2)} PLN (1 item). 360.00 PLN after 27 Oct is still open. Tap to add a comment.`
    );
    expect(report("dad").settlements[0]).toMatchObject({ direction: "in", amount: r0.fare });
    expect(report("nanny").due[0]).toMatchObject({ net: 360, count: 3 });
  });

  it("an unsettled appointment moved across the date falls on the side its new date says", () => {
    const party = report("nanny").due[0].party;
    // a1 (Thu 5 Nov) is now Tue 10 Nov: up to Sun 8 Nov it is no longer included
    db.appointments![a1.id].startsAt = Date.UTC(2026, 10, 10, 8, 0);
    expect(at((e) => e.settleUp("nanny", party, { net: round2(120 - r0.fare), count: 2 }, "2026-11-08"))).toMatchObject({ count: 2, rest: 240, restCount: 2 });
    expect(at((e) => e.dueItems("nanny", party)).map((i) => [i.id, i.week])).toEqual([
      [a1.id, "2026-11-09"],
      [a2.id, "2026-11-09"]
    ]);
  });

  it("the one- and three-argument calls answer as before 2.16 and settle everything; the period is still recorded", () => {
    const party = report("nanny").due[0].party;
    const total = round2(360 - r0.fare);
    expect(at((e) => e.settleUp("nanny", party, { net: total, count: 4 }))).toEqual({ count: 4, net: total });
    const s = db.settlements!.find((x) => x.kind === "settle")!;
    expect(s).toMatchObject({ periodFrom: "2026-10-27", periodTo: null });
    // the receiver reads the period up to the day it was pressed
    expect(pushes[0].params).toMatchObject({ periodFrom: "2026-10-27", periodTo: "2026-11-11" });
    expect(pushes[0].params.rest).toBeUndefined();
    expect(pushText("pay_settled", pushes[0].params, "en", "Europe/Warsaw").body).toBe(`Toria marked 27 Oct – 11 Nov as received: ${total.toFixed(2)} PLN (4 items). Tap to add a comment.`);
    doneOn(Date.UTC(2026, 10, 12, 12, 0));
    expect(at((e) => e.settleUp("nanny", party))).toEqual({ count: 1, net: 120 });
    // with a period but no expectation: unchecked (both null), the long answer
    doneOn(Date.UTC(2026, 10, 13, 12, 0));
    expect(at((e) => e.settleUp("nanny", party, null, null))).toEqual({ count: 1, net: 120, from: "2026-11-13", to: null, rest: 0, restCount: 0 });
  });

  it("reminders name their period; one per pair and 12 hours, whatever the period", () => {
    const party = report("nanny").due[0].party;
    expect(code(() => at((e) => e.remindPayment("nanny", party, "2026-10-27")))).toBe("illegal_transition"); // the nanny owes for that
    expect(code(() => at((e) => e.remindPayment("nanny", party, "27 Oct")))).toBe("bad_input");
    expect(at((e) => e.remindPayment("nanny", party, "2026-11-08"))).toEqual({ net: round2(240 - r0.fare) });
    expect(sent()).toEqual(["pay_remind>dad", "pay_remind>mum"]);
    const params = pushes[0].params;
    expect(params).toMatchObject({ since: "2026-10-27", periodFrom: "2026-10-27", periodTo: "2026-11-08", party: pub("nanny") });
    expect(pushText("pay_remind", params, "en", "Europe/Warsaw").body).toBe(`${round2(240 - r0.fare).toFixed(2)} PLN to pay for 27 Oct – 8 Nov. Once paid, tap “dobry Pancio” in Settle up.`);
    expect(pushText("pay_remind", params, "pl", "Europe/Warsaw").body).toMatch(/^Do zapłaty .+ PLN za 27 paź – 8 lis\. Po zapłacie stuknij „dobry Pancio” w Rozliczeniach\.$/);
    expect(pushUrl("pay_remind", params)).toBe(`./?open=report&settle=${pub("nanny")}`);
    expect(db.settlements!.find((x) => x.kind === "remind")).toMatchObject({ periodFrom: "2026-10-27", periodTo: "2026-11-08" });
    expect(code(() => at((e) => e.remindPayment("nanny", party)))).toBe("rate_limited");
    now += 12 * HOUR;
    expect(at((e) => e.remindPayment("nanny", party))).toEqual({ net: round2(360 - r0.fare) });
    expect(pushes.at(-1)!.params.periodTo).toBeUndefined();
  });

  it("the weekly report: this week per other side (with tips), and marks that add up (PAY-3)", () => {
    at((e) => e.tipAppointment("dad", a2.id, 15));
    const week = report("nanny");
    expect(week.weekDue).toEqual([expect.objectContaining({ who: "Roman, Anna", theyOwe: { services: 135, rides: 0 }, weOwe: { services: 0, rides: 0 }, net: 135, count: 1 })]);
    expect(week.earned.services[0]).toMatchObject({ total: 120, due: 135 });
    const old = report("nanny", "2026-10-26");
    expect(old.weekDue).toEqual([expect.objectContaining({ net: round2(120 - r0.fare), count: 2 })]);
    expect(old.spent.rides.due).toBe(r0.fare);
  });

  it("unpaid items stay due past 52 weeks (PAY-11)", () => {
    db.appointments![a0.id].startsAt -= 400 * 24 * HOUR;
    expect(report("nanny").due[0]).toMatchObject({ count: 4, since: db.appointments![a0.id].startsAt });
  });
});

describe("2.16 the rider's Mark as paid tells the driver and can be taken back for 24 h (FR-372, PAY-5)", () => {
  it("paid → the driver hears it; the rider takes it back within 24 h → due again; never the driver; not twice", () => {
    now = Date.UTC(2026, 10, 11, 14, 0);
    const r = ride();
    pushes = [];
    expect(code(() => at((e) => e.unmarkPaid("nanny", r.id)))).toBe("illegal_transition"); // not paid
    at((e) => e.markPaid("nanny", r.id));
    expect(sent()).toEqual(["ride_paid>dad"]);
    expect(pushes[0]).toMatchObject({ rideId: r.id, params: { sender: "Toria", total: r.fare, currency: "PLN", pickup: "Centrum" } });
    expect(pushText("ride_paid", pushes[0].params, "en", "Europe/Warsaw").title).toBe("Toria marked the ride paid");
    expect(pushText("ride_paid", pushes[0].params, "pl", "Europe/Warsaw").title).toBe("Toria oznacza kurs jako zapłacony");
    expect(pushUrl("ride_paid", pushes[0].params)).toBe("./?open=history");
    expect(at((e) => e.notifications("dad")).items.some((n) => n.kind === "ride_paid" && n.rideId === r.id)).toBe(true);
    // marking twice tells nobody again
    pushes = [];
    at((e) => e.markPaid("nanny", r.id));
    expect(pushes).toEqual([]);
    expect(at((e) => e.getRide("nanny", r.id))).toMatchObject({ paid: true, paidAt: now });
    expect(at((e) => e.dueItems("nanny", pub("dad"))).some((i) => i.id === r.id)).toBe(false);
    expect(code(() => at((e) => e.unmarkPaid("dad", r.id)))).toBe("forbidden");
    expect(code(() => at((e) => e.unmarkPaid("other", r.id)))).toBe("not_found");
    now += HOUR;
    at((e) => e.unmarkPaid("nanny", r.id));
    expect(sent()).toEqual(["ride_unpaid>dad"]);
    expect(pushText("ride_unpaid", pushes[0].params, "en", "Europe/Warsaw").body).toBe(`The ride from Centrum (${r.fare.toFixed(2)} PLN) is to pay again.`);
    expect(at((e) => e.getRide("nanny", r.id)).paid).toBe(false);
    expect(at((e) => e.getRide("nanny", r.id)).paidAt).toBeUndefined();
    expect(at((e) => e.dueItems("nanny", pub("dad"))).some((i) => i.id === r.id)).toBe(true);
    expect(code(() => at((e) => e.unmarkPaid("nanny", r.id)))).toBe("illegal_transition");
    // paid again — review of 2.16: taken back once already, so no second undo (no toggling that
    // pushes to the driver each time); 24 h after pressing it, no taking back
    pushes = [];
    at((e) => e.markPaid("nanny", r.id));
    expect(sent()).toEqual(["ride_paid>dad"]);
    expect(at((e) => e.getRide("nanny", r.id))).toMatchObject({ paid: true, paidUndone: true });
    expect(code(() => at((e) => e.unmarkPaid("nanny", r.id)))).toBe("illegal_transition");
    now += 24 * HOUR;
    expect(code(() => at((e) => e.unmarkPaid("nanny", r.id)))).toBe("window_closed");
  });

  it("review of 2.16: no taking back once the ride can no longer be marked paid (24 h from its end)", () => {
    now = Date.UTC(2026, 10, 11, 14, 0);
    const r = ride();
    now += 23 * HOUR;
    at((e) => e.markPaid("nanny", r.id));
    now += 2 * HOUR; // 1 h after pressing it, but 25 h after the ride
    pushes = [];
    expect(code(() => at((e) => e.unmarkPaid("nanny", r.id)))).toBe("window_closed");
    expect(code(() => at((e) => e.markPaid("nanny", r.id)))).toBe("window_closed");
    expect(at((e) => e.getRide("nanny", r.id)).paid).toBe(true);
    expect(pushes).toEqual([]);
  });
});

describe("2.16 one rounding rule (PAY-13, V112)", () => {
  it("10.70/h × 45 min is 8.03 — as Postgres' round(numeric, 2) — in the helper and in a price the engine freezes", () => {
    expect(priceFor(10.7, 45)).toBe(8.03);
    expect(priceFor(40, 180)).toBe(120);
    expect(priceFor(33.33, 7)).toBe(3.89);
    expect(round2(8.025)).toBe(8.03);
    expect(round2(-0.005)).toBe(-0.01);
    now = Date.UTC(2026, 10, 11, 14, 0);
    const k = at((e) => e.proposeContract("other", { to: pub("nanny"), as: "family", rates: [{ serviceId: "childcare", perHour: 10.7 }], note: "" }));
    at((e) => e.answerContract("nanny", k.id, "accept"));
    const a = at((e) =>
      e.requestService("other", { serviceId: "childcare", providerId: pub("nanny"), startsAt: now + 26 * HOUR, durationMin: 90, place: HOME, note: "" })
    );
    expect(a.price).toBe(16.05);
    at((e) => e.answerAppointment("nanny", a.id, "accept"));
    now = a.endsAt;
    at((e) => e.sweep());
    // the provider counts 45 minutes: the cost is 8.03, as the server has it (the binary sum: 8.02)
    expect(at((e) => e.setActualTime("nanny", a.id, 45)).cost).toMatchObject({ minutes: 45, rate: 10.7, total: 8.03 });
  });
});
