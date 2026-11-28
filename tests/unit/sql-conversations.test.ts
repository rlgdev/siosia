// @vitest-environment node
// Siosia 2.17 backend rules against the REAL SQL migration in PGlite — the twin (V19) of
// tests/unit/conversations.test.ts: one conversation per person siosia_conversation (FR-385, V124),
// the General thread siosia_direct_room (FR-382, FR-383, V121, V122), the about tag
// siosia_send_message(room, text, about) (FR-384, FR-386, V123), Messages with General (FR-387, V125),
// retention, merge and deletion (V126), plus the privileges and the feature list (V89).

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, errorOf, MIGRATION, type Json, type SqlHarness } from "./sql-harness";

const U = {
  client: "00000000-0000-4000-8000-000000000a01",
  siosia: "00000000-0000-4000-8000-000000000a02",
  other: "00000000-0000-4000-8000-000000000a03",
  d1: "00000000-0000-4000-8000-000000000a04",
  d2: "00000000-0000-4000-8000-000000000a05",
  mum: "00000000-0000-4000-8000-000000000a06",
  n1: "00000000-0000-4000-8000-000000000a07",
  n2: "00000000-0000-4000-8000-000000000a08",
  t1: "00000000-0000-4000-8000-000000000a09",
  m1: "00000000-0000-4000-8000-000000000a0a"
};
type Who = keyof typeof U;
const HOME = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const SCHOOL = { lat: 52.2478, lng: 20.9956, label: "School" };

let h: SqlHarness;
const pub = {} as Record<Who, string>;
const call = <T = Json>(who: Who, fn: string, args: unknown[] = []) => h.call<T>(U[who], fn, args);
const code = (p: Promise<unknown>) => errorOf(p).then((m) => (m === "no error" ? "ok" : m));
const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const name = (uid: unknown) => (Object.keys(U) as Who[]).find((k) => U[k] === uid) ?? String(uid);
const send = (who: Who, room: string, text: string, about: string | null = null) => call<Json>(who, "siosia_send_message", [room, text, about]);
const conv = (who: Who, other: Who, before: number | null = null, limit: number | null = null, markRead = false, focus: string | null = null) =>
  call<Json>(who, "siosia_conversation", [pub[other], before === null ? null : new Date(before).toISOString(), limit, markRead, focus]);
const dm = (who: Who, other: Who) => call<string>(who, "siosia_direct_room", [pub[other]]);
const chats = (who: Who) => call<Json[]>(who, "siosia_chats");
const unread = async (who: Who) => Number((await call<Json>(who, "siosia_my_state")).unreadChats);
const topics = (c: Json) => c.topics as Json[];
const msgs = (t: Json) => t.messages as Json[];
/** Moves a room's messages back by a minute (sent_at is now(), the same within a call otherwise). */
const later = (room: string) => h.admin("update public.messages set sent_at = sent_at - interval '1 minute' where room = $1", [room]);
const chatPushes = async () =>
  ((await h.admin("select user_id, params from public.push_outbox where kind = 'chat_message' order by created_at, id")).rows as Json[]).map((r) => ({
    who: name(r.user_id),
    params: r.params as Json
  }));

async function appt(client: Who, provider: Who, startMin = 180): Promise<Json> {
  const a = await call<Json>(client, "siosia_request_service", ["childcare", pub[provider], at(startMin), 180, HOME, "", null]);
  await call(provider, "siosia_answer_appointment", [a.id, "accept"]);
  return a;
}
const book = (rider: Who, min = 120) => call<Json>(rider, "siosia_book_ride", [HOME, SCHOOL, 3, 8, false, at(min)]);
/** A ride of `rider` driven by `driver`, completed `agoMin` ago. */
async function completed(rider: Who, driver: Who, agoMin = 60): Promise<string> {
  const b = await book(rider);
  await call(driver, "siosia_claim_booking", [b.id]);
  await h.admin("update public.rides set status = 'completed', ended_at = now() - make_interval(mins => $2) where id = $1", [b.id, agoMin]);
  return String(b.id);
}
const pushOn = (who: Who) => call(who, "siosia_save_push", [`https://web.push.apple.com/${who}`, "p".repeat(40), "a".repeat(16)]);

beforeAll(async () => {
  h = await createHarness(Object.values(U));
  await h.admin("select public.siosia_set_test_invite_code('SMOKE TEST')");
  await h.admin("select public.siosia_set_master('nanny', 'nanny-token-0123456789', 'Niania', null, null, 'rider', null, null, null, array['childcare'])");
  await h.admin("select public.siosia_set_master('mama', 'mama-token-0123456789', 'Mama', null, null, 'rider')");
}, 60_000);

beforeEach(async () => {
  await h.db.exec(
    "delete from public.messages; delete from public.direct_threads; delete from public.appointments; delete from public.appointment_series; delete from public.rides;" +
      "delete from public.push_outbox; delete from public.push_subscriptions; delete from public.notifications; delete from realtime.messages; delete from public.chat_presence;" +
      "delete from public.contracts; delete from public.family_members; delete from public.family_invites; delete from public.families; delete from public.memberships;" +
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

describe("one conversation per person (2.17: FR-385, V124)", () => {
  it("lists every room shared with the person as a topic, oldest activity first, with General", async () => {
    const a1 = await appt("client", "siosia", 180);
    const a2 = await appt("client", "siosia", 3 * 24 * 60);
    await send("siosia", `appt:${a1.id}`, "See you at four");
    await later(`appt:${a1.id}`);
    await later(`appt:${a1.id}`);
    const g = await dm("client", "siosia");
    expect(g).toMatch(/^dm:/);
    expect(await dm("siosia", "client")).toBe(g);
    await send("client", g, "Thanks for yesterday");
    await later(g);
    await send("siosia", `appt:${a1.id}`, "Gate 2?");
    const c = await conv("client", "siosia");
    expect(c).toMatchObject({ party: pub.siosia, other: { nickname: "Siosia" }, canDirect: true, more: false });
    expect(topics(c).map((t) => [t.kind, t.room, t.unread, msgs(t).map((m) => m.text)])).toEqual([
      ["general", g, 0, ["Thanks for yesterday"]],
      ["appointment", `appt:${a1.id}`, 2, ["See you at four", "Gate 2?"]],
      ["appointment", `appt:${a2.id}`, 0, []]
    ]);
    expect(topics(c)[1]).toMatchObject({ title: { kind: "appt", serviceId: "childcare", at: a1.startsAt }, status: "planned", startsAt: a1.startsAt, appointmentId: a1.id, rideId: null, open: true });
    expect(topics(c)[0]).toMatchObject({ title: { kind: "general", serviceId: null }, status: null, startsAt: null, open: true });
    expect(msgs(topics(c)[0])[0]).toMatchObject({ mine: true, later: false });
    expect([...(c.writable as string[])].sort()).toEqual([g, `appt:${a1.id}`, `appt:${a2.id}`].sort());
    const json = JSON.stringify(c);
    for (const uid of Object.values(U)) expect(json).not.toContain(uid);
  });

  it("a person with two phones is one party: one General thread, their rooms with every phone", async () => {
    for (const n of ["n1", "n2"] as Who[]) {
      await call(n, "siosia_join_master", ["nanny-token-0123456789", `dev-${n}`, "en", false]);
      pub[n] = String((await call<Json>(n, "siosia_get_profile")).publicId);
      await pushOn(n);
    }
    const a1 = await appt("client", "n1");
    const a2 = await appt("client", "n2", 26 * 60);
    await send("n1", `appt:${a1.id}`, "From phone one");
    const g = await dm("n1", "client");
    expect(await dm("n2", "client")).toBe(g);
    expect(await dm("client", "n2")).toBe(g);
    await h.admin("delete from public.push_outbox");
    await send("client", g, "Hello you two");
    expect((await chatPushes()).map((p) => p.who).sort()).toEqual(["n1", "n2"]);
    await later(g);
    await send("n2", g, "Hi from two");
    const c1 = await conv("n1", "client");
    expect(topics(c1).map((t) => t.room).sort()).toEqual([g, `appt:${a1.id}`].sort());
    expect(msgs(topics(c1).find((t) => t.room === g)!).map((m) => [m.text, m.mine])).toEqual([
      ["Hello you two", false],
      ["Hi from two", true]
    ]);
    const rooms = topics(await conv("client", "n1")).map((t) => t.room).sort();
    expect(rooms).toEqual([g, `appt:${a1.id}`, `appt:${a2.id}`].sort());
    expect(topics(await conv("client", "n2")).map((t) => t.room).sort()).toEqual(rooms);
    expect(await chats("client")).toHaveLength(1);
  });

  it("a re-dispatched driver sees nothing of the old ride; the new one does", async () => {
    const b = await book("client");
    await call("d1", "siosia_claim_booking", [b.id]);
    await send("client", `ride:${b.id}`, "Gate 2, please");
    expect(topics(await conv("d1", "client")).map((t) => t.room)).toEqual([`ride:${b.id}`]);
    await call("d1", "siosia_release_booking", [b.id]);
    await call("d2", "siosia_claim_booking", [b.id]);
    const c = await conv("d1", "client");
    expect(topics(c)).toEqual([]);
    expect(c.canDirect).toBe(false);
    expect(topics(await conv("client", "d1"))).toEqual([]);
    expect(await code(dm("d1", "client"))).toBe("no_thread");
    expect(topics(await conv("client", "d2")).map((t) => [t.kind, t.status])).toEqual([["ride", "planned"]]);
  });

  it("realms never meet; family members do not read each other's chats", async () => {
    await call("t1", "siosia_join", ["smoke test", "dev-t1"]);
    await call("t1", "siosia_save_profile", ["Test", "en"]);
    pub.t1 = String((await call<Json>("t1", "siosia_get_profile")).publicId);
    expect(await code(conv("t1", "client"))).toBe("not_found");
    expect(await code(conv("client", "t1"))).toBe("not_found");
    expect(await code(dm("t1", "client"))).toBe("not_found");
    expect(await code(call("client", "siosia_conversation", ["nobody", null, null, false, null]))).toBe("not_found");
    expect(await code(conv("client", "client"))).toBe("not_found");
    await h.onboard(U.mum, "Anna");
    pub.mum = String((await call<Json>("mum", "siosia_get_profile")).publicId);
    await call("client", "siosia_family_invite", [pub.mum]);
    await call("mum", "siosia_family_answer", [((await call<Json>("mum", "siosia_family")).incoming as Json[])[0].id, "join"]);
    const a = await appt("client", "siosia");
    await send("siosia", `appt:${a.id}`, "Hi");
    const m = await conv("mum", "siosia");
    expect(topics(m)).toEqual([]);
    expect(m.canDirect).toBe(false);
    expect(await code(dm("mum", "siosia"))).toBe("no_thread");
  });

  it("pages by time across topics: the newest 50, then more", async () => {
    const a = await appt("client", "siosia");
    const g = await dm("client", "siosia");
    for (let i = 0; i < 60; i++) await send(i % 2 ? "siosia" : "client", i % 3 ? `appt:${a.id}` : g, `m${i}`);
    // one second apart, in the order sent
    await h.admin("update public.messages set sent_at = date_trunc('second', now()) - make_interval(secs => 100 - substr(text, 2)::int)");
    const texts = (c: Json) => topics(c).flatMap((t) => msgs(t).map((m) => String(m.text)));
    const p1 = await conv("client", "siosia");
    expect(texts(p1)).toHaveLength(50);
    expect(p1.more).toBe(true);
    const oldest = Math.min(...topics(p1).flatMap((t) => msgs(t).map((m) => Number(m.sentAt))));
    const p2 = await conv("client", "siosia", oldest);
    expect(texts(p2).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `m${i}`).sort());
    expect(p2.more).toBe(false);
    const ap = (c: Json) => topics(c).find((t) => t.room === `appt:${a.id}`)!;
    expect(ap(p2).unread).toBe(ap(p1).unread);
    for (const t of ["x1", "x2", "x3"]) await send("siosia", g, t);
    await h.admin("update public.messages set sent_at = date_trunc('second', now()) + interval '5 seconds' where text like 'x%'");
    expect(texts(await conv("client", "siosia", null, 2)).sort()).toEqual(["x1", "x2", "x3"]);
    expect(topics(await conv("client", "siosia", null, 0)).flatMap((t) => msgs(t))).toHaveLength(3);
  });

  it("unread sums over rooms; mark-read reads them all and stamps presence in each", async () => {
    await pushOn("client");
    const a = await appt("client", "siosia");
    const b = await book("client");
    await call("d1", "siosia_claim_booking", [b.id]);
    const g = await dm("siosia", "client");
    await send("siosia", `appt:${a.id}`, "one");
    await later(`appt:${a.id}`);
    await send("siosia", g, "two");
    await send("siosia", g, "three");
    await send("d1", `ride:${b.id}`, "four");
    expect(await unread("client")).toBe(4);
    expect((await chats("client")).find((x) => x.party === pub.siosia)!.unread).toBe(3);
    expect(topics(await conv("client", "siosia")).map((t) => t.unread)).toEqual([1, 2]);
    expect(await unread("client")).toBe(4);
    const c = await conv("client", "siosia", null, null, true);
    expect(topics(c).map((t) => t.unread)).toEqual([0, 0]);
    expect(await unread("client")).toBe(1);
    expect(((await call<Json>("siosia", "siosia_chat", [g, false])).messages as Json[]).every((m) => m.readAt !== null)).toBe(true);
    await h.admin("delete from public.push_outbox");
    await send("siosia", g, "five");
    await send("siosia", `appt:${a.id}`, "six");
    expect(await chatPushes()).toEqual([]);
  });
});

describe("who may start a General thread (2.17: FR-383, V122)", () => {
  it("an appointment, a completed ride, a contract or a family — not a stranger", async () => {
    expect(await code(dm("client", "other"))).toBe("no_thread");
    expect(await conv("client", "other")).toMatchObject({ topics: [], canDirect: false, writable: [] });
    await appt("client", "siosia");
    expect(await code(dm("client", "siosia"))).toBe("ok");
    const b = await book("client");
    await call("d1", "siosia_claim_booking", [b.id]);
    expect(await code(dm("client", "d1"))).toBe("no_thread");
    await completed("client", "d2");
    expect(await code(dm("d2", "client"))).toBe("ok");
    await call("other", "siosia_propose_contract", [pub.d1, "provider", JSON.stringify([{ serviceId: "childcare", perHour: 40 }]), ""]);
    expect(await code(dm("d1", "other"))).toBe("no_thread");
    const k = ((await call<Json[]>("d1", "siosia_contracts")) as Json[]).find((x) => x.status === "proposed")!;
    await call("d1", "siosia_answer_contract", [k.id, "accept"]);
    expect(await code(dm("d1", "other"))).toBe("ok");
    await h.onboard(U.mum, "Anna");
    pub.mum = String((await call<Json>("mum", "siosia_get_profile")).publicId);
    await call("client", "siosia_family_invite", [pub.mum]);
    expect(await code(dm("mum", "client"))).toBe("no_thread");
    await call("mum", "siosia_family_answer", [((await call<Json>("mum", "siosia_family")).incoming as Json[])[0].id, "join"]);
    expect(await code(dm("mum", "client"))).toBe("ok");
  });

  it("what is older than 12 months no longer opens one; a thread once made stays", async () => {
    const a = await appt("client", "siosia", 60);
    await completed("client", "d1");
    const g = await dm("client", "d1");
    await send("d1", g, "Still here");
    await h.admin("update public.appointments set status = 'done', starts_at = now() - interval '13 months', ended_at = now() - interval '13 months' where id = $1", [a.id]);
    await h.admin("update public.rides set ended_at = now() - interval '13 months' where status = 'completed'");
    await h.admin("update public.direct_threads set created_at = now() - interval '13 months'");
    expect(await code(dm("siosia", "client"))).toBe("no_thread");
    await h.admin("select public.siosia_retention()");
    expect(await dm("d1", "client")).toBe(g);
  });
});

describe("the about tag (2.17: FR-384, FR-386, V123)", () => {
  it("a General reply about a closed event shows under that event; anything else is refused", async () => {
    await pushOn("siosia");
    const a = await appt("client", "siosia", 60);
    await send("siosia", `appt:${a.id}`, "All went well");
    await later(`appt:${a.id}`);
    const g = await dm("client", "siosia");
    await h.admin("update public.appointments set status = 'done', starts_at = now() - interval '28 hours', ended_at = now() - interval '25 hours' where id = $1", [a.id]);
    expect(await code(send("client", `appt:${a.id}`, "late"))).toBe("illegal_transition");
    await h.admin("delete from public.push_outbox");
    await send("client", g, "Thank you again!", `appt:${a.id}`);
    const [p] = await chatPushes();
    expect(p).toMatchObject({ who: "siosia", params: { room: g, aboutKind: "appt", serviceId: "childcare", service: "Childcare", sender: "Toria" } });
    const c = await conv("siosia", "client");
    const t = topics(c).find((x) => x.room === `appt:${a.id}`)!;
    expect(t).toMatchObject({ open: false, status: "done" });
    expect(msgs(t).map((m) => [m.text, m.later, m.room])).toEqual([
      ["All went well", false, `appt:${a.id}`],
      ["Thank you again!", true, g]
    ]);
    expect(c.writable).toEqual([g]);
    expect((await chats("siosia"))[0].last).toMatchObject({ text: "Thank you again!", room: g, topic: { kind: "appt", serviceId: "childcare" } });
    const b = await completed("client", "d1");
    const open = await appt("client", "siosia");
    expect(await code(send("client", `appt:${open.id}`, "x", `ride:${b}`))).toBe("bad_input");
    expect(await code(send("client", g, "x", `ride:${b}`))).toBe("bad_input");
    expect(await code(send("client", g, "x", "appt:00000000-0000-4000-8000-000000000000"))).toBe("bad_input");
    expect(await code(send("client", g, "x", g))).toBe("bad_input");
    await pushOn("d1");
    const gd = await dm("client", "d1");
    await h.admin("delete from public.push_outbox");
    await send("client", gd, "Left my scarf", `ride:${b}`);
    expect((await chatPushes())[0]).toMatchObject({ who: "d1", params: { aboutKind: "ride", room: gd } });
    // the two-argument call of a cached app still sends
    expect(await call<Json>("client", "siosia_send_message", [gd, "Old app"])).toMatchObject({ text: "Old app", mine: true, room: gd });
  });
});

describe("the room I came from (2.17: FR-389, focus)", () => {
  it("a closed appointment with no message is listed when focused, on the first page only", async () => {
    const a = await appt("client", "siosia", 60);
    const room = `appt:${a.id}`;
    const g = await dm("client", "siosia");
    await send("siosia", g, "Hello");
    await later(g);
    await h.admin("update public.appointments set status = 'done', starts_at = now() - interval '2 days', ended_at = now() - interval '2 days' + interval '3 hours' where id = $1", [a.id]);
    expect(topics(await conv("client", "siosia")).map((t) => t.room)).toEqual([g]);
    const c = await conv("client", "siosia", null, null, false, room);
    expect(topics(c).map((t) => t.room)).toEqual([room, g]); // by time: the appointment's start, then General's message
    expect(topics(c)[0]).toMatchObject({ kind: "appointment", status: "done", open: false, messages: [], appointmentId: a.id });
    expect(c.writable).toEqual([g]);
    expect(c.canDirect).toBe(true);
    expect(topics(await conv("client", "siosia", Date.now() - 3 * 24 * 3600_000, null, false, room))).toEqual([]);
    expect(topics(await conv("siosia", "client", null, null, false, room)).map((t) => t.room)).toEqual([room, g]);
    expect(topics(await conv("client", "siosia", null, null, false, g)).map((t) => t.room)).toEqual([g]);
  });

  it("a focus on a room not shared with the caller is ignored", async () => {
    const mine = await appt("client", "siosia", 60);
    const theirs = await appt("other", "siosia", 600);
    const declined = await call<Json>("client", "siosia_request_service", ["childcare", pub.siosia, at(300), 60, HOME, "", null]);
    await call("siosia", "siosia_answer_appointment", [declined.id, "decline"]);
    const b = await book("client");
    await call("d1", "siosia_claim_booking", [b.id]);
    await call("d1", "siosia_release_booking", [b.id]);
    await call("d2", "siosia_claim_booking", [b.id]);
    await h.admin("update public.appointments set status = 'done', starts_at = now() - interval '2 days', ended_at = now() - interval '2 days' + interval '3 hours' where status = 'accepted'");
    const rooms = async (who: Who, other: Who, focus: string) => topics(await conv(who, other, null, null, false, focus)).map((t) => t.room);
    expect(await rooms("client", "siosia", `appt:${theirs.id}`)).toEqual([]);
    expect(await rooms("client", "other", `appt:${theirs.id}`)).toEqual([]);
    expect(await rooms("client", "siosia", `appt:${declined.id}`)).toEqual([]);
    expect(await rooms("d1", "client", `ride:${b.id}`)).toEqual([]);
    expect(await rooms("client", "siosia", "appt:nope")).toEqual([]);
    expect(await rooms("client", "siosia", `appt:${mine.id}`)).toEqual([`appt:${mine.id}`]);
    await h.onboard(U.mum, "Anna");
    pub.mum = String((await call<Json>("mum", "siosia_get_profile")).publicId);
    await call("client", "siosia_family_invite", [pub.mum]);
    await call("mum", "siosia_family_answer", [((await call<Json>("mum", "siosia_family")).incoming as Json[])[0].id, "join"]);
    expect(await rooms("mum", "siosia", `appt:${mine.id}`)).toEqual([]);
  });
});

describe("Messages with General threads (2.17: FR-387, V125)", () => {
  it("lists a General-only person in the 2.15 shape", async () => {
    await completed("client", "d1");
    const g = await dm("client", "d1");
    expect(await chats("d1")).toEqual([]);
    await send("client", g, "Thanks for the ride");
    const [x] = await chats("d1");
    expect(x).toMatchObject({ party: pub.client, unread: 1, last: { text: "Thanks for the ride", mine: false, room: g, topic: { kind: "general", serviceId: null } } });
    const rooms = x.rooms as Json[];
    expect(rooms).toEqual([{ room: g, topic: { kind: "general", serviceId: null, at: (rooms[0].topic as Json).at }, at: (x.last as Json).at, unread: 1, open: true }]);
    expect(await call<Json>("d1", "siosia_chat", [g, true])).toMatchObject({ open: true, unread: 0, other: { nickname: "Toria" } });
  });
});

describe("retention, merge and deletion (2.17: V126)", () => {
  it("General messages go after 12 months; an empty old thread too", async () => {
    await completed("client", "d1");
    const g = await dm("client", "d1");
    await send("client", g, "old");
    await send("d1", g, "newer");
    await h.admin("update public.messages set sent_at = now() - interval '13 months' where text = 'old'");
    await h.admin("select public.siosia_retention()");
    expect(((await call<Json>("client", "siosia_chat", [g, false])).messages as Json[]).map((m) => m.text)).toEqual(["newer"]);
    await h.admin("update public.messages set sent_at = now() - interval '13 months'");
    await h.admin("update public.direct_threads set created_at = now() - interval '13 months'");
    await h.admin("select public.siosia_retention()");
    expect((await h.admin("select count(*)::int n from public.direct_threads")).rows[0].n).toBe(0);
  });

  it("merging two accounts that both have a thread with the same person joins them", async () => {
    await completed("client", "d1");
    await completed("other", "d1");
    const g1 = await dm("client", "d1");
    const g2 = await dm("other", "d1");
    await send("client", g1, "from client");
    await later(g1);
    await send("other", g2, "from other");
    await h.admin("select public.siosia_merge_accounts($1, $2, 'operator')", [U.other, U.client]);
    expect((await h.admin("select count(*)::int n from public.direct_threads")).rows[0].n).toBe(1);
    const general = topics(await conv("d1", "client")).find((t) => t.kind === "general")!;
    expect(general.room).toBe(g1);
    expect(msgs(general).map((m) => [m.text, m.room])).toEqual([
      ["from client", g1],
      ["from other", g1]
    ]);
    expect(await code(call("d1", "siosia_chat", [g2, false]))).toBe("not_found");
  });

  it("a thread between the two merged accounts goes; deleting a profile removes its threads", async () => {
    await completed("d1", "d2");
    const g = await dm("d1", "d2");
    await send("d1", g, "hi");
    await h.admin("select public.siosia_merge_accounts($1, $2, 'operator')", [U.d2, U.d1]);
    expect((await h.admin("select count(*)::int n from public.direct_threads")).rows[0].n).toBe(0);
    expect((await h.admin("select count(*)::int n from public.messages where room = $1", [g])).rows[0].n).toBe(0);
    await completed("client", "d1");
    const g2 = await dm("d1", "client");
    await send("d1", g2, "bye");
    await call("d1", "siosia_delete_profile");
    expect((await h.admin("select count(*)::int n from public.direct_threads")).rows[0].n).toBe(0);
    expect((await h.admin("select count(*)::int n from public.messages where room = $1", [g2])).rows[0].n).toBe(0);
    expect(await code(call("client", "siosia_chat", [g2, false]))).toBe("not_found");
  });
});

describe("the live upgrade (2.17)", () => {
  it("a 2.16 messages table (its unnamed 2.3 checks) takes General messages after the re-run", async () => {
    await h.admin("alter table public.messages drop constraint messages_target_check, drop constraint messages_room_check");
    await h.admin("alter table public.messages add check ((ride_id is null) <> (appointment_id is null))");
    await h.admin(
      "alter table public.messages add check (room = case when ride_id is not null then 'ride:' || ride_id::text else 'appt:' || appointment_id::text end)"
    );
    await h.db.exec(MIGRATION);
    const checks = (await h.admin("select conname from pg_constraint where conrelid = 'public.messages'::regclass and contype = 'c' order by 1")).rows.map((r) => r.conname);
    expect(checks).toEqual(["messages_about_check", "messages_room_check", "messages_target_check", "messages_text_check"]);
    await completed("client", "d1");
    const g = await dm("client", "d1");
    expect(await send("client", g, "after the upgrade")).toMatchObject({ room: g });
    expect(await errorOf(h.admin("insert into public.messages (room, direct_id, sender, text) values ('dm:x', $1, $2, 'bad')", [g.slice(3), U.client]))).toMatch(/messages_room_check/);
  }, 60_000);
});

describe("privileges and features (2.17: V89)", () => {
  it("is granted to members only and advertised as features", async () => {
    expect(await code(call("mum", "siosia_conversation", [pub.client, null, null, false, null]))).toBe("not_member");
    expect(await code(call("mum", "siosia_direct_room", [pub.client]))).toBe("not_member");
    for (const sql of [
      "select public.siosia_conversation('x', null, null, false, null)",
      "select public.siosia_direct_room('x')",
      "select public.siosia_send_message('x', 'y', null)",
      "select public.siosia_rooms_with(null, null)",
      "select public.siosia_direct_ok(null, null)",
      "select public.siosia_move_threads(null, null)"
    ])
      expect(await errorOf(h.asAnonRole(sql))).toMatch(/permission denied/);
    expect(await errorOf(h.as(U.client, "select public.siosia_move_threads($1, $2)", [U.other, U.client]))).toMatch(/permission denied/);
    expect(await errorOf(h.as(U.client, "select * from public.direct_threads"))).toMatch(/permission denied/);
    const f = (await h.asAnonRole<Json>("select public.siosia_config()")).features as string[];
    expect(f).toEqual(expect.arrayContaining(["conversations", "direct", "chats"]));
  });
});

describe("2.17 part 2: what a topic shows and History in pages (FR-388, FR-390, FR-391, FR-392, V128, V129)", () => {
  it("a room's thread names whose conversation it is (party: their public id)", async () => {
    const a = await appt("client", "siosia");
    expect((await call<Json>("client", "siosia_chat", [`appt:${a.id}`, false])).party).toBe(pub.siosia);
    expect((await call<Json>("siosia", "siosia_chat", [`appt:${a.id}`, false])).party).toBe(pub.client);
  });

  it("a topic carries its end, its counts and the thin lines of what happened, oldest first", async () => {
    const a = await appt("client", "siosia", 180);
    const room = `appt:${a.id}`;
    await send("siosia", room, "hello");
    const start = Number(a.startsAt);
    await call("client", "siosia_propose_change", [a.id, JSON.stringify({ kind: "move", startsAt: new Date(start + 60 * 60_000).toISOString(), note: "dentist" })]);
    await h.admin("update public.appointment_changes set created_at = now() + interval '1 second' where appointment_id = $1", [a.id]);
    await call("siosia", "siosia_answer_change", [a.id, "accept"]);
    await h.admin("update public.appointment_changes set answered_at = now() + interval '2 seconds' where appointment_id = $1", [a.id]);
    await h.admin(
      "insert into public.appointment_updates (appointment_id, author, text, photo_path) values ($1, $2, 'lunch', null), ($1, $2, '', 'kids/x.jpg')",
      [a.id, U.siosia]
    );
    const t = topics(await conv("client", "siosia")).find((x) => x.room === room)!;
    expect(t.endsAt).toBe(start + 60 * 60_000 + 180 * 60_000);
    expect([t.count, t.updates, t.photos]).toEqual([1, 2, 1]);
    const ev = t.events as Json[];
    expect(ev.map((e) => [e.kind, e.by, e.note, (e.change as Json | null)?.status ?? null])).toEqual([
      ["requested", "me", "", null],
      ["accepted", "them", "", null],
      ["change", "me", "dentist", "accepted"]
    ]);
    expect(ev[2].change).toEqual({ kind: "move", status: "accepted", startsAt: start + 60 * 60_000, durationMin: 180, minutes: null });
    const s = topics(await conv("siosia", "client")).find((x) => x.room === room)!;
    expect((s.events as Json[]).map((e) => e.by)).toEqual(["them", "me", "them"]);
  });

  it("a cancelled appointment says who cancelled and why; a settled one when", async () => {
    const a = await appt("client", "siosia", 180);
    await call("siosia", "siosia_cancel_appointment", [a.id, "sick", "one"]);
    let t = topics(await conv("client", "siosia")).find((x) => x.room === `appt:${a.id}`)!;
    expect(t.status).toBe("cancelled");
    const last = (t.events as Json[]).at(-1)!;
    expect([last.kind, last.by, last.note, last.change]).toEqual(["cancelled", "them", "sick", null]);
    const b = await appt("client", "siosia", 240);
    await h.admin("update public.appointments set settled_at = now() + interval '5 minutes' where id = $1", [b.id]);
    t = topics(await conv("client", "siosia")).find((x) => x.room === `appt:${b.id}`)!;
    const s = (t.events as Json[]).at(-1)!;
    expect([s.kind, s.by, s.note, s.change]).toEqual(["settled", null, "", null]);
    const r = await completed("client", "d1");
    await h.admin("update public.rides set settled_at = now() where id = $1", [r]);
    await send("client", `ride:${r}`, "thanks");
    const rt = topics(await conv("client", "d1")).find((x) => x.room === `ride:${r}`)!;
    expect([rt.endsAt, rt.updates, rt.photos, (rt.events as Json[]).map((e) => e.kind)]).toEqual([null, 0, 0, ["settled"]]);
  });

  it("2.19 (FR-410): a topic names its series — an appointment's own, a ride's through its appointment; null when single", async () => {
    const a = await appt("client", "siosia", 60);
    const room = `appt:${a.id}`;
    await send("siosia", room, "hi");
    expect(topics(await conv("client", "siosia")).find((x) => x.room === room)!.seriesId).toBeNull();
    const s = await h.admin(
      "insert into public.appointment_series (client_id, provider_id, service_id, rule, first_start, duration_min, count, until, currency) values ($1, $2, 'learning', 'weekly', now(), 60, 2, now() + interval '8 days', 'PLN') returning id",
      [U.client, U.siosia]
    );
    const sid = String(s.rows[0].id);
    await h.admin("update public.appointments set series_id = $1, seq = 1 where id = $2", [sid, a.id]);
    expect(topics(await conv("client", "siosia")).find((x) => x.room === room)!.seriesId).toBe(sid);
    const r = await completed("client", "d1");
    await send("client", `ride:${r}`, "thanks");
    expect(topics(await conv("client", "d1")).find((x) => x.room === `ride:${r}`)!.seriesId).toBeNull();
    await h.admin("update public.rides set appointment_id = $1 where id = $2", [a.id, r]);
    expect(topics(await conv("client", "d1")).find((x) => x.room === `ride:${r}`)!.seriesId).toBe(sid);
  });

  it("History in pages: newest first, `limit` at a time, never split inside one millisecond, `more` until the end", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const a = await appt("client", "siosia", 60 + i * 60);
      ids.push(String(a.id));
      await h.admin("update public.appointments set status = 'done', ended_at = now() where id = $1", [a.id]);
    }
    await h.admin("update public.appointments set starts_at = (select starts_at from public.appointments where id = $2) where id = $1", [ids[1], ids[2]]);
    const page = (before: number | null, limit: number) =>
      call<Json>("client", "siosia_timeline_page", [before === null ? null : new Date(before).toISOString(), limit]);
    const idOf = (i: Json) => String(((i.appointment ?? i.ride) as Json).id);
    const p1 = await page(null, 2);
    expect((p1.items as Json[]).map(idOf)).toEqual([ids[4], ids[3]]);
    expect(p1.more).toBe(true);
    const p2 = await page(Number((p1.items as Json[]).at(-1)!.at), 1);
    expect(p2.items as Json[]).toHaveLength(2);
    expect(p2.more).toBe(true);
    const p3 = await page(Number((p2.items as Json[]).at(-1)!.at), 50);
    expect((p3.items as Json[]).map(idOf)).toEqual([ids[0]]);
    expect(p3.more).toBe(false);
    const all = await call<Json[]>("client", "siosia_timeline");
    expect(((await page(null, 50)).items as Json[]).map((i) => i.at)).toEqual(all.map((i) => i.at));
  });

  it("History pages are the API (granted), with the feature advertised", async () => {
    const f = (await h.asAnonRole<Json>("select public.siosia_config()")).features as string[];
    expect(f).toContain("historyPages");
    const g = await h.admin("select has_function_privilege('authenticated', 'public.siosia_timeline_page(timestamptz, int)', 'execute') as ok");
    expect(g.rows[0].ok).toBe(true);
    const k = await h.admin("select has_function_privilege('authenticated', 'public.siosia_history_keys(uuid, timestamptz)', 'execute') as ok");
    expect(k.rows[0].ok).toBe(false);
  });
});

describe("review of 2.17: realms, one person, the folds, the event lines, reactions", () => {
  const count = async (sql: string, params: unknown[] = []) => Number((await h.admin(sql, params)).rows[0].n);
  const phones = async (...who: Who[]) => {
    for (const n of who) {
      await call(n, "siosia_join_master", ["nanny-token-0123456789", `dev-${n}`, "en", false]);
      pub[n] = String((await call<Json>(n, "siosia_get_profile")).publicId);
      await pushOn(n);
    }
  };
  const reactionPushes = async () =>
    ((await h.admin("select user_id from public.push_outbox where kind = 'reaction' order by 1")).rows as Json[]).map((r) => name(r.user_id)).sort();

  it("a room shared before one side moved to the sandbox still opens its conversation — nothing more", async () => {
    const a = await appt("client", "siosia");
    await send("siosia", `appt:${a.id}`, "See you");
    await h.admin("select public.siosia_set_sandbox($1, true)", [pub.siosia]);
    expect((await call<Json>("client", "siosia_chat", [`appt:${a.id}`, false])).party).toBe(pub.siosia);
    const c = await conv("client", "siosia");
    expect(topics(c).map((t) => t.room)).toEqual([`appt:${a.id}`]);
    expect(c.canDirect).toBe(false);
    expect(await code(dm("client", "siosia"))).toBe("not_found");
    expect(await code(conv("client", "other"))).toBe("ok");
    await h.admin("select public.siosia_set_sandbox($1, true)", [pub.other]);
    expect(await code(conv("client", "other"))).toBe("not_found");
  });

  it("a stranger's conversation has no photo; a revoked member without a shared room is not_found", async () => {
    await h.admin("update public.profiles set photo_path = 'profile/' || public_id || '/p.jpg' where user_id in ($1, $2)", [U.other, U.siosia]);
    expect((await conv("client", "other")).other).not.toHaveProperty("photoPath");
    await appt("client", "siosia");
    expect((await conv("client", "siosia")).other).toHaveProperty("photoPath");
    await h.admin("delete from public.memberships where user_id = $1", [U.other]);
    expect(await code(conv("client", "other"))).toBe("not_found");
  });

  it("a General thread between two accounts that became one person is gone everywhere", async () => {
    await phones("n1");
    const t = (await h.admin("insert into public.direct_threads (a, b) values ($1, $2) returning id", [U.n1, U.other])).rows[0].id as string;
    await send("n1", `dm:${t}`, "hi");
    expect(await unread("other")).toBe(1);
    await h.admin("update public.profiles set master_id = 'nanny' where user_id = $1", [U.other]);
    expect(await code(call("n1", "siosia_chat", [`dm:${t}`, false]))).toBe("not_found");
    expect(await chats("n1")).toEqual([]);
    expect(await chats("other")).toEqual([]);
    expect(await unread("other")).toBe(0);
  });

  it("a phone joining another master profile leaves its General threads with the person it was", async () => {
    await phones("n1", "n2");
    await call("m1", "siosia_join_master", ["mama-token-0123456789", "dev-m1", "en", false]);
    await appt("client", "n1");
    const g = await dm("n1", "client");
    await send("client", g, "for the nanny");
    await call("n1", "siosia_join_master", ["mama-token-0123456789", "dev-n1", "en", true]);
    expect(await chats("m1")).toEqual([]);
    expect((await chats("n1")).filter((x) => (x.rooms as Json[]).some((r) => r.room === g))).toEqual([]);
    expect(msgs(topics(await conv("n2", "client")).find((t) => t.kind === "general")!).map((m) => m.text)).toEqual(["for the nanny"]);
    expect(((await call<Json>("client", "siosia_chat", [g, false])).messages as Json[]).length).toBe(1);
    await completed("other", "d1");
    const g2 = await dm("other", "d1");
    await send("d1", g2, "hello");
    await call("other", "siosia_join_master", ["mama-token-0123456789", "dev-other", "en", true]);
    expect(await count("select count(*)::int n from public.direct_threads where id = $1", [g2.slice(3)])).toBe(0);
    expect(await chats("m1")).toEqual([]);
  });

  it("a master profile's sandbox phone never reads, writes or hears a real General thread", async () => {
    await phones("n1", "n2");
    await appt("client", "n1");
    const g = await dm("n1", "client");
    await h.admin("select public.siosia_set_sandbox($1, true)", [pub.n2]);
    await h.admin("delete from public.push_outbox");
    await send("client", g, "real words");
    expect((await chatPushes()).map((p) => p.who)).toEqual(["n1"]);
    expect(await code(call("n2", "siosia_chat", [g, false]))).toBe("not_found");
    expect(await code(send("n2", g, "from the sandbox"))).toBe("not_found");
    expect(await chats("n2")).toEqual([]);
    expect(await unread("n2")).toBe(0);
    expect(topics(await conv("n1", "client")).some((t) => t.kind === "general")).toBe(true);
  });

  it("unreadBefore keeps what the first open just marked read (the fold); the next call has none", async () => {
    const a = await appt("client", "siosia");
    await send("siosia", `appt:${a.id}`, "Zosia had a fever, please call");
    const first = topics(await conv("client", "siosia", null, null, true)).find((t) => t.room === `appt:${a.id}`)!;
    expect([first.unread, first.unreadBefore]).toEqual([0, 1]);
    const next = topics(await conv("client", "siosia", null, null, true)).find((t) => t.room === `appt:${a.id}`)!;
    expect([next.unread, next.unreadBefore]).toEqual([0, 0]);
  });

  it("a length change's line carries the start then and the length asked for (as the engine)", async () => {
    const a = await appt("client", "siosia", 180);
    await h.admin("update public.appointments set starts_at = date_trunc('milliseconds', now()) - interval '30 minutes' where id = $1", [a.id]);
    const start = Number((await h.admin("select (extract(epoch from starts_at) * 1000)::bigint as n from public.appointments where id = $1", [a.id])).rows[0].n);
    await call("siosia", "siosia_propose_change", [a.id, JSON.stringify({ kind: "length", minutes: 240, note: "" })]);
    const ev = (topics(await conv("client", "siosia")).find((t) => t.room === `appt:${a.id}`)!.events as Json[]).find((e) => e.kind === "change")!;
    expect(ev.change).toEqual({ kind: "length", status: "proposed", startsAt: start, durationMin: 240, minutes: 240 });
  });

  it("a settled line carries the comment the other side answered the dobry Pancio with", async () => {
    const b = await appt("client", "siosia", 240);
    const s = (await h.admin("insert into public.settlements (kind, from_party, to_party, amount, comment) values ('settle', 'p:x', 'p:y', 10, 'cash, thanks') returning id")).rows[0].id;
    await h.admin("update public.appointments set settled_at = now() + interval '5 minutes', settlement_id = $2 where id = $1", [b.id, s]);
    const t = topics(await conv("client", "siosia")).find((x) => x.room === `appt:${b.id}`)!;
    const last = (t.events as Json[]).at(-1)!;
    expect([last.kind, last.by, last.note, last.change]).toEqual(["settled", null, "cash, thanks", null]);
  });

  it("a reaction to a General message reaches every phone of its person, once per reacting person", async () => {
    await phones("n1", "n2");
    await pushOn("client");
    await appt("client", "n1");
    const g = await dm("client", "n1");
    const theirs = await send("n1", g, "from the nanny");
    const mine = await send("client", g, "from Toria");
    await h.admin("delete from public.push_outbox");
    await call("client", "siosia_react_message", [theirs.id, "❤️"]);
    expect(await reactionPushes()).toEqual(["n1", "n2"]);
    await h.admin("delete from public.push_outbox");
    await call("n1", "siosia_react_message", [mine.id, "👍"]);
    expect(await reactionPushes()).toEqual(["client"]);
    await h.admin("delete from public.push_outbox");
    await call("n2", "siosia_react_message", [mine.id, "❤️"]);
    expect(await reactionPushes()).toEqual([]);
  });
});
