// Siosia 2.16 part 2 in the engine (the SQL twin is tests/unit/sql-family-settle.test.ts — same cases,
// V19): settlements follow a side whose key changes (PAY-8), joining / leaving a family says first
// what it means and tells the other side of a contract that ends (PAY-7, FAM-2), "Apply to past
// appointments" previewed and listed (PAY-9, CH-15), work inside the family apart in the Family
// report (PAY-10), kids let go of a request declined, withdrawn or expired (SEC-4), the merged
// account's name for its sign-in (FAM-3), notifications that open the ride / contract (CH-15)
// (FR-374–381, V114–V120).

import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import { Engine, emptyDb, type DbState, type EngineConfig, type PushEvent } from "../../src/core/engine";
import { localDate } from "../../src/core/time";
import { ServerError, type AppointmentView, type ContractRate, type Place, type RepeatInput } from "../../src/core/types";
import { pushText, pushUrl } from "../../supabase/functions/_shared/push-text";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = "Europe/Warsaw";
const HOME: Place = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const CFG: EngineConfig = { ...DEFAULT_CONFIG, services: DEFAULT_SERVICES, inviteCode: "PILOT" };
const RATE = (perHour: number): ContractRate[] => [{ serviceId: "childcare", perHour }];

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
const sentOf = (kind: string) => pushes.filter((p) => p.kind === kind).map((p) => `${p.kind}>${p.userId}`).sort();
const paramsOf = (kind: string) => pushes.filter((p) => p.kind === kind).map((p) => p.params);
const family = (uid: string) => at((e) => e.family(uid));
const invite = (from: string, to: string) => at((e) => e.inviteToFamily(from, pub(to)));
const join = (uid: string) => at((e) => e.answerInvite(uid, e.family(uid).incoming[0].id, "join"));
const propose = (uid: string, to: string, as: "family" | "provider", perHour: number) => at((e) => e.proposeContract(uid, { to: pub(to), as, rates: RATE(perHour), note: "" }));
const accept = (uid: string, id: string) => at((e) => e.answerContract(uid, id, "accept"));
const contracts = (uid: string) => at((e) => e.contracts(uid));
const settlements = (uid: string) => at((e) => e.report(uid, null, "family")).settlements;
const due = (uid: string) => at((e) => e.report(uid, null, "family")).due;

function user(uid: string, nick: string) {
  at((e) => e.join(uid, "pilot", `dev-${uid}`));
  at((e) => e.saveProfile(uid, nick, "en"));
}
/** A request 26 h ahead (3 h). */
function request(client: string, provider: string, o: { service?: string; customPrice?: number; kidIds?: string[]; repeat?: RepeatInput } = {}): AppointmentView {
  return at((e) =>
    e.requestService(client, {
      serviceId: o.service ?? "childcare",
      providerId: pub(provider),
      startsAt: now + 26 * HOUR,
      durationMin: 180,
      place: HOME,
      note: "",
      customPrice: o.customPrice,
      kidIds: o.kidIds,
      repeat: o.repeat
    })
  );
}
/** Requested, accepted and done; the clock then just after its end. */
function done(client: string, provider: string, o: { service?: string; customPrice?: number } = {}): AppointmentView {
  const a = request(client, provider, o);
  at((e) => e.answerAppointment(provider, a.id, "accept"));
  now = a.endsAt + MIN;
  at((e) => e.sweep());
  return a;
}

beforeEach(() => {
  db = emptyDb();
  now = Date.UTC(2026, 9, 20, 10, 0); // Tue 20 Oct 2026, 12:00 in Warsaw
  pushes = [];
  user("dad", "Roman");
  user("mum", "Anna");
  user("nanny", "Toria");
  user("other", "Ewa");
  user("solo", "Ola");
  at((e) => e.setOffers("nanny", ["childcare"]));
  at((e) => e.setOffers("mum", ["learning"]));
  pushes = [];
});

describe("settlements follow a side whose key changes (FR-374, PAY-8)", () => {
  it("a person who gets a family (proposed a contract) keeps their dobry Pancio, the right to comment and the reminder limit; leaving a family of one brings them back", () => {
    done("other", "nanny", { customPrice: 100 });
    expect(at((e) => e.settleUp("nanny", pub("other")))).toEqual({ count: 1, net: 100 });
    done("other", "nanny", { customPrice: 50 });
    at((e) => e.remindPayment("nanny", pub("other")));
    expect(settlements("other")).toEqual([expect.objectContaining({ mine: false, canComment: true, amount: 100 })]);
    // Being proposed a contract makes a family of one: the side is f:<family> now
    const c = propose("nanny", "other", "provider", 40);
    const fid = family("other").id!;
    expect(db.settlements!.map((s) => s.toParty)).toEqual([`f:${fid}`, `f:${fid}`]);
    expect(settlements("other")).toEqual([expect.objectContaining({ mine: false, canComment: true, amount: 100 })]);
    expect(settlements("nanny")).toEqual([expect.objectContaining({ mine: true, canComment: false })]);
    // the 12-hour limit of a reminder stays with the pair
    expect(code(() => at((e) => e.remindPayment("nanny", pub("other"))))).toBe("rate_limited");
    expect(at((e) => e.commentSettlement("other", settlements("other")[0].id, "Thanks!")).comment?.text).toBe("Thanks!");
    expect(sentOf("pay_comment")).toEqual(["pay_comment>nanny"]);
    // the last one out: the family's history is the person's again; the waiting proposal lapses (told)
    pushes = [];
    at((e) => e.leaveFamily("other"));
    expect(db.settlements!.map((s) => s.toParty)).toEqual(["p:other", "p:other"]);
    expect(settlements("other")).toEqual([expect.objectContaining({ comment: expect.objectContaining({ text: "Thanks!" }) })]);
    expect(contracts("nanny").find((x) => x.id === c.id)?.status).toBe("withdrawn");
    expect(sentOf("contract_closed")).toEqual(["contract_closed>nanny"]);
    expect(paramsOf("contract_closed")[0]).toMatchObject({ sender: "Ewa", reason: "left", proposal: true });
  });

  it("joining a family takes the history along; leaving a family others stay in leaves it with them", () => {
    done("other", "nanny", { customPrice: 100 });
    at((e) => e.settleUp("nanny", pub("other")));
    invite("dad", "other");
    join("other");
    const fid = family("dad").id!;
    expect(db.settlements![0].toParty).toBe(`f:${fid}`);
    expect(settlements("other")).toHaveLength(1);
    expect(settlements("dad")).toEqual([expect.objectContaining({ canComment: true, amount: 100 })]);
    invite("dad", "mum");
    join("mum");
    at((e) => e.leaveFamily("other"));
    // the family is still there (Roman, Anna): its settlements stay its own
    expect(db.settlements![0].toParty).toBe(`f:${fid}`);
    expect(settlements("other")).toEqual([]);
    expect(settlements("mum")).toHaveLength(1);
  });

  it("an account merge whose survivor takes the family seat files the person's history under the family", () => {
    done("other", "nanny", { customPrice: 100 });
    at((e) => e.settleUp("nanny", pub("other")));
    user("phone2", "Ewa 2");
    invite("dad", "phone2");
    join("phone2");
    const fid = family("dad").id!;
    // the family's phone takes in Ewa's account (a typed code): Ewa's settlements go with it
    const t = at((e) => e.createTransfer("other")).code;
    at((e) => e.absorb("phone2", t, "dev-phone2", false));
    expect(db.settlements![0].toParty).toBe(`f:${fid}`);
    expect(settlements("phone2")).toHaveLength(1);
    // FR-380 (FAM-3): Ewa's own sign-in now says whose account it leads to
    expect(at((e) => e.whoami("other", "dev-other"))).toMatchObject({ mergedInto: pub("phone2"), mergedName: "Ewa 2" });
    expect(at((e) => e.whoami("phone2", "dev-phone2")).mergedName).toBeNull();
  });
});

describe("review of 2.16: a settlement between two sides that became one (PAY-8)", () => {
  it("the nanny joins the family she settled with: Recent settlements shows no settlement of the family with itself, nobody may answer it", () => {
    invite("dad", "mum");
    join("mum");
    done("dad", "nanny", { customPrice: 100 });
    at((e) => e.settleUp("nanny", pub("dad")));
    const [s] = settlements("dad");
    expect(s).toMatchObject({ mine: false, canComment: true, amount: 100 });
    invite("dad", "nanny");
    join("nanny");
    const fid = family("dad").id!;
    // filed under the family on both ends: kept as history, listed to nobody
    expect(db.settlements!.map((x) => [x.fromParty, x.toParty])).toEqual([[`f:${fid}`, `f:${fid}`]]);
    expect(settlements("dad")).toEqual([]);
    expect(settlements("nanny")).toEqual([]);
    expect(code(() => at((e) => e.commentSettlement("dad", s.id, "ok")))).toBe("not_found");
  });
});

describe("joining / leaving a family says first what it means (FR-375, PAY-7, FAM-2)", () => {
  it("joining a family I am owed by and have a contract with: the preview names both; joining ends the contract and tells the family", () => {
    done("other", "nanny", { customPrice: 100 });
    const c = propose("other", "nanny", "family", 40);
    accept("nanny", c.id);
    invite("other", "nanny");
    const id = family("nanny").incoming[0].id;
    expect(at((e) => e.familyPreview("nanny", id))).toEqual({
      action: "join",
      family: ["Ewa"],
      due: { net: 100, count: 1 },
      ends: [{ id: c.id, with: "Ewa", status: "active" }],
      currency: "PLN"
    });
    expect(at((e) => e.familyPreview("other", null))).toEqual({ action: "leave", family: ["Ewa"], due: null, ends: [{ id: c.id, with: "Toria", status: "active" }], currency: "PLN" });
    pushes = [];
    join("nanny");
    expect(contracts("other").find((x) => x.id === c.id)?.status).toBe("ended");
    expect(sentOf("contract_closed")).toEqual(["contract_closed>other"]);
    const p = paramsOf("contract_closed")[0];
    expect(p).toMatchObject({ sender: "Toria", reason: "joined_you", family: "Ewa" });
    expect(pushText("contract_closed", p, "en", TZ)).toMatchObject({
      title: "Your contract with Toria ended",
      body: "Toria joined your family — within a family there is no contract. Work inside the family is no longer settled up."
    });
    expect(pushUrl("contract_closed", p)).toBe("./?open=family");
    // what was owed between them is work inside the family now
    expect(due("other")).toEqual([]);
    expect(code(() => at((e) => e.familyPreview("nanny", id)))).toBe("illegal_transition");
    expect(code(() => at((e) => e.familyPreview("nanny", "nope")))).toBe("not_found");
  });

  it("a family of one's contract with a provider the new family has one with ends (the provider told); the last one out ends the rest (told)", () => {
    invite("dad", "mum");
    join("mum");
    accept("nanny", propose("dad", "nanny", "family", 40).id);
    const mine = propose("other", "nanny", "family", 35);
    accept("nanny", mine.id);
    invite("dad", "other");
    const id = family("other").incoming[0].id;
    expect(at((e) => e.familyPreview("other", id))).toMatchObject({ family: ["Roman", "Anna"], due: null, ends: [{ id: mine.id, with: "Toria", status: "active" }] });
    pushes = [];
    join("other");
    expect(sentOf("contract_closed")).toEqual(["contract_closed>nanny"]);
    expect(paramsOf("contract_closed")[0]).toMatchObject({ sender: "Ewa", reason: "joined", family: "Roman, Anna" });
    expect(pushText("contract_closed", paramsOf("contract_closed")[0], "en", TZ).body).toBe(
      "Ewa joined the family of Roman, Anna. New requests follow the price list again (or that family's contract)."
    );
    expect(contracts("dad").filter((x) => x.status === "active")).toHaveLength(1);
    // leaving a family others stay in ends nothing
    expect(at((e) => e.familyPreview("mum", null))).toMatchObject({ action: "leave", ends: [] });
    // a family of one: its contracts end with it and the provider hears why
    const k = propose("solo", "nanny", "family", 30);
    accept("nanny", k.id);
    expect(at((e) => e.familyPreview("solo", null)).ends).toEqual([{ id: k.id, with: "Toria", status: "active" }]);
    pushes = [];
    at((e) => e.leaveFamily("solo"));
    expect(sentOf("contract_closed")).toEqual(["contract_closed>nanny"]);
    expect(pushText("contract_closed", paramsOf("contract_closed")[0], "pl", TZ)).toMatchObject({
      title: "Umowa z Ola wygasła",
      body: "Ola opuszcza rodzinę, z którą była umowa. Nowe prośby znów według cennika."
    });
    expect(code(() => at((e) => e.familyPreview("solo", null)))).toBe("not_found");
  });

  it("review of 2.16: leaving a family others stay in says what the work inside it turns into — as To settle then has it", () => {
    invite("dad", "mum");
    join("mum");
    const a = done("dad", "mum", { service: "learning", customPrice: 50 }); // inside the family: never owed
    done("dad", "nanny", { customPrice: 100 }); // with someone else: not part of it
    expect(due("mum").map((l) => l.party)).toEqual([pub("nanny")]);
    expect(at((e) => e.familyPreview("mum", null))).toEqual({ action: "leave", family: ["Roman", "Anna"], due: { net: 50, count: 1 }, ends: [], currency: "PLN" });
    expect(at((e) => e.familyPreview("dad", null)).due).toEqual({ net: -50, count: 1 });
    at((e) => e.leaveFamily("mum"));
    expect(due("mum")).toEqual([expect.objectContaining({ party: pub("dad"), net: 50, count: 1 })]);
    expect(at((e) => e.dueItems("mum", pub("dad"))).map((i) => i.id)).toEqual([a.id]);
  });
});

describe("Apply to past appointments, previewed and listed (FR-376, FR-377, PAY-9, CH-15)", () => {
  it("the preview counts, sums the difference and the settled ones; applying keeps what changed on the contract and its notification opens it", () => {
    const c1 = propose("dad", "nanny", "family", 30);
    accept("nanny", c1.id);
    const a1 = done("dad", "nanny");
    const a2 = done("dad", "nanny");
    at((e) => e.settleUp("nanny", pub("dad")));
    const a3 = done("dad", "nanny");
    const c2 = propose("dad", "nanny", "family", 40);
    accept("nanny", c2.id);
    const from = localDate(a1.startsAt, TZ);
    expect(at((e) => e.contractPreview("dad", c2.id, from))).toEqual({ count: 3, diff: 90, settled: 2, currency: "PLN" });
    expect(at((e) => e.contractPreview("nanny", c2.id, localDate(a3.startsAt, TZ)))).toEqual({ count: 1, diff: 30, settled: 0, currency: "PLN" });
    expect(code(() => at((e) => e.contractPreview("dad", c2.id, localDate(now + 48 * HOUR, TZ))))).toBe("bad_input");
    expect(code(() => at((e) => e.contractPreview("dad", c1.id, from)))).toBe("illegal_transition");
    expect(code(() => at((e) => e.contractPreview("other", c2.id, from)))).toBe("not_found");
    expect(contracts("dad").find((x) => x.id === c2.id)?.applied).toBeNull();
    pushes = [];
    expect(at((e) => e.applyContractToPast("dad", c2.id, from))).toEqual({ count: 3 });
    expect(sentOf("contract_applied")).toEqual(["contract_applied>nanny"]);
    const p = paramsOf("contract_applied")[0];
    expect(p).toMatchObject({ sender: "Roman", count: 3, since: from, contract: c2.id });
    expect(pushUrl("contract_applied", p)).toBe(`./?open=family&contract=${c2.id}`);
    expect(contracts("nanny").find((x) => x.id === c2.id)?.applied).toEqual({
      at: now,
      from,
      by: "Roman",
      items: [a1, a2, a3].map((a) => ({ id: a.id, startsAt: a.startsAt, serviceId: "childcare", before: 90, after: 120 }))
    });
    // the settled ones changed after settling: their difference is due again
    expect(at((e) => e.dueItems("nanny", pub("dad"))).map((i) => [i.id, i.amount, i.changed])).toEqual([
      [a1.id, 30, true],
      [a2.id, 30, true],
      [a3.id, 120, false]
    ]);
    // nothing left to change: no new list, no notification
    pushes = [];
    expect(at((e) => e.contractPreview("dad", c2.id, from)).count).toBe(0);
    expect(at((e) => e.applyContractToPast("nanny", c2.id, from))).toEqual({ count: 0 });
    expect(sentOf("contract_applied")).toEqual([]);
    expect(contracts("dad").find((x) => x.id === c2.id)?.applied?.by).toBe("Roman");
  });
});

describe("the Family report shows work inside the family apart (FR-378, PAY-10)", () => {
  it("neither spent nor earned in the Family scope, a line of its own; Me still counts it", () => {
    invite("dad", "mum");
    join("mum");
    const a = done("dad", "mum", { service: "learning", customPrice: 50 });
    done("dad", "nanny", { customPrice: 100 });
    at((e) => e.tipAppointment("dad", a.id, 5));
    const week = localDate(a.startsAt, TZ);
    const fam = at((e) => e.report("dad", week, "family"));
    expect(fam).toMatchObject({ scope: "family", spent: { total: 100 }, earned: { total: 0 }, net: -100, inside: { count: 1, total: 55 } });
    expect(fam.members).toEqual([
      { nickname: "Roman", spent: 155, earned: 0 },
      { nickname: "Anna", spent: 0, earned: 55 }
    ]);
    const me = at((e) => e.report("dad", week, "me"));
    expect(me).toMatchObject({ scope: "me", spent: { total: 155 }, inside: null });
  });
});

describe("kids let go of a request declined, withdrawn or expired (FR-379, SEC-4)", () => {
  it("declined, withdrawn, expired, a series declined: no kids; accepted then cancelled: kept", () => {
    const z = at((e) => e.addKid("dad", { name: "Zosia", bornYear: 2018, note: "" }));
    const kidsOf = (uid: string, id: string) => at((e) => e.getAppointment(uid, id)).kidCount;
    const declined = request("dad", "nanny", { kidIds: [z.id] });
    expect(kidsOf("nanny", declined.id)).toBe(1);
    at((e) => e.answerAppointment("nanny", declined.id, "decline"));
    expect(kidsOf("dad", declined.id)).toBe(0);
    expect(at((e) => e.getAppointment("nanny", declined.id)).kids).toEqual([]);
    const withdrawn = request("dad", "nanny", { kidIds: [z.id] });
    at((e) => e.cancelAppointment("dad", withdrawn.id));
    expect(kidsOf("dad", withdrawn.id)).toBe(0);
    const kept = request("dad", "nanny", { kidIds: [z.id] });
    at((e) => e.answerAppointment("nanny", kept.id, "accept"));
    at((e) => e.cancelAppointment("dad", kept.id));
    expect(kidsOf("nanny", kept.id)).toBe(1);
    const series = request("dad", "nanny", { kidIds: [z.id], repeat: { every: 1, count: 3 } });
    at((e) => e.answerAppointment("nanny", series.id, "decline"));
    expect(Object.values(db.appointments!).filter((x) => x.seriesId === series.series?.id).map((x) => kidsOf("dad", x.id))).toEqual([0, 0, 0]);
    const expired = request("dad", "nanny", { kidIds: [z.id] });
    now = expired.startsAt + MIN;
    at((e) => e.sweep());
    expect(at((e) => e.getAppointment("dad", expired.id))).toMatchObject({ status: "expired", kidCount: 0 });
  });
});

describe("notifications open what they are about (FR-377, CH-15)", () => {
  it("a ride's tip and paid news open that ride; a contract applied its card; older rows keep their links", () => {
    expect(pushUrl("ride_tip", {}, null, "r-1")).toBe("./?open=history&ride=r-1");
    expect(pushUrl("ride_paid", {}, null, "r-1")).toBe("./?open=history&ride=r-1");
    expect(pushUrl("ride_unpaid", {}, null, "r-1")).toBe("./?open=history&ride=r-1");
    expect(pushUrl("ride_tip", {})).toBe("./?open=history");
    expect(pushUrl("ride_tip", {}, null, "bad id!")).toBe("./?open=history");
    expect(pushUrl("contract_applied", { count: 2 })).toBe("./?open=family");
    expect(pushUrl("contract_applied", { contract: "c-9" })).toBe("./?open=family&contract=c-9");
    expect(pushText("contract_closed", { sender: "Ewa", reason: "joined", family: "Roman", proposal: true }, "en", TZ).title).toBe("The contract proposal with Ewa lapsed");
    // a row without a reason (never sent so) reads in plain words
    expect(pushText("contract_closed", { sender: "Ewa" }, "en", TZ)).toMatchObject({ title: "Your contract with Ewa ended", body: "New requests follow the price list again." });
  });
});
