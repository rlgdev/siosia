// @vitest-environment node
// Siosia 2.16 part 2 against the REAL SQL migration in PGlite: settlements follow a side whose key
// changes (PAY-8), joining / leaving a family previewed and the other side of an ended contract told
// (PAY-7, FAM-2), "Apply to past appointments" previewed and listed (PAY-9, CH-15), work inside the
// family apart in the Family report (PAY-10), kids let go of a request declined, withdrawn or expired
// and the one-time cleanup (SEC-4) (FR-374–381, V114–V120). Same cases as
// tests/unit/family-settle.test.ts (V19); a fresh database for every case.

import { beforeEach, describe, expect, it } from "vitest";
import { pushText, pushUrl } from "../../supabase/functions/_shared/push-text";
import { createHarness, errorOf, MIGRATION, type Json, type SqlHarness } from "./sql-harness";

const U = {
  dad: "00000000-0000-4000-8000-000000000701",
  mum: "00000000-0000-4000-8000-000000000702",
  nanny: "00000000-0000-4000-8000-000000000703",
  other: "00000000-0000-4000-8000-000000000704",
  solo: "00000000-0000-4000-8000-000000000705"
};
type Who = keyof typeof U;
const NAMES: Record<Who, string> = { dad: "Roman", mum: "Anna", nanny: "Toria", other: "Ewa", solo: "Ola" };
const HOME = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const TZ = "Europe/Warsaw";
const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const RATE = (perHour: number) => JSON.stringify([{ serviceId: "childcare", perHour }]);

let h: SqlHarness;
let pub = {} as Record<Who, string>;
let slot = 0;
const call = <T = Json>(who: Who, fn: string, args: unknown[] = []) => h.call<T>(U[who], fn, args);
const code = (p: Promise<unknown>) => errorOf(p);
const name = (uid: unknown) => (Object.keys(U) as Who[]).find((k) => U[k] === uid) ?? String(uid);
const rows = async (sql: string, params: unknown[] = []) => (await h.admin(sql, params)).rows as Json[];
const outbox = async () =>
  (await rows("select kind, user_id, params from public.push_outbox order by id")).map((r) => ({ kind: String(r.kind), who: name(r.user_id), params: r.params as Json }));
const sentOf = async (kind: string) => (await outbox()).filter((r) => r.kind === kind).map((r) => `${r.kind}>${r.who}`).sort();
const paramsOf = async (kind: string) => (await outbox()).filter((r) => r.kind === kind).map((r) => r.params);
const clearOutbox = () => h.admin("delete from public.push_outbox");
const family = (who: Who) => call<Json>(who, "siosia_family");
const invite = (from: Who, to: Who) => call<Json>(from, "siosia_family_invite", [pub[to]]);
const join = async (who: Who) => call<Json>(who, "siosia_family_answer", [((await family(who)).incoming as Json[])[0].id, "join"]);
const propose = (who: Who, to: Who, as: "family" | "provider", perHour: number) => call<Json>(who, "siosia_propose_contract", [pub[to], as, RATE(perHour), ""]);
const accept = (who: Who, id: unknown) => call<Json>(who, "siosia_answer_contract", [id, "accept"]);
const contracts = (who: Who) => call<Json[]>(who, "siosia_contracts");
const report = (who: Who, week: string | null = null, scope = "family") => call<Json>(who, "siosia_report", [week, scope]);
const settlements = async (who: Who) => (await report(who)).settlements as Json[];
const parties = async () => (await rows("select to_party from public.settlements order by created_at, id")).map((r) => String(r.to_party));
const fid = async (who: Who) => String((await family(who)).id);
const daysAgo = async (n: number) => String((await rows(`select to_char((now() at time zone '${TZ}')::date - ${n}, 'YYYY-MM-DD') d`))[0].d);
const ms = async (sql: string) => Number((await rows(`select public.siosia_ms(${sql}) as t`))[0].t);

/** A request a day ahead (3 h, each on its own slot). */
const request = (client: Who, provider: Who, kids: unknown = null, repeat: unknown = null) =>
  call<Json>(client, "siosia_request_service", ["childcare", pub[provider], at(26 * 60 + 240 * slot++), 180, HOME, "", repeat, kids]);
/** Requested, accepted, then (by hand) done at `startSql`; a custom price when given. */
async function done(client: Who, provider: Who, o: { price?: number; startSql?: string; service?: string } = {}): Promise<string> {
  const a = o.service
    ? await call<Json>(client, "siosia_request_service", [o.service, pub[provider], at(26 * 60 + 240 * slot++), 180, HOME, "", null])
    : await request(client, provider);
  await call(provider, "siosia_answer_appointment", [a.id, "accept"]);
  const start = o.startSql ?? `now() - interval '1 day' - interval '${slot} hours'`;
  await h.admin(
    `update public.appointments set starts_at = ${start}, requested_at = now() - interval '60 days', status = 'done'
            ${o.price !== undefined ? ", price = $2, price_custom = true, rate = null, contract_id = null" : ""}
      where id = $1`,
    o.price !== undefined ? [a.id, o.price] : [a.id]
  );
  return String(a.id);
}

beforeEach(async () => {
  h = await createHarness(Object.values(U));
  pub = {} as Record<Who, string>;
  slot = 0;
  for (const k of Object.keys(U) as Who[]) {
    await h.onboard(U[k], NAMES[k]);
    pub[k] = String((await call<Json>(k, "siosia_get_profile")).publicId);
    await call(k, "siosia_save_push", [`https://web.push.apple.com/${k}`, "p".repeat(40), "a".repeat(16)]);
  }
  await call("nanny", "siosia_set_offers", [["childcare"]]);
  await call("mum", "siosia_set_offers", [["learning"]]);
  await clearOutbox();
}, 60_000);

describe("settlements follow a side whose key changes (FR-374, PAY-8)", () => {
  it("a person who gets a family keeps their dobry Pancio, the right to comment and the reminder limit; leaving a family of one brings them back", async () => {
    await done("other", "nanny", { price: 100 });
    expect(await call("nanny", "siosia_settle_up", [pub.other])).toEqual({ count: 1, net: 100 });
    await done("other", "nanny", { price: 50 });
    await call("nanny", "siosia_remind_payment", [pub.other]);
    expect(await settlements("other")).toEqual([expect.objectContaining({ mine: false, canComment: true, amount: 100 })]);
    const c = await propose("nanny", "other", "provider", 40);
    const f = await fid("other");
    expect(await parties()).toEqual([`f:${f}`, `f:${f}`]);
    expect(await settlements("other")).toEqual([expect.objectContaining({ mine: false, canComment: true, amount: 100 })]);
    expect(await settlements("nanny")).toEqual([expect.objectContaining({ mine: true, canComment: false })]);
    expect(await code(call("nanny", "siosia_remind_payment", [pub.other]))).toBe("rate_limited");
    const s = (await settlements("other"))[0];
    expect(((await call<Json>("other", "siosia_comment_settlement", [s.id, "Thanks!"])).comment as Json).text).toBe("Thanks!");
    expect(await sentOf("pay_comment")).toEqual(["pay_comment>nanny"]);
    await clearOutbox();
    await call("other", "siosia_family_leave");
    expect(await parties()).toEqual([`p:${U.other}`, `p:${U.other}`]);
    expect(await settlements("other")).toEqual([expect.objectContaining({ comment: expect.objectContaining({ text: "Thanks!" }) })]);
    expect((await contracts("nanny")).find((x) => x.id === c.id)?.status).toBe("withdrawn");
    expect(await sentOf("contract_closed")).toEqual(["contract_closed>nanny"]);
    expect((await paramsOf("contract_closed"))[0]).toMatchObject({ sender: "Ewa", reason: "left", proposal: true });
  }, 60_000);

  it("the migration, once, files what a person had before 2.16 under the family they are in now", async () => {
    await done("other", "nanny", { price: 100 });
    await call("nanny", "siosia_settle_up", [pub.other]);
    await propose("nanny", "other", "provider", 40);
    // as it was before 2.16: the row kept the person's key although Ewa has a family
    await h.admin("update public.settlements set to_party = $1", [`p:${U.other}`]);
    expect(await settlements("other")).toEqual([]);
    await h.db.exec(MIGRATION);
    expect(await parties()).toEqual([`f:${await fid("other")}`]);
    expect(await settlements("other")).toHaveLength(1);
    await h.db.exec(MIGRATION);
    expect(await parties()).toEqual([`f:${await fid("other")}`]);
  }, 60_000);

  it("joining a family takes the history along; leaving a family others stay in leaves it with them", async () => {
    await done("other", "nanny", { price: 100 });
    await call("nanny", "siosia_settle_up", [pub.other]);
    await invite("dad", "other");
    await join("other");
    const f = await fid("dad");
    expect(await parties()).toEqual([`f:${f}`]);
    expect(await settlements("other")).toHaveLength(1);
    expect(await settlements("dad")).toEqual([expect.objectContaining({ canComment: true, amount: 100 })]);
    await invite("dad", "mum");
    await join("mum");
    await call("other", "siosia_family_leave");
    expect(await parties()).toEqual([`f:${f}`]);
    expect(await settlements("other")).toEqual([]);
    expect(await settlements("mum")).toHaveLength(1);
  }, 60_000);
});

describe("review of 2.16: a settlement between two sides that became one (PAY-8)", () => {
  it("the nanny joins the family she settled with: Recent settlements shows no settlement of the family with itself, nobody may answer it", async () => {
    await invite("dad", "mum");
    await join("mum");
    await done("dad", "nanny", { price: 100 });
    await call("nanny", "siosia_settle_up", [pub.dad]);
    const [s] = await settlements("dad");
    expect(s).toMatchObject({ mine: false, canComment: true, amount: 100 });
    await invite("dad", "nanny");
    await join("nanny");
    const f = await fid("dad");
    expect(await rows("select from_party, to_party from public.settlements")).toEqual([{ from_party: `f:${f}`, to_party: `f:${f}` }]);
    expect(await settlements("dad")).toEqual([]);
    expect(await settlements("nanny")).toEqual([]);
    expect(await code(call("dad", "siosia_comment_settlement", [s.id, "ok"]))).toBe("not_found");
  }, 60_000);
});

describe("joining / leaving a family says first what it means (FR-375, PAY-7, FAM-2)", () => {
  it("joining a family I am owed by and have a contract with: the preview names both; joining ends the contract and tells the family", async () => {
    await done("other", "nanny", { price: 100 });
    const c = await propose("other", "nanny", "family", 40);
    await accept("nanny", c.id);
    await invite("other", "nanny");
    const id = ((await family("nanny")).incoming as Json[])[0].id;
    expect(await call("nanny", "siosia_family_preview", [id])).toEqual({
      action: "join",
      family: ["Ewa"],
      due: { net: 100, count: 1 },
      ends: [{ id: c.id, with: "Ewa", status: "active" }],
      currency: "PLN"
    });
    expect(await call("other", "siosia_family_preview", [null])).toEqual({ action: "leave", family: ["Ewa"], due: null, ends: [{ id: c.id, with: "Toria", status: "active" }], currency: "PLN" });
    await clearOutbox();
    await join("nanny");
    expect((await contracts("other")).find((x) => x.id === c.id)?.status).toBe("ended");
    expect(await sentOf("contract_closed")).toEqual(["contract_closed>other"]);
    const p = (await paramsOf("contract_closed"))[0];
    expect(p).toMatchObject({ sender: "Toria", reason: "joined_you", family: "Ewa" });
    expect(pushText("contract_closed", p as never, "en", TZ).title).toBe("Your contract with Toria ended");
    expect(pushUrl("contract_closed", p as never)).toBe("./?open=family");
    expect((await report("other")).due).toEqual([]);
    expect(await code(call("nanny", "siosia_family_preview", [id]))).toBe("illegal_transition");
    expect(await code(call("nanny", "siosia_family_preview", ["00000000-0000-4000-8000-00000000dead"]))).toBe("not_found");
  }, 60_000);

  it("a family of one's contract with a provider the new family has one with ends (the provider told); the last one out ends the rest (told)", async () => {
    await invite("dad", "mum");
    await join("mum");
    await accept("nanny", (await propose("dad", "nanny", "family", 40)).id);
    const mine = await propose("other", "nanny", "family", 35);
    await accept("nanny", mine.id);
    await invite("dad", "other");
    const id = ((await family("other")).incoming as Json[])[0].id;
    expect(await call("other", "siosia_family_preview", [id])).toMatchObject({ family: ["Roman", "Anna"], due: null, ends: [{ id: mine.id, with: "Toria", status: "active" }] });
    await clearOutbox();
    await join("other");
    expect(await sentOf("contract_closed")).toEqual(["contract_closed>nanny"]);
    expect((await paramsOf("contract_closed"))[0]).toMatchObject({ sender: "Ewa", reason: "joined", family: "Roman, Anna" });
    expect((await contracts("dad")).filter((x) => x.status === "active")).toHaveLength(1);
    expect(await call("mum", "siosia_family_preview", [null])).toMatchObject({ action: "leave", ends: [] });
    const k = await propose("solo", "nanny", "family", 30);
    await accept("nanny", k.id);
    expect(((await call<Json>("solo", "siosia_family_preview", [null])).ends as Json[])).toEqual([{ id: k.id, with: "Toria", status: "active" }]);
    await clearOutbox();
    await call("solo", "siosia_family_leave");
    expect(await sentOf("contract_closed")).toEqual(["contract_closed>nanny"]);
    expect((await paramsOf("contract_closed"))[0]).toEqual({ sender: "Ola", reason: "left" });
    expect(await code(call("solo", "siosia_family_preview", [null]))).toBe("not_found");
  }, 60_000);

  it("review of 2.16: leaving a family others stay in says what the work inside it turns into — as To settle then has it", async () => {
    await invite("dad", "mum");
    await join("mum");
    const a = await done("dad", "mum", { service: "learning", price: 50 }); // inside the family: never owed
    await done("dad", "nanny", { price: 100 }); // with someone else: not part of it
    expect(((await report("mum")).due as Json[]).map((l) => l.party)).toEqual([pub.nanny]);
    expect(await call("mum", "siosia_family_preview", [null])).toEqual({ action: "leave", family: ["Roman", "Anna"], due: { net: 50, count: 1 }, ends: [], currency: "PLN" });
    expect((await call<Json>("dad", "siosia_family_preview", [null])).due).toEqual({ net: -50, count: 1 });
    await call("mum", "siosia_family_leave");
    expect((await report("mum")).due).toEqual([expect.objectContaining({ party: pub.dad, net: 50, count: 1 })]);
    expect(((await call<Json[]>("mum", "siosia_due_items", [pub.dad])) as Json[]).map((i) => i.id)).toEqual([a]);
  }, 60_000);
});

describe("Apply to past appointments, previewed and listed (FR-376, FR-377, PAY-9, CH-15)", () => {
  it("the preview counts, sums the difference and the settled ones; applying keeps what changed on the contract and its notification opens it", async () => {
    const c1 = await propose("dad", "nanny", "family", 30);
    await accept("nanny", c1.id);
    const a1 = await done("dad", "nanny", { startSql: "now() - interval '3 days'" });
    const a2 = await done("dad", "nanny", { startSql: "now() - interval '2 days'" });
    await call("nanny", "siosia_settle_up", [pub.dad]);
    const a3 = await done("dad", "nanny", { startSql: "now() - interval '1 day'" });
    const c2 = await propose("dad", "nanny", "family", 40);
    await accept("nanny", c2.id);
    const from = await daysAgo(5);
    expect(await call("dad", "siosia_contract_preview", [c2.id, from])).toEqual({ count: 3, diff: 90, settled: 2, currency: "PLN" });
    expect(await code(call("dad", "siosia_contract_preview", [c2.id, "2999-01-01"]))).toBe("bad_input");
    expect(await code(call("dad", "siosia_contract_preview", [c1.id, from]))).toBe("illegal_transition");
    expect(await code(call("other", "siosia_contract_preview", [c2.id, from]))).toBe("not_found");
    expect((await contracts("dad")).find((x) => x.id === c2.id)?.applied).toBeNull();
    await clearOutbox();
    expect(await call("dad", "siosia_contract_apply_past", [c2.id, from])).toEqual({ count: 3 });
    expect(await sentOf("contract_applied")).toEqual(["contract_applied>nanny"]);
    const p = (await paramsOf("contract_applied"))[0];
    expect(p).toMatchObject({ sender: "Roman", count: 3, since: from, contract: c2.id });
    expect(pushUrl("contract_applied", p as never)).toBe(`./?open=family&contract=${c2.id}`);
    const starts = await Promise.all([a1, a2, a3].map((a) => ms(`(select starts_at from public.appointments where id = '${a}')`)));
    expect((await contracts("nanny")).find((x) => x.id === c2.id)?.applied).toEqual({
      at: expect.any(Number),
      from,
      by: "Roman",
      items: [a1, a2, a3].map((a, i) => ({ id: a, startsAt: starts[i], serviceId: "childcare", before: 90, after: 120 }))
    });
    expect((await call<Json[]>("nanny", "siosia_due_items", [pub.dad])).map((i) => [i.id, i.amount, i.changed])).toEqual([
      [a1, 30, true],
      [a2, 30, true],
      [a3, 120, false]
    ]);
    await clearOutbox();
    expect(((await call<Json>("dad", "siosia_contract_preview", [c2.id, from])).count)).toBe(0);
    expect(await call("nanny", "siosia_contract_apply_past", [c2.id, from])).toEqual({ count: 0 });
    expect(await sentOf("contract_applied")).toEqual([]);
    expect(((await contracts("dad")).find((x) => x.id === c2.id)?.applied as Json).by).toBe("Roman");
  }, 60_000);
});

describe("the Family report shows work inside the family apart (FR-378, PAY-10)", () => {
  it("neither spent nor earned in the Family scope, a line of its own; Me still counts it", async () => {
    await invite("dad", "mum");
    await join("mum");
    // last week's Monday, 10:00 and 14:00 local (always behind us)
    const monday = String((await rows(`select to_char(date_trunc('week', now() at time zone '${TZ}')::date - 7, 'YYYY-MM-DD') d`))[0].d);
    const local = (hours: number) => `(('${monday}'::date + interval '${hours} hours') at time zone '${TZ}')`;
    const a = await done("dad", "mum", { price: 50, service: "learning", startSql: local(10) });
    await done("dad", "nanny", { price: 100, startSql: local(14) });
    await h.admin("update public.appointments set tip = 5, tip_by = $2 where id = $1", [a, U.dad]);
    const fam = await report("dad", monday, "family");
    expect(fam).toMatchObject({ scope: "family", spent: { total: 100 }, earned: { total: 0 }, net: -100, inside: { count: 1, total: 55 } });
    expect(fam.members).toEqual([
      { nickname: "Roman", spent: 155, earned: 0 },
      { nickname: "Anna", spent: 0, earned: 55 }
    ]);
    expect(await report("dad", monday, "me")).toMatchObject({ scope: "me", spent: { total: 155 }, inside: null });
  }, 60_000);
});

describe("kids let go of a request declined, withdrawn or expired (FR-379, SEC-4)", () => {
  it("declined, withdrawn, expired, a series declined: no kids; accepted then cancelled: kept; the cleanup of older rows", async () => {
    const z = await call<Json>("dad", "siosia_add_kid", [{ name: "Zosia", bornYear: 2018, note: "" }]);
    const kids = [z.id];
    const kidsOf = async (who: Who, id: unknown) => Number((await call<Json>(who, "siosia_get_appointment", [id])).kidCount);
    const declined = await request("dad", "nanny", kids);
    expect(await kidsOf("nanny", declined.id)).toBe(1);
    await call("nanny", "siosia_answer_appointment", [declined.id, "decline"]);
    expect(await kidsOf("dad", declined.id)).toBe(0);
    expect((await call<Json>("nanny", "siosia_get_appointment", [declined.id])).kids).toEqual([]);
    const withdrawn = await request("dad", "nanny", kids);
    await call("dad", "siosia_cancel_appointment", [withdrawn.id, null, "one"]);
    expect(await kidsOf("dad", withdrawn.id)).toBe(0);
    const kept = await request("dad", "nanny", kids);
    await call("nanny", "siosia_answer_appointment", [kept.id, "accept"]);
    await call("dad", "siosia_cancel_appointment", [kept.id, null, "one"]);
    expect(await kidsOf("nanny", kept.id)).toBe(1);
    const series = await request("dad", "nanny", kids, { every: 1, count: 3 });
    await call("nanny", "siosia_answer_appointment", [series.id, "decline"]);
    expect((await rows("select count(*)::int n from public.appointment_kids ak join public.appointments a on a.id = ak.appointment_id where a.series_id = $1", [(series.series as Json).id]))[0].n).toBe(0);
    const expired = await request("dad", "nanny", kids);
    await h.admin("update public.appointments set starts_at = now() - interval '1 minute', requested_at = now() - interval '1 day' where id = $1", [expired.id]);
    await h.admin("select public.siosia_sweep()");
    expect(await call("dad", "siosia_get_appointment", [expired.id])).toMatchObject({ status: "expired", kidCount: 0 });
    // rows left from before 2.16: the migration's one-time cleanup lets them go (the accepted one stays)
    await h.admin("alter table public.appointments disable trigger siosia_appointments_kids");
    const old = await request("dad", "nanny", kids);
    await h.admin("update public.appointments set status = 'declined' where id = $1", [old.id]);
    await h.admin("alter table public.appointments enable trigger siosia_appointments_kids");
    expect(await kidsOf("dad", old.id)).toBe(1);
    await h.db.exec(MIGRATION);
    expect(await kidsOf("dad", old.id)).toBe(0);
    expect(await kidsOf("nanny", kept.id)).toBe(1);
  }, 60_000);
});
