// @vitest-environment node
// Siosia 2.16 against the REAL SQL migration in PGlite: dobry Pancio up to a chosen day, the period
// and the items recorded, the ledger, reminders with a period, week marks per side, item marks, the
// rider taking back "Mark as paid", unpaid items kept by the retention, one rounding rule
// (FR-365–379, V107–V112). Same cases as tests/unit/settle-period.test.ts (V19); the dates here are
// relative to the current week (M = its Monday, local).

import { beforeAll, describe, expect, it } from "vitest";
import { addDays } from "../../src/core/time";
import { pushText, pushUrl } from "../../supabase/functions/_shared/push-text";
import { createHarness, errorOf, type Json, type SqlHarness } from "./sql-harness";

const U = {
  dad: "00000000-0000-4000-8000-000000000601",
  mum: "00000000-0000-4000-8000-000000000602",
  nanny: "00000000-0000-4000-8000-000000000603",
  other: "00000000-0000-4000-8000-000000000604"
};
type Who = keyof typeof U;
const NAMES: Record<Who, string> = { dad: "Roman", mum: "Anna", nanny: "Toria", other: "Ewa" };
const HOME = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const TZ = "Europe/Warsaw";
const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

let h: SqlHarness;
const pub = {} as Record<Who, string>;
let M = "";
const call = <T = Json>(who: Who, fn: string, args: unknown[] = []) => h.call<T>(U[who], fn, args);
const name = (uid: unknown) => (Object.keys(U) as Who[]).find((k) => U[k] === uid) ?? String(uid);
const rows = async (sql: string, params: unknown[] = []) => (await h.admin(sql, params)).rows as Json[];
const outbox = async () => (await rows("select kind, user_id, ride_id, params from public.push_outbox order by id")).map((r) => ({ ...r, kind: String(r.kind), params: r.params as Json, who: name(r.user_id) }));
const sent = async () => (await outbox()).map((r) => `${r.kind}>${r.who}`).sort();
const clearOutbox = () => h.admin("delete from public.push_outbox");
const report = (who: Who, week: string | null = null) => call<Json>(who, "siosia_report", [week, "family"]);
const due = async (who: Who) => (await report(who)).due as Json[];
const items = (who: Who, party: string) => call<Json[]>(who, "siosia_due_items", [party]);
/** A local wall-clock moment of the current week's Monday + days + hours, as SQL. */
const local = (days: number, hours: number) =>
  `((date_trunc('week', now() at time zone '${TZ}') + interval '${days} days' + interval '${hours} hours') at time zone '${TZ}')`;
const ms = async (sql: string) => Number((await rows(`select public.siosia_ms(${sql}) as t`))[0].t);

/** dad's accepted appointment with the nanny (3 h at 40/h = 120), then moved to start at `startSql` and done. */
async function doneAt(startSql: string): Promise<string> {
  const a = await call<Json>("dad", "siosia_request_service", ["childcare", pub.nanny, at(26 * 60), 180, HOME, "", null]);
  await call("nanny", "siosia_answer_appointment", [a.id, "accept"]);
  await h.admin(`update public.appointments set starts_at = ${startSql}, requested_at = now() - interval '60 days', status = 'done' where id = $1`, [a.id]);
  return String(a.id);
}
/** The nanny's ride with dad at the wheel (fare 18), completed at `endSql`. */
async function rideAt(endSql: string, paid = false): Promise<string> {
  const r = await h.admin(
    `insert into public.rides (rider_id, driver_id, status, pickup_lat, pickup_lng, pickup_label, dropoff_lat, dropoff_lng, dropoff_label,
                               est_km, est_min, fare, currency, accepted_at, started_at, ended_at, requested_at, paid)
     values ($1, $2, 'completed', 52.2297, 21.0122, 'Centrum', 52.2432, 21.0441, 'Praga', 3.4, 9, 18, 'PLN',
             ${endSql} - interval '20 minutes', ${endSql} - interval '10 minutes', ${endSql}, ${endSql} - interval '30 minutes', $3)
     returning id`,
    [U.nanny, U.dad, paid]
  );
  return String((r.rows[0] as Json).id);
}

/**
 * The scene of the engine twin, in this week's terms: everything between the two sides settled
 * first; then M−13 (Tue, 10:00) the nanny's ride (she owes the family 18), M−12 (Wed), M−4 (Thu) and
 * M+0 00:01 (this week) dad's appointments with her (120 each).
 */
async function scene() {
  for (const d of await due("nanny")) await call("nanny", "siosia_settle_up", [d.party]);
  await clearOutbox();
  const r0 = await rideAt(local(-13, 10));
  const a0 = await doneAt(local(-12, 13));
  const a1 = await doneAt(local(-4, 13));
  const a2 = await doneAt(`${local(0, 0)} + interval '1 minute'`);
  const party = String((await due("nanny"))[0].party);
  await clearOutbox();
  return { r0, a0, a1, a2, party };
}

beforeAll(async () => {
  h = await createHarness(Object.values(U));
  for (const k of Object.keys(U) as Who[]) {
    await h.onboard(U[k], NAMES[k], k === "dad");
    pub[k] = String((await call<Json>(k, "siosia_get_profile")).publicId);
    await call(k, "siosia_save_push", [`https://web.push.apple.com/${k}`, "p".repeat(40), "a".repeat(16)]);
  }
  await call("nanny", "siosia_set_offers", [["childcare"]]);
  await call("dad", "siosia_family_invite", [pub.mum]);
  await call("mum", "siosia_family_answer", [((await call<Json>("mum", "siosia_family")).incoming as Json[])[0].id, "join"]);
  const k = await call<Json>("dad", "siosia_propose_contract", [pub.nanny, "family", JSON.stringify([{ serviceId: "childcare", perHour: 40 }]), ""]);
  await call("nanny", "siosia_answer_contract", [k.id, "accept"]);
  M = String((await rows(`select to_char(date_trunc('week', now() at time zone '${TZ}')::date, 'YYYY-MM-DD') as m`))[0].m);
}, 60_000);

describe("2.16 settling a chosen period (FR-365–377, V107–V109)", () => {
  it("the ledger; a cut-off in the middle settles only the period, records it item by item; the rest stays due; item marks", async () => {
    const { r0, a0, a1, a2, party } = await scene();
    expect(await items("nanny", party)).toEqual([
      { kind: "ride", id: r0, at: await ms(`(select ended_at from public.rides where id = '${r0}')`), serviceId: null, amount: 18, tip: 0, direction: "out", week: addDays(M, -14), changed: false },
      { kind: "appointment", id: a0, at: await ms(local(-12, 13)), serviceId: "childcare", amount: 120, tip: 0, direction: "in", week: addDays(M, -14), changed: false },
      { kind: "appointment", id: a1, at: await ms(local(-4, 13)), serviceId: "childcare", amount: 120, tip: 0, direction: "in", week: addDays(M, -7), changed: false },
      { kind: "appointment", id: a2, at: expect.any(Number), serviceId: "childcare", amount: 120, tip: 0, direction: "in", week: M, changed: false }
    ]);
    expect((await items("mum", pub.nanny)).map((i) => i.direction)).toEqual(["in", "out", "out", "out"]);
    expect(await errorOf(items("mum", pub.dad))).toBe("forbidden");
    expect(await errorOf(items("mum", "nobody"))).toBe("not_found");
    expect(await items("other", pub.nanny)).toEqual([]);

    const sunday = addDays(M, -1);
    expect(await errorOf(call("nanny", "siosia_settle_up", [party, sunday, 223, 3]))).toBe("changed");
    expect(await errorOf(call("nanny", "siosia_settle_up", [party, sunday, 222, 4]))).toBe("changed");
    expect(await sent()).toEqual([]);
    expect(await errorOf(call("nanny", "siosia_settle_up", [party, sunday, 222, null]))).toBe("bad_input");
    expect(await errorOf(call("nanny", "siosia_settle_up", [party, sunday, "NaN", 3]))).toBe("bad_input");
    expect(await errorOf(call("nanny", "siosia_settle_up", [party, addDays(M, -30), null, null]))).toBe("illegal_transition");
    expect(await call("nanny", "siosia_settle_up", [party, sunday, 222, 3])).toEqual({ count: 3, net: 222, from: addDays(M, -13), to: sunday, rest: 120, restCount: 1 });
    expect(await sent()).toEqual(["pay_settled>dad", "pay_settled>mum"]);
    const params = (await outbox())[0].params;
    expect(params).toMatchObject({ sender: "Toria", total: 222, count: 3, status: "received", party: pub.nanny, periodFrom: addDays(M, -13), periodTo: sunday, rest: 120, restCount: 1, restWeek: true });
    expect(pushText("pay_settled", params as never, "en", TZ).body).toMatch(/^Toria marked .+ as received: 222\.00 PLN \(3 items\)\. 120\.00 PLN from this week is still open\. Tap to add a comment\.$/);
    expect(pushUrl("pay_settled", params as never)).toBe(`./?open=report&settle=${pub.nanny}`);
    expect(await due("nanny")).toEqual([expect.objectContaining({ net: 120, count: 1 })]);
    expect(await due("dad")).toEqual([expect.objectContaining({ net: -120, count: 1 })]);
    const s = (await rows("select id, period_from::text pf, period_to::text pt, amount_in, amount_out, amount, item_count from public.settlements where kind = 'settle' order by created_at desc limit 1"))[0];
    expect(s).toMatchObject({ pf: addDays(M, -13), pt: sunday, item_count: 3 });
    expect([Number(s.amount_in), Number(s.amount_out), Number(s.amount)]).toEqual([240, 18, 222]);
    expect((await rows("select amount from public.settlement_items where settlement_id = $1 order by amount", [s.id])).map((r) => Number(r.amount))).toEqual([-18, 120, 120]);
    const theirs = ((await report("dad")).settlements as Json[])[0];
    expect(theirs).toMatchObject({ mine: false, direction: "out", amount: 222, count: 3, periodFrom: addDays(M, -13), periodTo: sunday });
    expect(theirs.items).toEqual([
      { kind: "ride", id: r0, at: expect.any(Number), serviceId: null, amount: 18, direction: "in" },
      { kind: "appointment", id: a0, at: expect.any(Number), serviceId: "childcare", amount: 120, direction: "out" },
      { kind: "appointment", id: a1, at: expect.any(Number), serviceId: "childcare", amount: 120, direction: "out" }
    ]);
    expect((((await report("nanny")).settlements as Json[])[0].items as Json[]).map((i) => i.direction)).toEqual(["out", "in", "in"]);
    expect((await call<Json>("mum", "siosia_get_appointment", [a1])).pay).toEqual({ due: false, settledAt: expect.any(Number) });
    expect((await call<Json>("nanny", "siosia_get_appointment", [a2])).pay).toEqual({ due: true, settledAt: null });
    expect((await call<Json>("dad", "siosia_get_ride", [r0])).pay).toEqual({ due: false, settledAt: expect.any(Number) });
  }, 60_000);

  it("a remainder on an older settled item is swept in by a later period, as a row of its own; the week marks include it", async () => {
    const { a1, a2, party } = await scene();
    await call("nanny", "siosia_settle_up", [party, addDays(M, -1), null, null]);
    await h.admin("update public.appointments set tip = 10, tip_by = $2, tip_at = now() where id = $1", [a1, U.mum]); // a tip after its dobry Pancio
    expect(await items("nanny", party)).toEqual([
      expect.objectContaining({ id: a1, amount: 10, tip: 10, week: addDays(M, -7), changed: true }),
      expect.objectContaining({ id: a2, amount: 120, changed: false })
    ]);
    expect((await call<Json>("dad", "siosia_get_appointment", [a1])).pay).toEqual({ due: true, settledAt: expect.any(Number) });
    const week = await report("dad", addDays(M, -7));
    // (the line also counts the earlier scenes' settled appointments of that week: only 10 of it is due)
    expect(((week.spent as Json).services as Json[])[0]).toMatchObject({ who: "Toria", due: 10 });
    expect(week.weekDue).toEqual([expect.objectContaining({ party: pub.nanny, who: "Toria", net: -10, count: 1 })]);
    expect(await call("nanny", "siosia_settle_up", [party, addDays(M, -1), 10, 1])).toEqual({ count: 1, net: 10, from: addDays(M, -4), to: addDays(M, -1), rest: 120, restCount: 1 });
    expect((await rows("select amount from public.settlement_items where appointment_id = $1 order by id", [a1])).map((r) => Number(r.amount))).toEqual([120, 10]);
    expect((await items("nanny", party)).map((i) => i.id)).toEqual([a2]);
  }, 60_000);

  it("the period's net may point the other way from the total: received / paid / even is the period's", async () => {
    const { party } = await scene();
    const day = addDays(M, -13);
    expect(await call("nanny", "siosia_settle_up", [party, day, null, null])).toEqual({ count: 1, net: -18, from: day, to: day, rest: 360, restCount: 3 });
    const params = (await outbox())[0].params;
    expect(params).toMatchObject({ status: "paid", total: 18, rest: 360, restCount: 3, restWeek: false });
    expect(pushText("pay_settled", params as never, "en", TZ).body).toMatch(/^Toria marked \d+ \w+ as paid: 18\.00 PLN \(1 item\)\. 360\.00 PLN after \d+ \w+ is still open\. Tap to add a comment\.$/);
    expect(((await report("dad")).settlements as Json[])[0]).toMatchObject({ direction: "in", amount: 18 });
    expect((await due("nanny"))[0]).toMatchObject({ net: 360, count: 3 });
  }, 60_000);

  it("an unsettled appointment moved across the date falls on the side its new date says", async () => {
    const { a1, a2, party } = await scene();
    await h.admin(`update public.appointments set starts_at = ${local(0, 0)} + interval '2 minutes' where id = $1`, [a1]);
    expect(await call("nanny", "siosia_settle_up", [party, addDays(M, -1), 102, 2])).toMatchObject({ count: 2, rest: 240, restCount: 2 });
    expect((await items("nanny", party)).map((i) => [i.id, i.week])).toEqual([
      [a2, M],
      [a1, M]
    ]);
  }, 60_000);

  it("the one- and three-argument calls answer as before 2.16; each named-argument set picks exactly one function (PostgREST)", async () => {
    const { party } = await scene();
    expect(await call("nanny", "siosia_settle_up", [party, 342, 4])).toEqual({ count: 4, net: 342 });
    const s = (await rows("select period_from::text pf, period_to from public.settlements where kind = 'settle' order by created_at desc limit 1"))[0];
    expect(s).toEqual({ pf: addDays(M, -13), period_to: null });
    expect((await outbox())[0].params).toMatchObject({ periodFrom: addDays(M, -13), periodTo: expect.any(String) });
    // PostgREST calls with named arguments: the three sets resolve, each to its own signature
    const named = (sql: string, params: unknown[]) => h.as<Json>(U.nanny, `select public.siosia_settle_up(${sql})`, params);
    await doneAt(`${local(0, 0)} + interval '3 minutes'`);
    expect(await named("p_party => $1", [party])).toEqual({ ok: { count: 1, net: 120 } });
    await doneAt(`${local(0, 0)} + interval '4 minutes'`);
    expect(await named("p_party => $1, p_expect_net => $2, p_expect_count => $3", [party, 120, 1])).toEqual({ ok: { count: 1, net: 120 } });
    await doneAt(`${local(0, 0)} + interval '5 minutes'`);
    expect(await named("p_party => $1, p_until => $2, p_expect_net => $3, p_expect_count => $4", [party, null, null, null])).toEqual({
      ok: { count: 1, net: 120, from: M, to: null, rest: 0, restCount: 0 }
    });
    const fns = (await rows("select pg_get_function_identity_arguments(p.oid) a from pg_proc p where p.proname = 'siosia_settle_up' order by 1")).map((r) => r.a);
    expect(fns).toEqual(["p_party text", "p_party text, p_expect_net numeric, p_expect_count integer", "p_party text, p_until date, p_expect_net numeric, p_expect_count integer"]);
    // no defaults anywhere: a default would let two signatures match one set of names
    expect((await rows("select count(*)::int n from pg_proc where proname in ('siosia_settle_up', 'siosia_remind_payment') and pronargdefaults > 0"))[0].n).toBe(0);
  }, 60_000);

  it("reminders name their period; one per pair and 12 hours, whatever the period", async () => {
    const { party } = await scene();
    await h.admin("delete from public.settlements where kind = 'remind'");
    expect(await errorOf(call("nanny", "siosia_remind_payment", [party, addDays(M, -13)]))).toBe("illegal_transition");
    expect(await call("nanny", "siosia_remind_payment", [party, addDays(M, -1)])).toEqual({ net: 222 });
    expect(await sent()).toEqual(["pay_remind>dad", "pay_remind>mum"]);
    const params = (await outbox())[0].params;
    expect(params).toMatchObject({ since: addDays(M, -13), periodFrom: addDays(M, -13), periodTo: addDays(M, -1), party: pub.nanny, total: 222 });
    expect(pushText("pay_remind", params as never, "en", TZ).body).toMatch(/^222\.00 PLN to pay for .+\. Once paid, tap “dobry Pancio” in Settle up\.$/);
    expect((await rows("select period_from::text pf, period_to::text pt from public.settlements where kind = 'remind'"))[0]).toEqual({ pf: addDays(M, -13), pt: addDays(M, -1) });
    expect(await errorOf(call("nanny", "siosia_remind_payment", [party]))).toBe("rate_limited");
    await h.admin("update public.settlements set created_at = now() - interval '13 hours' where kind = 'remind'");
    await clearOutbox();
    expect(await call("nanny", "siosia_remind_payment", [party])).toEqual({ net: 342 });
    expect((await outbox())[0].params.periodTo).toBeUndefined();
  }, 60_000);

  it("the weekly report: the week per other side, tips included (PAY-3)", async () => {
    const { a2 } = await scene();
    await h.admin("update public.appointments set tip = 15 where id = $1", [a2]);
    const week = await report("nanny");
    expect(week.weekDue).toEqual([expect.objectContaining({ who: "Roman, Anna", theyOwe: { services: 135, rides: 0 }, weOwe: { services: 0, rides: 0 }, net: 135, count: 1 })]);
    expect(((week.earned as Json).services as Json[])[0]).toMatchObject({ who: "Roman", due: 135 });
    const old = await report("nanny", addDays(M, -14));
    expect(old.weekDue).toEqual([expect.objectContaining({ net: 102, count: 2 })]);
    expect(((old.spent as Json).rides as Json).due).toBe(18);
  }, 60_000);

  it("unpaid items stay due past 52 weeks and the retention keeps them until settled (PAY-11)", async () => {
    const { a0, r0, party } = await scene();
    await h.admin("update public.appointments set starts_at = now() - interval '400 days' where id = $1", [a0]);
    await h.admin("update public.rides set ended_at = now() - interval '400 days' + interval '1 hour', requested_at = now() - interval '401 days' where id = $1", [r0]);
    expect((await due("nanny"))[0]).toMatchObject({ count: 4, since: await ms(`(select starts_at from public.appointments where id = '${a0}')`) });
    await h.admin("select public.siosia_retention()");
    expect((await rows("select count(*)::int n from public.appointments where id = $1", [a0]))[0].n).toBe(1);
    expect((await rows("select count(*)::int n from public.rides where id = $1", [r0]))[0].n).toBe(1);
    await call("nanny", "siosia_settle_up", [party]);
    await h.admin("select public.siosia_retention()");
    expect((await rows("select count(*)::int n from public.appointments where id = $1", [a0]))[0].n).toBe(0);
    expect((await rows("select count(*)::int n from public.rides where id = $1", [r0]))[0].n).toBe(0);
    // its settled row stays; the settlement lists it without a date
    expect((await rows("select count(*)::int n from public.settlement_items where appointment_id = $1", [a0]))[0].n).toBe(1);
    const listed = (((await report("dad")).settlements as Json[])[0].items as Json[]).find((i) => i.id === a0)!;
    expect(listed).toMatchObject({ at: null, serviceId: null, amount: 120 });
  }, 60_000);
});

describe("2.16 the rider's Mark as paid tells the driver and can be taken back for 24 h (FR-372, PAY-5)", () => {
  it("paid → the driver hears it; the rider takes it back within 24 h → due again; never the driver; not twice", async () => {
    for (const d of await due("nanny")) await call("nanny", "siosia_settle_up", [d.party]);
    const r = await rideAt("now() - interval '10 minutes'");
    await clearOutbox();
    expect(await errorOf(call("nanny", "siosia_unmark_paid", [r]))).toBe("illegal_transition");
    await call("nanny", "siosia_mark_paid", [r]);
    expect(await sent()).toEqual(["ride_paid>dad"]);
    const push = (await outbox())[0];
    expect((push as Json).ride_id).toBe(r);
    expect(push.params).toMatchObject({ sender: "Toria", total: 18, currency: "PLN", pickup: "Centrum" });
    expect(pushText("ride_paid", push.params as never, "en", TZ).body).toBe("18.00 PLN for the ride from Centrum. Not received? Ask them in the ride's chat.");
    expect(((await call<Json>("dad", "siosia_notifications")).items as Json[]).some((n) => n.kind === "ride_paid" && n.rideId === r)).toBe(true);
    await clearOutbox();
    await call("nanny", "siosia_mark_paid", [r]);
    expect(await sent()).toEqual([]);
    expect(await call<Json>("nanny", "siosia_get_ride", [r])).toMatchObject({ paid: true, paidAt: expect.any(Number) });
    expect((await items("nanny", pub.dad)).some((i) => i.id === r)).toBe(false);
    expect(await errorOf(call("dad", "siosia_unmark_paid", [r]))).toBe("forbidden");
    expect(await errorOf(call("other", "siosia_unmark_paid", [r]))).toBe("not_found");
    await call("nanny", "siosia_unmark_paid", [r]);
    expect(await sent()).toEqual(["ride_unpaid>dad"]);
    const ride = await call<Json>("nanny", "siosia_get_ride", [r]);
    expect(ride.paid).toBe(false);
    expect(ride.paidAt).toBeUndefined();
    expect((await items("nanny", pub.dad)).some((i) => i.id === r)).toBe(true);
    expect(await errorOf(call("nanny", "siosia_unmark_paid", [r]))).toBe("illegal_transition");
    // paid again — review of 2.16: taken back once already, so no second undo
    await clearOutbox();
    await call("nanny", "siosia_mark_paid", [r]);
    expect(await sent()).toEqual(["ride_paid>dad"]);
    expect(await call<Json>("nanny", "siosia_get_ride", [r])).toMatchObject({ paid: true, paidUndone: true });
    expect(await errorOf(call("nanny", "siosia_unmark_paid", [r]))).toBe("illegal_transition");
    await h.admin("update public.rides set paid_at = now() - interval '24 hours' where id = $1", [r]);
    expect(await errorOf(call("nanny", "siosia_unmark_paid", [r]))).toBe("window_closed");
  }, 60_000);

  it("review of 2.16: no taking back once the ride can no longer be marked paid (24 h from its end)", async () => {
    const r = await rideAt("now() - interval '23 hours'");
    await call("nanny", "siosia_mark_paid", [r]);
    await h.admin("update public.rides set ended_at = now() - interval '25 hours', paid_at = now() - interval '1 hour' where id = $1", [r]);
    await clearOutbox();
    expect(await errorOf(call("nanny", "siosia_unmark_paid", [r]))).toBe("window_closed");
    expect(await errorOf(call("nanny", "siosia_mark_paid", [r]))).toBe("window_closed");
    expect((await call<Json>("nanny", "siosia_get_ride", [r])).paid).toBe(true);
    expect(await sent()).toEqual([]);
  }, 60_000);
});

describe("2.16 one rounding rule (PAY-13, V112)", () => {
  it("10.70/h × 45 min is 8.03 on the server — as the engine now has it", async () => {
    expect(Number((await rows("select round(10.70 * 45 / 60.0, 2) as v"))[0].v)).toBe(8.03);
    const k = await call<Json>("other", "siosia_propose_contract", [pub.nanny, "family", JSON.stringify([{ serviceId: "childcare", perHour: 10.7 }]), ""]);
    await call("nanny", "siosia_answer_contract", [k.id, "accept"]);
    const a = await call<Json>("other", "siosia_request_service", ["childcare", pub.nanny, at(26 * 60), 90, HOME, "", null]);
    expect(Number(a.price)).toBe(16.05);
    await call("nanny", "siosia_answer_appointment", [a.id, "accept"]);
    await h.admin("update public.appointments set starts_at = now() - interval '100 minutes' where id = $1", [a.id]);
    await h.admin("select public.siosia_sweep()");
    expect(((await call<Json>("nanny", "siosia_set_actual", [a.id, 45])).cost as Json)).toMatchObject({ minutes: 45, rate: 10.7, total: 8.03 });
  }, 60_000);
});
