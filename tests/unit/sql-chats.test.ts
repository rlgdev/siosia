// @vitest-environment node
// Siosia 2.15 backend rules against the REAL SQL migration in PGlite — the twin (V19) of
// tests/unit/chats.test.ts: the Messages list siosia_chats (FR-349, V99), the attached ride's unread
// (FR-350), "Can you help?" not to the client's family (FR-353), a cancelled booking's reason (FR-354),
// plus the privileges and the feature list (V89).

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, errorOf, type Json, type SqlHarness } from "./sql-harness";

const U = {
  client: "00000000-0000-4000-8000-000000000801",
  siosia: "00000000-0000-4000-8000-000000000802",
  other: "00000000-0000-4000-8000-000000000803",
  d1: "00000000-0000-4000-8000-000000000804",
  d2: "00000000-0000-4000-8000-000000000805",
  mum: "00000000-0000-4000-8000-000000000806",
  n1: "00000000-0000-4000-8000-000000000807",
  n2: "00000000-0000-4000-8000-000000000808",
  t1: "00000000-0000-4000-8000-000000000809"
};
type Who = keyof typeof U;
const HOME = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const SCHOOL = { lat: 52.2478, lng: 20.9956, label: "School" };

let h: SqlHarness;
const pub = {} as Record<Who, string>;
const call = <T = Json>(who: Who, fn: string, args: unknown[] = []) => h.call<T>(U[who], fn, args);
const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const send = (who: Who, room: string, text: string) => call<Json>(who, "siosia_send_message", [room, text]);
const chats = (who: Who) => call<Json[]>(who, "siosia_chats");
const name = (uid: unknown) => (Object.keys(U) as Who[]).find((k) => U[k] === uid) ?? String(uid);
/** Lets the clock move on between two messages (sent_at is now(), the same within a test otherwise). */
const later = (room: string) => h.admin("update public.messages set sent_at = sent_at - interval '1 minute' where room = $1", [room]);

async function appt(client: Who, provider: Who, startMin = 180): Promise<Json> {
  const a = await call<Json>(client, "siosia_request_service", ["childcare", pub[provider], at(startMin), 180, HOME, "", null]);
  await call(provider, "siosia_answer_appointment", [a.id, "accept"]);
  return a;
}
const book = (rider: Who, min = 120) => call<Json>(rider, "siosia_book_ride", [HOME, SCHOOL, 3, 8, false, at(min)]);

beforeAll(async () => {
  h = await createHarness(Object.values(U));
  await h.admin("select public.siosia_set_test_invite_code('SMOKE TEST')");
  await h.admin("select public.siosia_set_master('nanny', 'nanny-token-0123456789', 'Niania', null, null, 'rider', null, null, null, array['childcare'])");
}, 60_000);

beforeEach(async () => {
  await h.db.exec(
    "delete from public.messages; delete from public.appointments; delete from public.appointment_series; delete from public.rides;" +
      "delete from public.push_outbox; delete from public.notifications; delete from realtime.messages; delete from public.chat_presence;" +
      "delete from public.family_members; delete from public.family_invites; delete from public.families; delete from public.memberships;" +
      "delete from public.vehicles;" +
      "delete from public.profiles;"
  );
  for (const k of ["client", "siosia", "other", "d1", "d2"] as Who[]) {
    await h.onboard(U[k], { client: "Toria", siosia: "Siosia", other: "Ewa", d1: "D1", d2: "D2" }[k as string]!, k === "d1" || k === "d2");
    pub[k] = String((await call<Json>(k, "siosia_get_profile")).publicId);
  }
  await call("siosia", "siosia_set_offers", [["childcare"]]);
  await call("other", "siosia_set_offers", [["childcare"]]);
});

describe("the Messages list (2.15: FR-349, V99)", () => {
  it("groups my rooms by the other person, newest first, with the unread sum and the last line", async () => {
    const a1 = await appt("client", "siosia", 180);
    const a2 = await appt("client", "siosia", 24 * 60);
    const b = await book("client");
    await call("d1", "siosia_claim_booking", [b.id]);
    expect(await chats("client")).toEqual([]);
    await send("siosia", `appt:${a1.id}`, "See you at four");
    await later(`appt:${a1.id}`);
    await later(`appt:${a1.id}`);
    await later(`appt:${a1.id}`);
    await send("d1", `ride:${b.id}`, "Gate 2?");
    await later(`ride:${b.id}`);
    await later(`ride:${b.id}`);
    await send("siosia", `appt:${a2.id}`, "And tomorrow?");
    await later(`appt:${a2.id}`);
    await send("client", `appt:${a2.id}`, "Yes!");
    const list = await chats("client");
    expect(list.map((x) => (x.other as Json).nickname)).toEqual(["Siosia", "D1"]);
    const [s, d] = list;
    expect(s.party).toBe(pub.siosia);
    expect(s.unread).toBe(2);
    expect(s.last).toMatchObject({ text: "Yes!", mine: true, room: `appt:${a2.id}`, topic: { kind: "appt", serviceId: "childcare" } });
    expect(((s.last as Json).topic as Json).at).toBe(a2.startsAt);
    expect((s.rooms as Json[]).map((r) => [r.room, r.unread, r.open])).toEqual([
      [`appt:${a2.id}`, 1, true],
      [`appt:${a1.id}`, 1, true]
    ]);
    expect(d).toMatchObject({ party: pub.d1, unread: 1, last: { text: "Gate 2?", mine: false, topic: { kind: "ride", serviceId: null, at: b.scheduledFor } } });
    expect((await chats("siosia")).map((x) => [(x.other as Json).nickname, x.unread])).toEqual([["Toria", 1]]);
    await call("client", "siosia_chat", [`appt:${a1.id}`, true]);
    expect((await chats("client"))[0].unread).toBe(1);
    const json = JSON.stringify(await chats("client"));
    for (const uid of Object.values(U)) expect(json).not.toContain(uid);
  });

  it("a person with two phones (one master profile) is one entry", async () => {
    for (const n of ["n1", "n2"] as Who[]) {
      await call(n, "siosia_join_master", ["nanny-token-0123456789", `dev-${n}`, "en", false]);
      pub[n] = String((await call<Json>(n, "siosia_get_profile")).publicId);
    }
    const a1 = await appt("client", "n1");
    const a2 = await appt("client", "n2", 26 * 60);
    await send("n1", `appt:${a1.id}`, "From phone one");
    await later(`appt:${a1.id}`);
    await send("n2", `appt:${a2.id}`, "From phone two");
    const list = await chats("client");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ party: pub.n2, unread: 2, last: { text: "From phone two" } });
    expect((list[0].rooms as Json[]).map((r) => r.room)).toEqual([`appt:${a2.id}`, `appt:${a1.id}`]);
  });

  it("a re-dispatched driver no longer sees the ride's room; the rider sees the new driver", async () => {
    const b = await book("client");
    await call("d1", "siosia_claim_booking", [b.id]);
    await send("client", `ride:${b.id}`, "Gate 2, please");
    expect(await chats("d1")).toHaveLength(1);
    await call("d1", "siosia_release_booking", [b.id]);
    expect(await chats("d1")).toEqual([]);
    expect(await chats("client")).toEqual([]);
    await call("d2", "siosia_claim_booking", [b.id]);
    expect(await chats("d1")).toEqual([]);
    await send("d2", `ride:${b.id}`, "On it");
    expect((await chats("client")).map((x) => (x.other as Json).nickname)).toEqual(["D2"]);
  });

  it("family members are no party; a closed room is listed read-only; realms never meet", async () => {
    await h.onboard(U.mum, "Anna");
    await call("client", "siosia_family_invite", [String((await call<Json>("mum", "siosia_get_profile")).publicId)]);
    await call("mum", "siosia_family_answer", [((await call<Json>("mum", "siosia_family")).incoming as Json[])[0].id, "join"]);
    const a = await appt("client", "siosia", 60);
    await send("siosia", `appt:${a.id}`, "Hi");
    expect(await chats("mum")).toEqual([]);
    await h.admin(
      "update public.appointments set status = 'done', starts_at = now() - interval '28 hours', ended_at = now() - interval '25 hours' where id = $1",
      [a.id]
    );
    expect(((await chats("client"))[0].rooms as Json[])[0].open).toBe(false);
    await call("t1", "siosia_join", ["smoke test", "dev-t1"]);
    await call("t1", "siosia_save_profile", ["Test", "en"]);
    expect(await chats("t1")).toEqual([]);
  });

  it("names at most 50 people", async () => {
    const [b] = [await book("client")];
    await call("d1", "siosia_claim_booking", [b.id]);
    // 52 riders who each wrote to D1 on a ride of theirs (rows copied from one real ride)
    for (let i = 0; i < 52; i++) {
      const id = `00000000-0000-4000-8000-00000009${String(i).padStart(4, "0")}`;
      await h.admin("insert into auth.users (id) values ($1)", [id]);
      await h.admin("insert into public.profiles (user_id, nickname, public_id) values ($1, $2, $3)", [id, `Rider ${i}`, `pub-rider-${i}`]);
      const r = await h.admin(
        `insert into public.rides select (jsonb_populate_record(null::public.rides,
           to_jsonb(x) || jsonb_build_object('id', gen_random_uuid(), 'rider_id', $1::uuid, 'status', 'completed', 'ended_at', now(), 'appointment_id', null, 'leg', null))).*
           from public.rides x where x.id = $2 returning id`,
        [id, b.id]
      );
      const rid = String(r.rows[0].id);
      await h.admin("insert into public.messages (room, ride_id, sender, text, sent_at) values ($1, $2, $3, $4, now() - make_interval(secs => $5))", [
        `ride:${rid}`,
        rid,
        id,
        `Hello ${i}`,
        100 - i
      ]);
    }
    const list = await chats("d1");
    expect(list).toHaveLength(50);
    expect((list[0].other as Json).nickname).toBe("Rider 51");
    expect(list[0].party).toBe("pub-rider-51");
  });

  it("is granted to members only and advertised as a feature (V89)", async () => {
    expect(await errorOf(h.as(U.client, "select public.siosia_chats(1)"))).toMatch(/does not exist/);
    expect(await errorOf(call("mum", "siosia_chats"))).toBe("not_member");
    expect(await errorOf(h.asAnonRole("select public.siosia_chats()"))).toMatch(/permission denied/);
    expect(((await h.asAnonRole<Json>("select public.siosia_config()")).features as string[]).includes("chats")).toBe(true);
  });
});

describe("the attached ride's thread (2.15: FR-350)", () => {
  it("the passenger's own ride with a driver carries its unread count; the other party's does not", async () => {
    const a = await appt("client", "siosia", 24 * 60);
    const start = Number(a.startsAt);
    await call("client", "siosia_book_ride", [HOME, SCHOOL, 3, 8, false, new Date(start - 30 * 60_000).toISOString(), a.id, "there"]);
    const ride = ((await call<Json>("client", "siosia_get_appointment", [a.id])).rides as Json[])[0];
    expect(ride).toMatchObject({ mine: true, driver: null, unread: 0 });
    await call("d1", "siosia_claim_booking", [ride.rideId]);
    await send("d1", `ride:${ride.rideId}`, "I'll be there 10 min early");
    expect(((await call<Json>("client", "siosia_get_appointment", [a.id])).rides as Json[])[0]).toMatchObject({ driver: { nickname: "D1" }, unread: 1 });
    expect(((await call<Json>("siosia", "siosia_get_appointment", [a.id])).rides as Json[])[0].unread).toBeUndefined();
  });
});

describe("notifications that do not mislead (2.15: FR-353, FR-354)", () => {
  const told = async (kind: string) =>
    ((await h.admin("select user_id, params from public.notifications where kind = $1 order by id", [kind])).rows as Json[]).map((r) => ({ who: name(r.user_id), params: r.params as Json }));

  it("an open request's “Can you help?” skips the client's own family", async () => {
    await h.onboard(U.mum, "Anna");
    await call("client", "siosia_family_invite", [String((await call<Json>("mum", "siosia_get_profile")).publicId)]);
    await call("mum", "siosia_family_answer", [((await call<Json>("mum", "siosia_family")).incoming as Json[])[0].id, "join"]);
    await call("client", "siosia_request_service", ["childcare", null, at(24 * 60), 180, HOME, "", null]);
    expect((await told("appt_open")).map((x) => x.who).sort()).toEqual(["d1", "d2", "other", "siosia"]);
  });

  it("a booking cancelled with its appointment says so to the driver; the rider's own cancel says 'rider'", async () => {
    const a = await appt("client", "siosia", 24 * 60);
    const start = Number(a.startsAt);
    const r = await call<Json>("client", "siosia_book_ride", [HOME, SCHOOL, 3, 8, false, new Date(start - 30 * 60_000).toISOString(), a.id, "there"]);
    await call("d1", "siosia_claim_booking", [r.id]);
    await call("siosia", "siosia_cancel_appointment", [a.id, null, "one"]);
    expect(await told("booking_cancelled")).toMatchObject([{ who: "d1", params: { reason: "appointment_cancelled" } }]);
    const b = await book("client");
    await call("d2", "siosia_claim_booking", [b.id]);
    await call("client", "siosia_cancel_ride", [b.id, null]);
    expect((await told("booking_cancelled"))[1]).toMatchObject({ who: "d2", params: { reason: "rider" } });
  });
});
