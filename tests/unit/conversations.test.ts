// Siosia 2.17 server rules in the engine (the SQL twin is tests/unit/sql-conversations.test.ts — same
// cases, V19): one conversation per person (FR-385, V124) — topics per room, a person with two phones,
// a re-dispatched driver, realms, paging, unread sums, mark-read; the General thread (FR-382, FR-383,
// V121, V122) — who may start one; the about tag (FR-384, V123); Messages with General (FR-387, V125);
// retention, account merge and deletion (V126); the push words (FR-386).

import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import { CONVERSATION_PAGE, Engine, emptyDb, type DbState, type EngineConfig, type PushEvent } from "../../src/core/engine";
import { pushText, pushUrl } from "../../supabase/functions/_shared/push-text";
import { ServerError, type AppointmentView, type ChatRoom, type EventRoom, type Place } from "../../src/core/types";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const HOME: Place = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const SCHOOL: Place = { lat: 52.2478, lng: 20.9956, label: "School" };
const CFG: EngineConfig = {
  ...DEFAULT_CONFIG,
  services: DEFAULT_SERVICES,
  inviteCode: "PILOT",
  testInviteCode: "SMOKE TEST",
  masters: [
    { id: "nanny", token: "nanny-token", nickname: "Niania", icon: null, fixedFare: null, role: "rider", offers: ["childcare"] },
    { id: "mama", token: "mama-token", nickname: "Mama", icon: null, fixedFare: null, role: "rider" }
  ]
};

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
  } catch (e) {
    return e instanceof ServerError ? e.code : String(e);
  }
  return "ok";
};
const pub = (uid: string) => at((e) => e.getProfile(uid))!.publicId!;
function user(uid: string, nick: string, vehicle = false) {
  at((e) => e.join(uid, "pilot", `dev-${uid}`));
  at((e) => e.saveProfile(uid, nick, "en"));
  if (vehicle) at((e) => e.saveVehicle(uid, { make: "Skoda", model: "Fabia", colour: "Blue", plate: `WX ${uid}`, seats: 4 }));
}
const send = (uid: string, room: ChatRoom, text: string, about: EventRoom | null = null) => at((e) => e.sendMessage(uid, room, text, about));
const conv = (uid: string, other: string, opts: { before?: number | null; limit?: number; markRead?: boolean; focus?: ChatRoom | null } = {}) => at((e) => e.conversation(uid, pub(other), opts));
const dm = (uid: string, other: string) => at((e) => e.directRoom(uid, pub(other)));
const chats = (uid: string) => at((e) => e.chats(uid));
const unread = (uid: string) => at((e) => e.myState(uid)).unreadChats;

/** An accepted childcare of `client` with `provider`, starting in `startMin` (its room is open). */
function appt(client: string, provider: string, startMin = 180): AppointmentView {
  const a = at((e) => e.requestService(client, { serviceId: "childcare", providerId: pub(provider), startsAt: now + startMin * MIN, durationMin: 180, place: HOME, note: "" }));
  at((e) => e.answerAppointment(provider, a.id, "accept"));
  return a;
}
const book = (rider: string, min = 120) => at((e) => e.bookRide(rider, { pickup: HOME, dropoff: SCHOOL, estKm: 3, estMin: 8, fareIsEstimate: false, scheduledFor: now + min * MIN }));
/** A ride of `rider` driven by `driver`, completed `agoMin` ago (the row as the ride's end leaves it). */
function completed(rider: string, driver: string, agoMin = 60): string {
  const b = book(rider);
  at((e) => e.claimBooking(driver, b.id));
  Object.assign(db.rides[b.id], { status: "completed", endedAt: now - agoMin * MIN });
  return b.id;
}

beforeEach(() => {
  db = emptyDb();
  now = Date.UTC(2026, 10, 20, 9, 0);
  pushes = [];
  user("client", "Toria");
  user("siosia", "Siosia");
  user("other", "Ewa");
  user("d1", "D1", true);
  user("d2", "D2", true);
  at((e) => e.setOffers("siosia", ["childcare"]));
  at((e) => e.setOffers("other", ["childcare"]));
});

describe("one conversation per person (2.17: FR-385, V124)", () => {
  it("lists every room shared with the person as a topic, oldest activity first, with General", () => {
    const a1 = appt("client", "siosia", 180);
    const a2 = appt("client", "siosia", 3 * DAY / MIN);
    send("siosia", `appt:${a1.id}`, "See you at four");
    now += MIN;
    const g = dm("client", "siosia");
    expect(g).toMatch(/^dm:/);
    expect(dm("siosia", "client")).toBe(g); // one thread, both ways
    send("client", g, "Thanks for yesterday");
    now += MIN;
    send("siosia", `appt:${a1.id}`, "Gate 2?");
    const c = conv("client", "siosia");
    expect(c.party).toBe(pub("siosia"));
    expect(c.other.nickname).toBe("Siosia");
    expect(c.canDirect).toBe(true);
    expect(c.more).toBe(false);
    // General's last message is older than a1's: a1 comes after it; a2 (open, empty) by its start, last.
    expect(c.topics.map((t) => [t.kind, t.room, t.unread, t.messages.map((m) => m.text)])).toEqual([
      ["general", g, 0, ["Thanks for yesterday"]],
      ["appointment", `appt:${a1.id}`, 2, ["See you at four", "Gate 2?"]],
      ["appointment", `appt:${a2.id}`, 0, []]
    ]);
    const t1 = c.topics[1];
    expect(t1).toMatchObject({ title: { kind: "appt", serviceId: "childcare", at: a1.startsAt }, status: "planned", startsAt: a1.startsAt, appointmentId: a1.id, rideId: null, open: true });
    expect(c.topics[0]).toMatchObject({ title: { kind: "general", serviceId: null }, status: null, startsAt: null, open: true });
    expect(c.topics[0].messages[0]).toMatchObject({ mine: true, later: false });
    expect([...c.writable].sort()).toEqual([g, `appt:${a1.id}`, `appt:${a2.id}`].sort());
    // No user id anywhere in what the client gets.
    const json = JSON.stringify(c);
    for (const uid of ["client", "siosia"]) expect(json).not.toContain(`"${uid}"`);
  });

  it("a person with two phones is one party: one General thread, their rooms with every phone", () => {
    at((e) => e.joinMaster("n1", "nanny-token", "dev-n1", "en"));
    at((e) => e.joinMaster("n2", "nanny-token", "dev-n2", "en"));
    const a1 = appt("client", "n1");
    const a2 = appt("client", "n2", 26 * 60);
    send("n1", `appt:${a1.id}`, "From phone one");
    const g = dm("n1", "client");
    expect(dm("n2", "client")).toBe(g);
    expect(dm("client", "n2")).toBe(g);
    pushes = [];
    send("client", g, "Hello you two");
    expect(pushes.filter((p) => p.kind === "chat_message").map((p) => p.userId).sort()).toEqual(["n1", "n2"]);
    send("n2", g, "Hi from two");
    // On phone one, phone two's General message is mine; phone one sees its own rooms only.
    const c1 = conv("n1", "client");
    expect(c1.topics.map((t) => t.room).sort()).toEqual([g, `appt:${a1.id}`].sort());
    expect(c1.topics.find((t) => t.room === g)!.messages.map((m) => [m.text, m.mine])).toEqual([
      ["Hello you two", false],
      ["Hi from two", true]
    ]);
    // The client sees both phones' rooms in one conversation, whichever public id it asks with.
    const rooms = conv("client", "n1").topics.map((t) => t.room).sort();
    expect(rooms).toEqual([g, `appt:${a1.id}`, `appt:${a2.id}`].sort());
    expect(conv("client", "n2").topics.map((t) => t.room).sort()).toEqual(rooms);
    expect(chats("client")).toHaveLength(1);
  });

  it("a re-dispatched driver sees nothing of the old ride; the new one does", () => {
    const b = book("client");
    at((e) => e.claimBooking("d1", b.id));
    send("client", `ride:${b.id}`, "Gate 2, please");
    expect(conv("d1", "client").topics.map((t) => t.room)).toEqual([`ride:${b.id}`]);
    at((e) => e.releaseBooking("d1", b.id));
    at((e) => e.claimBooking("d2", b.id));
    const c = conv("d1", "client");
    expect(c.topics).toEqual([]);
    expect(c.canDirect).toBe(false); // the ride never completed with them
    expect(conv("client", "d1").topics).toEqual([]);
    expect(code(() => dm("d1", "client"))).toBe("no_thread");
    expect(conv("client", "d2").topics.map((t) => [t.kind, t.status])).toEqual([["ride", "planned"]]);
  });

  it("realms never meet; family members do not read each other's chats", () => {
    at((e) => e.join("t1", "smoke test", "dev-t1"));
    at((e) => e.saveProfile("t1", "Test", "en"));
    expect(code(() => conv("t1", "client"))).toBe("not_found");
    expect(code(() => conv("client", "t1"))).toBe("not_found");
    expect(code(() => dm("t1", "client"))).toBe("not_found");
    expect(code(() => at((e) => e.conversation("client", "nobody")))).toBe("not_found");
    expect(code(() => conv("client", "client"))).toBe("not_found");
    user("mum", "Anna");
    at((e) => e.inviteToFamily("client", pub("mum")));
    at((e) => e.answerInvite("mum", e.family("mum").incoming[0].id, "join"));
    const a = appt("client", "siosia");
    send("siosia", `appt:${a.id}`, "Hi");
    const m = conv("mum", "siosia");
    expect(m.topics).toEqual([]);
    expect(m.canDirect).toBe(false);
    expect(code(() => dm("mum", "siosia"))).toBe("no_thread");
  });

  it("pages by time across topics: the newest 50, then more", () => {
    const a = appt("client", "siosia");
    const g = dm("client", "siosia");
    for (let i = 0; i < 60; i++) {
      send(i % 2 ? "siosia" : "client", i % 3 ? `appt:${a.id}` : g, `m${i}`);
      now += 1000;
    }
    const p1 = conv("client", "siosia");
    const texts = (c: typeof p1) => c.topics.flatMap((t) => t.messages.map((m) => m.text));
    expect(texts(p1)).toHaveLength(CONVERSATION_PAGE);
    expect(p1.more).toBe(true);
    const oldest = Math.min(...p1.topics.flatMap((t) => t.messages.map((m) => m.sentAt)));
    const p2 = conv("client", "siosia", { before: oldest });
    expect(texts(p2).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `m${i}`).sort());
    expect(p2.more).toBe(false);
    // unread counts the whole topic, not the page
    expect(p2.topics.find((t) => t.room === `appt:${a.id}`)!.unread).toBe(p1.topics.find((t) => t.room === `appt:${a.id}`)!.unread);
    // a page never splits one millisecond
    now += 1000;
    for (const t of ["x1", "x2", "x3"]) send("siosia", g, t);
    const tied = conv("client", "siosia", { limit: 2 });
    expect(texts(tied).sort()).toEqual(["x1", "x2", "x3"]);
    expect(conv("client", "siosia", { limit: 0 }).topics.flatMap((t) => t.messages)).toHaveLength(3); // at least 1
  });

  it("unread sums over rooms; mark-read reads them all and stamps presence in each", () => {
    const a = appt("client", "siosia");
    const b = book("client");
    at((e) => e.claimBooking("d1", b.id));
    const g = dm("siosia", "client");
    send("siosia", `appt:${a.id}`, "one");
    send("siosia", g, "two");
    send("siosia", g, "three");
    send("d1", `ride:${b.id}`, "four");
    expect(unread("client")).toBe(4);
    expect(chats("client").find((x) => x.party === pub("siosia"))!.unread).toBe(3);
    expect(conv("client", "siosia").topics.map((t) => t.unread)).toEqual([1, 2]);
    expect(unread("client")).toBe(4); // a look without markRead reads nothing
    const c = conv("client", "siosia", { markRead: true });
    expect(c.topics.map((t) => t.unread)).toEqual([0, 0]);
    expect(unread("client")).toBe(1); // the driver's ride is another conversation
    expect(at((e) => e.chat("siosia", g)).messages.every((m) => m.readAt !== null)).toBe(true);
    // Presence in each room: no push for what is on screen.
    pushes = [];
    send("siosia", g, "five");
    send("siosia", `appt:${a.id}`, "six");
    expect(pushes.filter((p) => p.kind === "chat_message")).toEqual([]);
  });
});

describe("who may start a General thread (2.17: FR-383, V122)", () => {
  it("an appointment, a completed ride, a contract or a family — not a stranger", () => {
    expect(code(() => dm("client", "other"))).toBe("no_thread");
    expect(conv("client", "other")).toMatchObject({ topics: [], canDirect: false, writable: [] });
    appt("client", "siosia");
    expect(code(() => dm("client", "siosia"))).toBe("ok");
    // a ride: only once it was completed with them
    const b = book("client");
    at((e) => e.claimBooking("d1", b.id));
    expect(code(() => dm("client", "d1"))).toBe("no_thread");
    completed("client", "d2");
    expect(code(() => dm("d2", "client"))).toBe("ok");
    // a contract between a family and a provider
    at((e) => e.proposeContract("other", { to: pub("d1"), as: "provider", rates: [{ serviceId: "childcare", perHour: 40 }], note: "" }));
    expect(code(() => dm("d1", "other"))).toBe("no_thread"); // proposed is not shared yet
    const k = at((e) => e.contracts("d1")).find((x) => x.status === "proposed")!;
    at((e) => e.answerContract("d1", k.id, "accept"));
    expect(code(() => dm("d1", "other"))).toBe("ok");
    // a family
    user("mum", "Anna");
    at((e) => e.inviteToFamily("client", pub("mum")));
    expect(code(() => dm("mum", "client"))).toBe("no_thread");
    at((e) => e.answerInvite("mum", e.family("mum").incoming[0].id, "join"));
    expect(code(() => dm("mum", "client"))).toBe("ok");
  });

  it("what is older than 12 months no longer opens one; a thread once made stays", () => {
    appt("client", "siosia", 60);
    completed("client", "d1");
    const g = dm("client", "d1");
    now += 11 * 30 * DAY;
    send("d1", g, "Still here");
    now += 2 * 30 * DAY;
    expect(code(() => dm("siosia", "client"))).toBe("no_thread");
    expect(dm("d1", "client")).toBe(g);
  });
});

describe("the about tag (2.17: FR-384, FR-386, V123)", () => {
  it("a General reply about a closed event shows under that event; anything else is refused", () => {
    const a = appt("client", "siosia", 60);
    send("siosia", `appt:${a.id}`, "All went well");
    const g = dm("client", "siosia");
    now += 60 * MIN + 180 * MIN + 25 * 60 * MIN; // ended more than 24 h ago: its room is read-only
    expect(code(() => send("client", `appt:${a.id}`, "late"))).toBe("illegal_transition");
    pushes = [];
    send("client", g, "Thank you again!", `appt:${a.id}`);
    const p = pushes.find((x) => x.kind === "chat_message")!;
    expect(p).toMatchObject({ userId: "siosia", params: { room: g, aboutKind: "appt", serviceId: "childcare", at: a.startsAt } });
    expect(pushText("chat_message", p.params, "en", "Europe/Warsaw", null)).toMatchObject({ title: "Toria · Childcare 20 Nov", body: "Thank you again!", tag: `chat:${g}` });
    expect(pushUrl("chat_message", p.params)).toBe(`./?chat=${g}`);
    const c = conv("siosia", "client");
    const t = c.topics.find((x) => x.room === `appt:${a.id}`)!;
    expect(t).toMatchObject({ open: false, status: "done" });
    expect(t.messages.map((m) => [m.text, m.later, m.room])).toEqual([
      ["All went well", false, `appt:${a.id}`],
      ["Thank you again!", true, g]
    ]);
    expect(c.writable).toEqual([g]);
    // Messages: the last line names the event it is about.
    expect(chats("siosia")[0].last).toMatchObject({ text: "Thank you again!", room: g, topic: { kind: "appt", serviceId: "childcare" } });
    // refused: about in an event room, an event not shared with this person, a made-up one, a dm room
    const b = completed("client", "d1");
    const open = appt("client", "siosia");
    expect(code(() => send("client", `appt:${open.id}`, "x", `ride:${b}`))).toBe("bad_input");
    expect(code(() => send("client", g, "x", `ride:${b}`))).toBe("bad_input");
    expect(code(() => send("client", g, "x", "appt:nope"))).toBe("bad_input");
    expect(code(() => send("client", g, "x", g as EventRoom))).toBe("bad_input");
    // a ride about it, in words
    const gd = dm("client", "d1");
    pushes = [];
    send("client", gd, "Left my scarf", `ride:${b}`);
    const q = pushes.find((x) => x.kind === "chat_message")!;
    expect(pushText("chat_message", q.params, "pl", "Europe/Warsaw", null).title).toMatch(/^Toria · Przejazd \d+ lis/);
    expect(pushText("chat_message", { sender: "Roman", text: "Hi", room: gd }, "en", "Europe/Warsaw", null).title).toBe("Roman");
  });
});

describe("the room I came from (2.17: FR-389, focus)", () => {
  it("a closed appointment with no message is listed when focused, on the first page only", () => {
    const a = appt("client", "siosia", 60);
    const room = `appt:${a.id}` as ChatRoom;
    const g = dm("client", "siosia");
    send("siosia", g, "Hello");
    now += 2 * DAY; // ended two days ago: closed, nothing written in it
    expect(conv("client", "siosia").topics.map((t) => t.room)).toEqual([g]);
    const c = conv("client", "siosia", { focus: room });
    expect(c.topics.map((t) => t.room)).toEqual([g, room]); // by time: General's message, then the appointment's start
    expect(c.topics[1]).toMatchObject({ kind: "appointment", status: "done", open: false, messages: [], appointmentId: a.id });
    expect(c.writable).toEqual([g]);
    expect(c.canDirect).toBe(true);
    // an older page never repeats it
    expect(conv("client", "siosia", { focus: room, before: now - 3 * DAY }).topics).toEqual([]);
    // the other side too; a General thread as the focus is the General topic
    expect(conv("siosia", "client", { focus: room }).topics.map((t) => t.room)).toEqual([g, room]);
    expect(conv("client", "siosia", { focus: g }).topics.map((t) => t.room)).toEqual([g]);
  });

  it("a focus on a room not shared with the caller is ignored", () => {
    const mine = appt("client", "siosia", 60);
    const theirs = appt("other", "siosia", 600);
    const declined = at((e) => e.requestService("client", { serviceId: "childcare", providerId: pub("siosia"), startsAt: now + 300 * MIN, durationMin: 60, place: HOME, note: "" }));
    at((e) => e.answerAppointment("siosia", declined.id, "decline"));
    const b = book("client");
    at((e) => e.claimBooking("d1", b.id));
    at((e) => e.releaseBooking("d1", b.id));
    at((e) => e.claimBooking("d2", b.id));
    now += 2 * DAY;
    const rooms = (uid: string, other: string, focus: string) => conv(uid, other, { focus: focus as ChatRoom }).topics.map((t) => t.room);
    expect(rooms("client", "siosia", `appt:${theirs.id}`)).toEqual([]); // another client's appointment with the same person
    expect(rooms("client", "other", `appt:${theirs.id}`)).toEqual([]); // not a party at all
    expect(rooms("client", "siosia", `appt:${declined.id}`)).toEqual([]); // declined: no room
    expect(rooms("d1", "client", `ride:${b.id}`)).toEqual([]); // a removed driver
    expect(rooms("client", "siosia", "appt:nope")).toEqual([]);
    expect(rooms("client", "siosia", `appt:${mine.id}`)).toEqual([`appt:${mine.id}`]);
    // a family member of the client is no party of the client's rooms
    user("mum", "Anna");
    at((e) => e.inviteToFamily("client", pub("mum")));
    at((e) => e.answerInvite("mum", e.family("mum").incoming[0].id, "join"));
    expect(rooms("mum", "siosia", `appt:${mine.id}`)).toEqual([]);
  });
});

describe("Messages with General threads (2.17: FR-387, V125)", () => {
  it("lists a General-only person in the 2.15 shape", () => {
    completed("client", "d1");
    const g = dm("client", "d1");
    expect(chats("d1")).toEqual([]); // an empty thread lists nobody
    send("client", g, "Thanks for the ride");
    const [x] = chats("d1");
    expect(x).toMatchObject({ party: pub("client"), unread: 1, last: { text: "Thanks for the ride", mine: false, room: g, topic: { kind: "general", serviceId: null } } });
    expect(x.rooms).toEqual([{ room: g, topic: { kind: "general", serviceId: null, at: x.rooms[0].topic.at }, at: x.last.at, unread: 1, open: true }]);
    expect(at((e) => e.chat("d1", g, true))).toMatchObject({ open: true, unread: 0, other: { nickname: "Toria" } });
  });
});

describe("retention, merge and deletion (2.17: V126)", () => {
  it("General messages go after 12 months; an empty old thread too", () => {
    completed("client", "d1");
    const g = dm("client", "d1");
    send("client", g, "old");
    now += 11 * 30 * DAY;
    send("d1", g, "newer");
    now += 2 * 30 * DAY;
    expect(at((e) => e.chat("client", g)).messages.map((m) => m.text)).toEqual(["newer"]);
    now += 12 * 30 * DAY;
    at((e) => e.sweep());
    expect(db.directThreads).toEqual({});
  });

  it("merging two accounts that both have a thread with the same person joins them", () => {
    completed("client", "d1");
    completed("other", "d1");
    const g1 = dm("client", "d1");
    const g2 = dm("other", "d1");
    send("client", g1, "from client");
    now += MIN;
    send("other", g2, "from other");
    expect(at((e) => e.mergeAccounts("other", "client", "operator"))).toBe("merge");
    expect(Object.keys(db.directThreads ?? {})).toHaveLength(1);
    const c = conv("d1", "client");
    const general = c.topics.find((t) => t.kind === "general")!;
    expect(general.room).toBe(g1);
    expect(general.messages.map((m) => [m.text, m.room])).toEqual([
      ["from client", g1],
      ["from other", g1]
    ]);
    expect(code(() => at((e) => e.chat("d1", g2)))).toBe("not_found");
  });

  it("a thread between the two merged accounts goes; deleting a profile removes its threads", () => {
    completed("d1", "d2");
    const g = dm("d1", "d2");
    send("d1", g, "hi");
    at((e) => e.mergeAccounts("d2", "d1", "operator"));
    expect(db.directThreads).toEqual({});
    expect(db.messages!.filter((m) => m.room === g)).toEqual([]);
    completed("client", "d1");
    const g2 = dm("d1", "client");
    send("d1", g2, "bye");
    at((e) => e.deleteProfile("d1"));
    expect(code(() => at((e) => e.chat("client", g2)))).toBe("not_found");
    expect(db.directThreads).toEqual({});
    expect(db.messages!.filter((m) => m.room === g2)).toEqual([]);
  });
});

describe("2.17 part 2: what a topic shows and History in pages (FR-388, FR-390, FR-391, FR-392, V128, V129)", () => {
  it("a room's thread names whose conversation it is (party: their public id)", () => {
    const a = appt("client", "siosia");
    expect(at((e) => e.chat("client", `appt:${a.id}`)).party).toBe(pub("siosia"));
    expect(at((e) => e.chat("siosia", `appt:${a.id}`)).party).toBe(pub("client"));
  });

  it("a topic carries its end, its counts and the thin lines of what happened, oldest first", () => {
    const a = appt("client", "siosia", 180);
    const room: ChatRoom = `appt:${a.id}`;
    now += MIN;
    send("siosia", room, "hello");
    now += MIN;
    at((e) => e.proposeChange("client", a.id, { kind: "move", startsAt: a.startsAt + 60 * MIN, note: "dentist" }));
    now += MIN;
    at((e) => e.answerChange("siosia", a.id, "accept"));
    (db.updates ??= []).push(
      { id: "u1", appointmentId: a.id, author: "siosia", kidId: null, kidName: null, text: "lunch", photoPath: null, createdAt: now },
      { id: "u2", appointmentId: a.id, author: "siosia", kidId: null, kidName: null, text: "", photoPath: "kids/x.jpg", createdAt: now }
    );
    const t = conv("client", "siosia").topics.find((x) => x.room === room)!;
    expect(t.endsAt).toBe(a.startsAt + 60 * MIN + 180 * MIN);
    expect([t.count, t.updates, t.photos]).toEqual([1, 2, 1]);
    expect(t.events!.map((e) => [e.kind, e.by, e.note, e.change?.status ?? null])).toEqual([
      ["requested", "me", "", null],
      ["accepted", "them", "", null],
      ["change", "me", "dentist", "accepted"]
    ]);
    expect(t.events![2].change).toEqual({ kind: "move", status: "accepted", startsAt: a.startsAt + 60 * MIN, durationMin: 180, minutes: null });
    // seen from the other side
    const s = conv("siosia", "client").topics.find((x) => x.room === room)!;
    expect(s.events!.map((e) => e.by)).toEqual(["them", "me", "them"]);
  });

  it("a cancelled appointment says who cancelled and why; a settled one when", () => {
    const a = appt("client", "siosia", 180);
    now += MIN;
    at((e) => e.cancelAppointment("siosia", a.id, "sick"));
    let t = conv("client", "siosia").topics.find((x) => x.room === `appt:${a.id}`)!;
    expect(t.status).toBe("cancelled");
    expect(t.events!.at(-1)).toEqual({ kind: "cancelled", at: now, by: "them", note: "sick", change: null });
    const b = appt("client", "siosia", 240);
    db.appointments![b.id].settledAt = now + 5 * MIN;
    t = conv("client", "siosia").topics.find((x) => x.room === `appt:${b.id}`)!;
    expect(t.events!.at(-1)).toEqual({ kind: "settled", at: now + 5 * MIN, by: null, note: "", change: null });
    const r = completed("client", "d1");
    db.rides[r].settledAt = now;
    send("client", `ride:${r}`, "thanks");
    const rt = conv("client", "d1").topics.find((x) => x.room === `ride:${r}`)!;
    expect([rt.endsAt, rt.updates, rt.photos, rt.events]).toEqual([null, 0, 0, [{ kind: "settled", at: now, by: null, note: "", change: null }]]);
  });

  it("2.19 (FR-410): a topic names its series — an appointment's own, a ride's through its appointment; null when single (twin of SQL)", () => {
    const a = appt("client", "siosia", 60);
    const room = `appt:${a.id}` as const;
    send("siosia", room, "hi");
    expect(conv("client", "siosia").topics.find((x) => x.room === room)!.seriesId).toBeNull();
    db.appointments![a.id].seriesId = "s1";
    expect(conv("client", "siosia").topics.find((x) => x.room === room)!.seriesId).toBe("s1");
    const r = completed("client", "d1");
    send("client", `ride:${r}`, "thanks");
    expect(conv("client", "d1").topics.find((x) => x.room === `ride:${r}`)!.seriesId).toBeNull();
    db.rides[r].appointmentId = a.id;
    expect(conv("client", "d1").topics.find((x) => x.room === `ride:${r}`)!.seriesId).toBe("s1");
  });

  it("History in pages: newest first, `limit` at a time, never split inside one millisecond, `more` until the end", () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const a = appt("client", "siosia", 60 + i * 60);
      ids.push(a.id);
      Object.assign(db.appointments![a.id], { status: "done", endedAt: now });
    }
    // two at the same start: one page never splits them
    db.appointments![ids[1]].startsAt = db.appointments![ids[2]].startsAt;
    const page = (before: number | null, limit: number) => at((e) => e.timelinePage("client", { before, limit }));
    const p1 = page(null, 2);
    expect(p1.items.map((i) => (i.kind === "appointment" ? i.appointment.id : i.ride.id))).toEqual([ids[4], ids[3]]);
    expect(p1.more).toBe(true);
    const p2 = page(p1.items.at(-1)!.at, 1);
    expect(p2.items).toHaveLength(2);
    expect(p2.more).toBe(true);
    const p3 = page(p2.items.at(-1)!.at, 50);
    expect(p3.items.map((i) => (i.kind === "appointment" ? i.appointment.id : ""))).toEqual([ids[0]]);
    expect(p3.more).toBe(false);
    // the default page is the whole timeline here, as timeline() has it
    expect(page(null, 50).items.map((i) => i.at)).toEqual(at((e) => e.timeline("client")).map((i) => i.at));
    expect(code(() => at((e) => e.timelinePage("nobody", {})))).not.toBe("ok");
  });
});

describe("review of 2.17: realms, one person, the folds, the event lines, reactions", () => {
  const phones = (...ids: string[]) => ids.forEach((n) => at((e) => e.joinMaster(n, "nanny-token", `dev-${n}`, "en")));
  const reactions = () => pushes.filter((p) => p.kind === "reaction").map((p) => p.userId).sort();

  it("a room shared before one side moved to the sandbox still opens its conversation — nothing more", () => {
    const a = appt("client", "siosia");
    send("siosia", `appt:${a.id}`, "See you");
    (db.sandbox ??= {}).siosia = true;
    expect(at((e) => e.chat("client", `appt:${a.id}`)).party).toBe(pub("siosia"));
    const c = conv("client", "siosia");
    expect(c.topics.map((t) => t.room)).toEqual([`appt:${a.id}`]);
    expect(c.canDirect).toBe(false);
    expect(code(() => dm("client", "siosia"))).toBe("not_found");
    // nothing shared: another realm stays not_found
    expect(code(() => conv("client", "other"))).toBe("ok");
    (db.sandbox ??= {}).other = true;
    expect(code(() => conv("client", "other"))).toBe("not_found");
  });

  it("a stranger's conversation has no photo; a revoked member without a shared room is not_found", () => {
    db.users.other.photoPath = "profile/other/p.jpg";
    db.users.siosia.photoPath = "profile/siosia/p.jpg";
    db.photos = { "profile/other/p.jpg": "data:o", "profile/siosia/p.jpg": "data:s" };
    expect(conv("client", "other").other.photo).toBeNull();
    appt("client", "siosia");
    expect(conv("client", "siosia").other.photo).not.toBeNull();
    delete db.members.other;
    expect(code(() => conv("client", "other"))).toBe("not_found");
  });

  it("a General thread between two accounts that became one person is gone everywhere", () => {
    phones("n1");
    completed("other", "d1");
    at((e) => e.joinMaster("n2", "nanny-token", "dev-n2", "en"));
    const id = "t-self";
    (db.directThreads ??= {})[id] = { id, a: "n1", b: "other", createdAt: now };
    send("n1", `dm:${id}`, "hi");
    expect(unread("other")).toBe(1);
    // an ops step makes "other" a phone of the same master profile
    db.users.other.masterId = "nanny";
    expect(code(() => at((e) => e.chat("n1", `dm:${id}`)))).toBe("not_found");
    expect(chats("n1")).toEqual([]);
    expect(chats("other")).toEqual([]);
    expect(unread("other")).toBe(0);
  });

  it("a phone joining another master profile leaves its General threads with the person it was", () => {
    phones("n1", "n2");
    at((e) => e.joinMaster("m1", "mama-token", "dev-m1", "en"));
    const a = appt("client", "n1");
    const g = dm("n1", "client");
    send("client", g, "for the nanny");
    // n1 becomes Mama: the thread stays the nanny's (n2), Mama's phones never read it
    at((e) => e.joinMaster("n1", "mama-token", "dev-n1", "en", true));
    expect(chats("m1")).toEqual([]);
    expect(chats("n1").filter((x) => x.rooms.some((r) => r.room === g))).toEqual([]);
    expect(conv("n2", "client").topics.find((t) => t.kind === "general")!.messages.map((m) => m.text)).toEqual(["for the nanny"]);
    expect(at((e) => e.chat("client", g)).messages).toHaveLength(1);
    void a;
    // an account with a profile of its own: its threads go
    completed("other", "d1");
    const g2 = dm("other", "d1");
    send("d1", g2, "hello");
    at((e) => e.joinMaster("other", "mama-token", "dev-other", "en", true));
    expect(db.directThreads?.[g2.slice(3)]).toBeUndefined();
    expect(chats("m1")).toEqual([]);
  });

  it("a master profile's sandbox phone never reads, writes or hears a real General thread", () => {
    phones("n1", "n2");
    appt("client", "n1");
    const g = dm("n1", "client");
    (db.sandbox ??= {}).n2 = true;
    pushes = [];
    send("client", g, "real words");
    expect(pushes.filter((p) => p.kind === "chat_message").map((p) => p.userId)).toEqual(["n1"]);
    expect(code(() => at((e) => e.chat("n2", g)))).toBe("not_found");
    expect(code(() => send("n2", g, "from the sandbox"))).toBe("not_found");
    expect(chats("n2")).toEqual([]);
    expect(unread("n2")).toBe(0);
    expect(conv("n1", "client").topics.some((t) => t.kind === "general")).toBe(true);
  });

  it("unreadBefore keeps what the first open just marked read (the fold); the next call has none", () => {
    const a = appt("client", "siosia");
    send("siosia", `appt:${a.id}`, "Zosia had a fever, please call");
    const first = conv("client", "siosia", { markRead: true }).topics.find((t) => t.room === `appt:${a.id}`)!;
    expect([first.unread, first.unreadBefore]).toEqual([0, 1]);
    const next = conv("client", "siosia", { markRead: true }).topics.find((t) => t.room === `appt:${a.id}`)!;
    expect([next.unread, next.unreadBefore]).toEqual([0, 0]);
  });

  it("a length change's line carries the start then and the length asked for (as stored in SQL)", () => {
    const a = appt("client", "siosia", 180);
    Object.assign(db.appointments![a.id], { startsAt: now - 30 * MIN });
    at((e) => e.proposeChange("siosia", a.id, { kind: "length", minutes: 240, note: "" }));
    const ev = conv("client", "siosia").topics.find((t) => t.room === `appt:${a.id}`)!.events!.find((e) => e.kind === "change")!;
    expect(ev.change).toEqual({ kind: "length", status: "proposed", startsAt: now - 30 * MIN, durationMin: 240, minutes: 240 });
  });

  it("a settled line carries the comment the other side answered the dobry Pancio with", () => {
    const b = appt("client", "siosia", 240);
    (db.settlements ??= []).push({ id: "s1", kind: "settle", byUser: "client", withUser: "siosia", fromParty: "p:client", toParty: "p:siosia", amount: 10, itemCount: 1, createdAt: now, comment: "cash, thanks", commentBy: "siosia", commentAt: now });
    Object.assign(db.appointments![b.id], { settledAt: now + 5 * MIN, settlementId: "s1" });
    const t = conv("client", "siosia").topics.find((x) => x.room === `appt:${b.id}`)!;
    expect(t.events!.at(-1)).toEqual({ kind: "settled", at: now + 5 * MIN, by: null, note: "cash, thanks", change: null });
  });

  it("a reaction to a General message reaches every phone of its person, once per reacting person", () => {
    phones("n1", "n2");
    appt("client", "n1");
    const g = dm("client", "n1");
    const theirs = send("n1", g, "from the nanny");
    const mine = send("client", g, "from Toria");
    pushes = [];
    at((e) => e.reactMessage("client", theirs.id, "❤️"));
    expect(reactions()).toEqual(["n1", "n2"]);
    pushes = [];
    at((e) => e.reactMessage("n1", mine.id, "👍"));
    expect(reactions()).toEqual(["client"]);
    pushes = [];
    at((e) => e.reactMessage("n2", mine.id, "❤️")); // the nanny's other phone: told already
    expect(reactions()).toEqual([]);
  });
});
