// @vitest-environment node
// Siosia 2.24 (FR-418, V155) against the REAL SQL migration in PGlite: heading home ends a running
// childcare appointment within its booked time and the ride home follows. Same cases as
// coming-end.test.ts (V19). SQL has no fake clock: rows are shifted, ends checked against the ETA.

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, type Json, type SqlHarness } from "./sql-harness";

const U = {
  client: "00000000-0000-4000-8000-000000000401",
  siosia: "00000000-0000-4000-8000-000000000402",
  driver: "00000000-0000-4000-8000-000000000403",
  other: "00000000-0000-4000-8000-000000000404",
  fam: "00000000-0000-4000-8000-000000000405"
};
type Who = keyof typeof U;
const NAMES: Record<Who, string> = { client: "Toria", siosia: "Siosia", driver: "Roman", other: "Ewa", fam: "Ań" };
const HOME = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const PARK = { lat: 52.2116, lng: 20.9825, label: "Park" };
const MIN = 60_000;
const at = (min: number) => new Date(Date.now() + min * MIN).toISOString();
const ms = (v: unknown) => (v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(String(v)));

let h: SqlHarness;
const pub = {} as Record<Who, string>;
const call = <T = Json>(who: Who, fn: string, args: unknown[] = []) => h.call<T>(U[who], fn, args);
const name = (uid: unknown) => (Object.keys(U) as Who[]).find((k) => U[k] === uid) ?? String(uid);
const coming = (who: Who, id: unknown, min: number) => call<Json>(who, "siosia_coming_home", [id, min]);
const getAppt = (who: Who, id: unknown) => call<Json>(who, "siosia_get_appointment", [id]);
const row = async (id: unknown) => (await h.admin("select * from public.appointments where id = $1", [id])).rows[0];
const ride = async (apptId: unknown) => (await h.admin("select * from public.rides where appointment_id = $1", [apptId])).rows[0];
const outbox = async () =>
  ((await h.admin("select kind, user_id, params from public.push_outbox order by id")).rows as { kind: string; user_id: string; params: Json }[]).map((r) => ({ ...r, who: name(r.user_id) }));
const told = async () => (await outbox()).filter((r) => r.kind === "client_coming").map((r) => `${r.who}:${r.params.role ?? "-"}`).sort();
const clearOutbox = () => h.admin("delete from public.push_outbox");
const shift = (id: unknown, startMin: number) =>
  h.admin("update public.appointments set starts_at = now() + make_interval(mins => $2), requested_at = now() - interval '30 days' where id = $1", [id, startMin]);

/** Childcare 300 min at 40/h, running for 220 min: its booked end is 80 minutes away. */
async function running(o: { service?: string; duration?: number; agoMin?: number } = {}) {
  const a = await call<Json>("client", "siosia_request_service", [o.service ?? "childcare", pub.siosia, at(120), o.duration ?? 300, HOME, "", null]);
  await call("siosia", "siosia_answer_appointment", [a.id, "accept"]);
  await shift(a.id, -(o.agoMin ?? 220));
  await h.admin("update public.appointments set rate = 40, price = round(40 * duration_min / 60.0, 2) where id = $1", [a.id]);
  return a;
}
const book = (id: unknown, min = 100) => call("client", "siosia_book_ride", [PARK, HOME, 5, 15, false, at(min), id, "back"]);
/** The end is the first 5-minute mark at or after the ETA (to the minute), and later than now. */
function checkEnd(end: number, before: number, after: number, minutes: number) {
  // the start is not on a whole minute, so the stored end may be up to a minute past the mark
  const low = Math.floor((before + minutes * MIN) / MIN) * MIN;
  expect(end).toBeGreaterThanOrEqual(low);
  expect(end).toBeLessThan(after + minutes * MIN + 7 * MIN);
}

beforeAll(async () => {
  h = await createHarness(Object.values(U));
  for (const k of Object.keys(U) as Who[]) {
    await h.onboard(U[k], NAMES[k], k === "driver");
    pub[k] = String((await call<Json>(k, "siosia_get_profile")).publicId);
    await call(k, "siosia_save_push", [`https://web.push.apple.com/${k}`, "p".repeat(40), "a".repeat(16)]);
  }
  await call("siosia", "siosia_set_offers", [["learning", "childcare"]]);
  await call("client", "siosia_family_invite", [pub.fam]);
  const inc = (await call<Json>("fam", "siosia_family")).incoming as Json[];
  await call("fam", "siosia_family_answer", [inc[0].id, "join"]);
}, 120_000);

beforeEach(async () => {
  await h.db.exec("delete from public.rides; delete from public.appointments; delete from public.appointment_series; delete from public.push_outbox;");
});

describe("the rule (V155)", () => {
  const rule = async (now: string, minutes: number, duration = 300, booked: number | null = null) =>
    (await h.admin("select public.siosia_coming_end('2026-10-20T14:00:00Z', $1, $2, $3::timestamptz, $4) as v", [duration, booked, now, minutes])).rows[0].v;
  it("the owner's case and the marks, bounds and window (twin of comingEndLength)", async () => {
    expect(await rule("2026-10-20T17:40:00Z", 20)).toBe(240);
    expect(await rule("2026-10-20T17:40:30Z", 20)).toBe(240);
    expect(await rule("2026-10-20T17:41:00Z", 20)).toBe(245);
    expect(await rule("2026-10-20T17:40:00Z", 0)).toBe(225);
    expect(await rule("2026-10-20T14:01:00Z", 0)).toBe(15);
    expect(await rule("2026-10-20T18:50:00Z", 60)).toBe(300);
    expect(await rule("2026-10-20T17:40:00Z", 45, 240, 300)).toBe(265);
    expect(await rule("2026-10-20T13:59:00Z", 20)).toBeNull();
    expect(await rule("2026-10-20T19:00:00Z", 20)).toBeNull();
  });
});

describe("heading home ends the childcare (FR-418)", () => {
  it("ends at the ETA's mark, moves the ride home 10 minutes after, reprices, tells both", async () => {
    const a = await running();
    await book(a.id);
    await clearOutbox();
    const before = Date.now();
    const v = await coming("client", a.id, 20);
    const end = Number(v.endsAt);
    checkEnd(end, before, Date.now(), 20);
    const len = Number(v.durationMin);
    expect(len).toBeLessThan(300);
    expect(v).toMatchObject({ bookedMin: 300 });
    expect(Number(v.price)).toBeCloseTo(Math.round((40 * len * 100) / 60) / 100, 2);
    const r = await ride(a.id);
    expect([r.status, ms(r.scheduled_for), ms(r.dispatch_started_at)]).toEqual(["scheduled", end + 10 * MIN, end + 10 * MIN]);
    expect(await getAppt("siosia", a.id)).toMatchObject({ bookedMin: 300, endsAt: end });
    expect(await told()).toEqual(["client:client", "siosia:provider"]);
    for (const p of (await outbox()).filter((x) => x.kind === "client_coming")) {
      expect(p.params).toMatchObject({ ended: true, minutes: 20, client: "Toria" });
      expect([ms(p.params.end), ms(p.params.time)]).toEqual([end, end + 10 * MIN]);
    }
  });

  it("a ride landing inside the booking lead is moved, not cancelled; a dispatched one stays", async () => {
    const a = await running();
    await book(a.id);
    const v = await coming("client", a.id, 5);
    let r = await ride(a.id);
    expect([r.status, ms(r.scheduled_for)]).toEqual(["scheduled", Number(v.endsAt) + 10 * MIN]);
    await h.db.exec("delete from public.rides; delete from public.appointments;");
    const b = await running();
    await book(b.id);
    await h.admin("update public.rides set status = 'requested', dispatch_started_at = now() where appointment_id = $1", [b.id]);
    const was = ms((await ride(b.id)).scheduled_for);
    await clearOutbox();
    await coming("client", b.id, 20);
    r = await ride(b.id);
    expect([r.status, ms(r.scheduled_for)]).toEqual(["requested", was]);
    expect((await outbox()).find((x) => x.kind === "client_coming")!.params).not.toHaveProperty("time");
  });

  it("the carer's ride home booked by the client's side (FR-414) moves too", async () => {
    const a = await running();
    await call("fam", "siosia_book_ride_for", [a.id, HOME, PARK, 5, 15, false, at(100)]);
    const v = await coming("client", a.id, 20);
    const r = await ride(a.id);
    expect([r.rider_id, ms(r.scheduled_for)]).toEqual([U.siosia, Number(v.endsAt) + 10 * MIN]);
  });

  it("an unchanged end leaves a ride booked since where it is", async () => {
    const a = await running({ agoMin: 2 }); // 0 minutes this early = the 15-minute floor, both times
    expect(await coming("client", a.id, 0)).toMatchObject({ durationMin: 15, bookedMin: 300 });
    await book(a.id, 60);
    const was = ms((await ride(a.id)).scheduled_for);
    await coming("client", a.id, 0);
    expect(ms((await ride(a.id)).scheduled_for)).toBe(was);
  });

  it("the driver who took the ride home is told it moved", async () => {
    const a = await running();
    await book(a.id);
    await call("driver", "siosia_claim_booking", [(await ride(a.id)).id]);
    await clearOutbox();
    await coming("client", a.id, 20);
    const moved = (await outbox()).filter((x) => x.kind === "booking_moved");
    expect(moved.map((x) => x.who)).toEqual(["driver"]);
    expect(moved[0].params).toMatchObject({ dropped: false });
  });

  it("after the booked end: the notice only; later then moves back up to the booked end; unchanged stays silent within a minute", async () => {
    const a = await running();
    await book(a.id);
    const was = ms((await ride(a.id)).scheduled_for);
    await clearOutbox();
    expect(await coming("client", a.id, 100)).toMatchObject({ durationMin: 300, bookedMin: null });
    expect(await told()).toEqual(["siosia:-"]);
    expect(ms((await ride(a.id)).scheduled_for)).toBe(was);
    // 15, not 10: with 10 the ride home (end + 10) can fall within booking_open_min (20) and be handed to
    // drivers by the next call's sweep, after which it no longer moves (V97) — depending on the clock.
    const short = await coming("client", a.id, 15);
    await clearOutbox();
    const later = await coming("client", a.id, 40);
    expect(Number(later.durationMin)).toBeGreaterThan(Number(short.durationMin));
    expect(await told()).toEqual(["client:client", "siosia:provider"]);
    expect(ms((await ride(a.id)).scheduled_for)).toBe(Number(later.endsAt) + 10 * MIN);
    const back = await coming("client", a.id, 600);
    expect(back).toMatchObject({ durationMin: 300, bookedMin: null, price: 200 });
    await clearOutbox();
    await coming("client", a.id, 600);
    expect(await told()).toEqual([]);
  });

  it("the provider busy meanwhile: the shorter end stays", async () => {
    const a = await running();
    const short = await coming("client", a.id, 5);
    const b = await call<Json>("other", "siosia_request_service", ["childcare", pub.siosia, at(35), 60, HOME, "", null]);
    await call("siosia", "siosia_answer_appointment", [b.id, "accept"]);
    await clearOutbox();
    expect(await coming("client", a.id, 60)).toMatchObject({ durationMin: short.durationMin, bookedMin: 300 });
  });

  it("before the start, once done, and for a lesson: the notice only; a YOLO event ends", async () => {
    const a = await running({ agoMin: -20 });
    expect(await coming("client", a.id, 10)).toMatchObject({ durationMin: 300, bookedMin: null });
    await shift(a.id, -310);
    await h.admin("select public.siosia_sweep()");
    expect(await coming("client", a.id, 10)).toMatchObject({ status: "done", durationMin: 300 });
    await h.db.exec("delete from public.appointments;");
    const l = await running({ service: "learning", duration: 60, agoMin: 10 });
    await clearOutbox();
    expect(await coming("client", l.id, 5)).toMatchObject({ durationMin: 60 });
    expect(await told()).toEqual(["siosia:-"]);
    await h.db.exec("delete from public.appointments;");
    const y = await running({ service: "yolo_halloween" });
    expect(Number((await coming("client", y.id, 20)).durationMin)).toBeLessThan(300);
  });

  it("a family member heading home: provider, client and sender told once each; 0 minutes", async () => {
    const a = await running();
    await clearOutbox();
    const before = Date.now();
    const v = await coming("fam", a.id, 0);
    checkEnd(Number(v.endsAt), before, Date.now(), 0);
    expect(Number(v.endsAt)).toBeGreaterThan(before);
    expect(await told()).toEqual(["client:client", "fam:client", "siosia:provider"]);
    expect((await outbox())[0].params).toMatchObject({ client: "Ań" });
  });

  it("a pending proposal is settled: own side replaced, the other declined and told", async () => {
    const a = await running();
    const propose = (who: Who, minutes: number) => call<Json>(who, "siosia_propose_change", [a.id, JSON.stringify({ kind: "length", minutes })]);
    const statuses = async () => (await h.admin("select status from public.appointment_changes order by created_at, id")).rows.map((r) => r.status);
    await propose("fam", 255);
    await clearOutbox();
    await coming("client", a.id, 20);
    expect(await statuses()).toEqual(["replaced"]);
    expect((await outbox()).filter((x) => x.kind === "appt_change_declined")).toEqual([]);
    await propose("siosia", 270);
    await clearOutbox();
    await coming("client", a.id, 35);
    expect(await statuses()).toEqual(["replaced", "declined"]);
    expect((await outbox()).filter((x) => x.kind === "appt_change_declined").map((x) => x.who)).toEqual(["siosia"]);
  });

  it("an accepted change makes its length the booked one", async () => {
    const a = await running();
    await coming("client", a.id, 20);
    await call("siosia", "siosia_propose_change", [a.id, JSON.stringify({ kind: "length", minutes: 285 })]);
    await call("client", "siosia_answer_change", [a.id, "accept"]);
    expect(await row(a.id)).toMatchObject({ duration_min: 285, booked_min: null });
  });

  it("the feature is announced", async () => {
    expect((await h.as<Json>(U.client, "select public.siosia_config()")).features as string[]).toContain("comingEnd");
  });
});
