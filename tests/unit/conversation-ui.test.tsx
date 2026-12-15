// 2.17 part 2 → 2.19 — the screens of one conversation per person (FR-388–393, FR-410, V127–V130,
// V146): the conversation as one chat (day dividers, a label where an event started, a series
// labelled once, Show earlier, search), where the input writes (the room I came from, the nearest
// open event, General about a closed one, General made on first use, why one cannot write), the entry
// points (Messages, chat buttons, a link to a room and a gone room, Message on a family member),
// APT-14 (C3 stays mounted under its chat) and History in pages with its search. A fake backend, EN and PL.

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PanelStack } from "../../src/App";
import type { Backend } from "../../src/backend/types";
import { ChatButton } from "../../src/components/ChatSheet";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import type {
  AppointmentView,
  ChatEntry,
  ChatMessage,
  ChatThread,
  Conversation,
  ConversationTopic,
  FamilyView,
  HistoryItem,
  Lang,
  Profile,
  PublicProvider,
  SessionFeed
} from "../../src/core/types";
import { ServerError } from "../../src/core/types";
import { I18nProvider } from "../../src/i18n";
import { buildTimeline, ConversationPanel, defaultTarget, eventText, mergePage, orderTopics } from "../../src/screens/Conversation";
import { FamilyPanel } from "../../src/screens/Family";
import { HistoryScreen, mergeHistory } from "../../src/screens/HistoryScreen";
import { MessagesPanel } from "../../src/screens/Messages";
import { AppStore, conversationArg, PanelSlotContext, parseConversationArg, StoreContext } from "../../src/state/store";
import { SessionFeedSection } from "../../src/components/SessionFeed";
import { translator } from "../../src/i18n";

afterEach(() => {
  vi.useRealTimers();
});

const PROFILE = { userId: "u", nickname: "Toria", language: "en", publicId: "pub-toria", photo: null, icon: null, masterId: null, masterRole: null, home: null } as unknown as Profile;
const MY = { toAnswer: 0, planned: 0, nextPlanned: null, openBookings: 0, openRequests: 0, unreadChats: 0, familyPending: 0, unreadNotifications: 0, ride: null };
const CONFIG = { ...DEFAULT_CONFIG, services: DEFAULT_SERVICES };
const without = (...f: string[]) => ({ ...CONFIG, features: CONFIG.features!.filter((x) => !f.includes(x)) });

function setup(lang: Lang, ui: ReactNode, backend: Partial<Backend>, extra: Record<string, unknown> = {}) {
  const store = new AppStore();
  store.backend = backend as Backend;
  (store as unknown as { snap: object }).snap = {
    ...store.get(),
    phase: "ready",
    lang,
    profile: { ...PROFILE, language: lang },
    deployment: CONFIG,
    cfg: { backend: "mock" },
    my: MY,
    ...extra
  };
  return {
    store,
    ...render(
      <StoreContext.Provider value={store}>
        <I18nProvider lang={lang}>{ui}</I18nProvider>
      </StoreContext.Provider>
    )
  };
}

const H = 3600_000;
const SIOSIA = { nickname: "Siosia", rating: { mean: 4.8, count: 5 }, icon: null };
/** Local wall-clock times, so the words do not depend on the machine's time zone. */
const OLD = new Date(2026, 9, 26, 16).getTime(); // Mon 26 Oct 16:00
const NEXT = new Date(2026, 10, 3, 16).getTime(); // Tue 3 Nov 16:00

const msg = (id: string, room: string, text: string, sentAt: number, over: Partial<ChatMessage & { later: boolean }> = {}) =>
  ({ id, room, mine: false, text, sentAt, readAt: null, reactions: [], later: false, ...over }) as ConversationTopic["messages"][number];

function topic(over: Partial<ConversationTopic> & Pick<ConversationTopic, "room" | "kind">): ConversationTopic {
  const at = over.startsAt ?? NEXT;
  return {
    title: { kind: over.kind === "appointment" ? "appt" : over.kind, serviceId: over.kind === "appointment" ? "childcare" : null, at },
    status: over.kind === "general" ? null : "planned",
    startsAt: over.kind === "general" ? null : at,
    endsAt: over.kind === "appointment" ? at + 3 * H : null,
    appointmentId: null,
    rideId: null,
    open: true,
    unread: 0,
    messages: [],
    count: over.messages?.length ?? 0,
    updates: 0,
    photos: 0,
    events: [],
    ...over
  } as ConversationTopic;
}

const now = Date.now();
/** A closed appointment (folded), an open one, General and a ride today (nearest to now). */
function conversation(over: Partial<Conversation> = {}): Conversation {
  return {
    party: "pub-siosia",
    other: SIOSIA,
    more: false,
    canDirect: true,
    writable: ["appt:a1", "ride:r1", "dm:g1"],
    topics: [
      topic({
        room: "appt:a0",
        kind: "appointment",
        appointmentId: "a0",
        startsAt: OLD,
        status: "done",
        open: false,
        count: 5,
        photos: 2,
        updates: 3,
        messages: [msg("m0", "appt:a0", "See you at four", now - 10 * 24 * H)],
        events: [
          { kind: "requested", at: OLD - 48 * H, by: "me", note: "Zosia has a cold", change: null },
          { kind: "accepted", at: OLD - 47 * H, by: "them", note: "", change: null },
          { kind: "change", at: OLD - 30 * H, by: "them", note: "bus is late", change: { kind: "move", status: "accepted", startsAt: OLD, durationMin: 180, minutes: null } },
          { kind: "settled", at: OLD + 20 * 24 * H, by: null, note: "", change: null }
        ]
      }),
      topic({ room: "appt:a1", kind: "appointment", appointmentId: "a1", startsAt: NEXT, messages: [msg("m1", "appt:a1", "Is 4 ok?", now - H)] }),
      topic({ room: "dm:g1", kind: "general", messages: [msg("m2", "dm:g1", "Thanks for everything", now - 30 * 60_000, { mine: true })] }),
      topic({ room: "ride:r1", kind: "ride", rideId: "r1", startsAt: now + 2 * H, status: "planned" })
    ],
    ...over
  };
}

const feed = (items: SessionFeed["items"]): SessionFeed => ({ appointmentId: "a0", open: false, items });

function convBackend(c: Conversation = conversation(), over: Partial<Backend> = {}) {
  const sent: ChatMessage = { id: "new", room: "dm:g1", mine: true, text: "x", sentAt: now, readAt: null, reactions: [] };
  return {
    conversation: vi.fn(async () => c),
    updates: vi.fn(async () =>
      feed([{ id: "u1", appointmentId: "a0", author: SIOSIA, mine: false, kid: { id: "k1", name: "Zosia" }, text: "Ate all her lunch", photo: "data:image/jpeg;base64,AAAA", createdAt: OLD + H, reactions: [] }])
    ),
    sendMessage: vi.fn(async (room: string, text: string) => ({ ...sent, room, text }) as ChatMessage),
    directRoom: vi.fn(async () => "dm:g1"),
    onMessage: vi.fn(() => () => {}),
    chat: vi.fn(async (room: string) => ({ room, other: SIOSIA, party: "pub-siosia", messages: [], open: true, unread: 0 }) as unknown as ChatThread),
    ...over
  } as Partial<Backend> & { conversation: ReturnType<typeof vi.fn>; sendMessage: ReturnType<typeof vi.fn> };
}

const shown = () => screen.findByTestId("conv-thread");
const target = () => screen.getByTestId("chat-input").getAttribute("data-target");
const rowsOf = () =>
  [...screen.getByTestId("conv-thread").children].filter((el) => !el.classList.contains("chat-end")).map((el) => {
    const id = el.getAttribute("data-testid");
    return id === "conv-day" ? `day:${el.textContent}` : id === "conv-start" ? `start:${el.getAttribute("data-room")}` : `msg:${el.querySelector(".chat-bubble")?.textContent}`;
  });

describe("the conversation as one chat (FR-410, V146)", () => {
  it("one scroll, oldest on top: a divider per day, a label where an event started, messages of every room in time order", async () => {
    const b = convBackend();
    const { store } = setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia" });
    await shown();
    expect(await screen.findByRole("dialog", { name: "Siosia" })).toBeInTheDocument();
    const rows = rowsOf();
    // both appointments started (a label each, in time order); the ride (in 2 h) has not started yet
    expect(rows.filter((r) => r.startsWith("start:"))).toEqual(["start:appt:a0", "start:appt:a1"]);
    expect(rows.filter((r) => r.startsWith("msg:"))).toEqual(["msg:See you at four", "msg:Is 4 ok?", "msg:Thanks for everything"]);
    expect(rows.indexOf("start:appt:a0")).toBeLessThan(rows.indexOf("msg:See you at four"));
    expect(rows[0]).toMatch(/^day:Mon,? 26 Oct/);
    expect(screen.getAllByTestId("conv-day").at(-1)).toHaveTextContent("Today");
    expect(screen.getAllByTestId("conv-start")[0]).toHaveTextContent("Childcare · 16:00–19:00");
    // no topics, folds or chips any more
    expect(screen.queryByTestId("conv-topic")).toBeNull();
    expect(screen.queryByTestId("conv-topic-chip")).toBeNull();
    // read while in front: every room at once
    expect(b.conversation).toHaveBeenCalledWith("pub-siosia", { markRead: true, limit: undefined, focus: null });
    // the label opens the appointment
    await userEvent.click(within(screen.getAllByTestId("conv-start")[0]).getByRole("button"));
    expect(store.get().panel).toBe("appointment");
    expect(store.get().panelArg).toBe("a0");
    expect(store.get().under).toEqual([{ panel: "conversation", arg: "p:pub-siosia" }]);
  });

  it("buildTimeline: a series is labelled once, at its first started appointment (its rides too); cancelled and future events are not", () => {
    const D = 24 * H;
    const t0 = new Date(2026, 9, 5, 16).getTime();
    const s = (room: ConversationTopic["room"], kind: "appointment" | "ride", at: number, over: Partial<ConversationTopic> = {}) =>
      topic({ room, kind, startsAt: at, open: false, status: "done", seriesId: "s1", ...over });
    const rows = buildTimeline(
      [
        s("ride:r0", "ride", t0 - H),
        s("appt:l1", "appointment", t0, { messages: [msg("x1", "appt:l1", "lesson one", t0 + H)] }),
        s("appt:l2", "appointment", t0 + 7 * D, { messages: [msg("x2", "appt:l2", "lesson two", t0 + 7 * D + H)] }),
        topic({ room: "appt:c1", kind: "appointment", startsAt: t0 + D, status: "cancelled", open: false }),
        topic({ room: "appt:f1", kind: "appointment", startsAt: now + D })
      ],
      now
    );
    expect(rows.filter((r) => r.kind === "start").map((r) => (r.kind === "start" ? [r.topic.room, r.series] : null))).toEqual([["appt:l1", true]]);
    expect(rows.map((r) => r.kind)).toEqual(["day", "start", "msg", "day", "msg"]);
    // a search: messages only
    expect(buildTimeline([s("appt:l2", "appointment", t0, { messages: [msg("x2", "appt:l2", "lesson two", t0 + H)] })], now, "two").map((r) => r.kind)).toEqual(["day", "msg"]);
  });

  it("a series label in words, EN and PL", async () => {
    const at = now - 2 * H;
    const c = conversation({ topics: [topic({ room: "appt:l1", kind: "appointment", appointmentId: "l1", startsAt: at, status: "now", seriesId: "s1", title: { kind: "appt", serviceId: "learning", at } })] });
    const first = setup("en", <ConversationPanel />, convBackend(c), { panel: "conversation", panelArg: "p:pub-siosia" });
    expect(await screen.findByTestId("conv-start")).toHaveTextContent(/^Learning · series · /);
    first.unmount();
    setup("pl", <ConversationPanel />, convBackend(c), { panel: "conversation", panelArg: "p:pub-siosia" });
    expect(await screen.findByTestId("conv-start")).toHaveTextContent(/^Nauka · seria · /);
  });

  it("Show earlier pages back before the oldest message shown, and the older messages join the top", async () => {
    const older = conversation({
      more: false,
      topics: [topic({ room: "appt:a9", kind: "appointment", appointmentId: "a9", startsAt: OLD - 30 * 24 * H, status: "done", open: false, count: 1, messages: [msg("m9", "appt:a9", "long ago", now - 40 * 24 * H)] })]
    });
    const conv = vi.fn(async (_p: string, o: { before?: number }) => (o?.before ? older : conversation({ more: true })));
    setup("en", <ConversationPanel />, convBackend(conversation(), { conversation: conv as unknown as Backend["conversation"] }), { panel: "conversation", panelArg: "p:pub-siosia" });
    await shown();
    await userEvent.click(screen.getByTestId("conv-earlier"));
    expect(conv).toHaveBeenLastCalledWith("pub-siosia", { before: now - 10 * 24 * H });
    await waitFor(() => expect(rowsOf().filter((r) => r.startsWith("msg:"))[0]).toBe("msg:long ago"));
    expect(screen.queryByTestId("conv-earlier")).toBeNull();
  });

  it("search filters the messages loaded; Search everything fetches the rest first; PL words", async () => {
    const conv = vi.fn(async (_p: string, o: { before?: number }) =>
      o?.before
        ? conversation({ more: false, topics: [topic({ room: "appt:a9", kind: "appointment", appointmentId: "a9", startsAt: OLD - 30 * 24 * H, open: false, status: "done", messages: [msg("m9", "appt:a9", "cztery godziny", now - 40 * 24 * H)] })] })
        : conversation({ more: true })
    );
    setup("pl", <ConversationPanel />, convBackend(conversation(), { conversation: conv as unknown as Backend["conversation"] }), { panel: "conversation", panelArg: "p:pub-siosia" });
    await shown();
    await userEvent.type(screen.getByTestId("conv-search"), "cztery");
    expect(await screen.findByTestId("conv-no-match")).toHaveTextContent("Nic nie pasuje.");
    await userEvent.click(screen.getByTestId("conv-load-all"));
    await waitFor(() => expect(rowsOf().filter((r) => r.startsWith("msg:"))).toEqual(["msg:cztery godziny"]));
    expect(screen.queryByTestId("conv-start")).toBeNull();
  });

  it("event lines in words, from either side", () => {
    const t = translator("en");
    const when = () => "Wed 4 Nov, 16:00";
    const dm = () => "16 Nov";
    const ch = (status: "proposed" | "accepted" | "declined", kind: "move" | "length" = "move") => ({ kind, status, startsAt: 0, durationMin: 180, minutes: kind === "length" ? 210 : null });
    expect(eventText({ kind: "change", at: 0, by: "me", note: "", change: ch("proposed") }, "Siosia", t, when, dm)).toBe("You proposed Wed 4 Nov, 16:00");
    expect(eventText({ kind: "change", at: 0, by: "them", note: "", change: ch("proposed") }, "Siosia", t, when, dm)).toBe("Siosia proposed Wed 4 Nov, 16:00");
    expect(eventText({ kind: "change", at: 0, by: "them", note: "", change: ch("declined") }, "Siosia", t, when, dm)).toBe("Change to Wed 4 Nov, 16:00 declined");
    expect(eventText({ kind: "change", at: 0, by: "them", note: "", change: ch("accepted", "length") }, "Siosia", t, when, dm)).toBe("Length changed to 210 min");
    expect(eventText({ kind: "change", at: 0, by: "them", note: "", change: ch("proposed", "length") }, "Siosia", t, when, dm)).toBe("Siosia proposed a length of 210 min");
    expect(eventText({ kind: "accepted", at: 0, by: "them", note: "", change: null }, "Roman", translator("pl"), when, dm)).toBe("Przyjęte przez: Roman");
    expect(eventText({ kind: "requested", at: 0, by: "them", note: "", change: null }, "Roman", translator("pl"), when, dm)).toBe("Prośba od: Roman");
    expect(eventText({ kind: "cancelled", at: 0, by: "system", note: "", change: null }, "Siosia", t, when, dm)).toBe("Cancelled");
    expect(eventText({ kind: "cancelled", at: 0, by: "them", note: "", change: null }, "Siosia", t, when, dm)).toBe("Siosia cancelled");
    expect(eventText({ kind: "settled", at: 0, by: null, note: "", change: null }, "Siosia", translator("pl"), when, dm)).toBe("Rozliczone 16 Nov");
  });
});

describe("writing (FR-389): where the input writes", () => {
  it("into the room I came from while it is open", async () => {
    const b = convBackend();
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia@appt:a1" });
    await shown();
    expect(target()).toBe("appt:a1|");
    await userEvent.type(screen.getByTestId("chat-input"), "See you{Enter}");
    expect(b.sendMessage).toHaveBeenCalledWith("appt:a1", "See you", null);
    expect(await screen.findByText("See you")).toBeInTheDocument();
  });

  it("else the open event nearest to now", async () => {
    const b = convBackend();
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia" });
    await shown();
    expect(target()).toBe("ride:r1|");
    await userEvent.type(screen.getByTestId("chat-input"), "On my way{Enter}");
    expect(b.sendMessage).toHaveBeenCalledWith("ride:r1", "On my way", null);
  });

  it("came from a closed appointment: General about it — and the message shows in the chat", async () => {
    const b = convBackend();
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia@appt:a0" });
    await shown();
    expect(target()).toBe("general|appt:a0");
    await userEvent.type(screen.getByTestId("chat-input"), "Forgot her scarf{Enter}");
    expect(b.sendMessage).toHaveBeenCalledWith("dm:g1", "Forgot her scarf", "appt:a0");
    expect(await screen.findByText("Forgot her scarf")).toBeInTheDocument();
  });

  it("General made on first use (siosia_direct_room); not allowed → the server's reason", async () => {
    const c = conversation({ writable: ["appt:a1"], topics: conversation().topics.filter((x) => x.kind !== "general" && x.room !== "ride:r1") });
    const directRoom = vi.fn(async () => "dm:new" as const);
    const b = convBackend(c, { directRoom });
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia@general" });
    await shown();
    expect(target()).toBe("general|");
    await userEvent.type(screen.getByTestId("chat-input"), "Hello{Enter}");
    expect(directRoom).toHaveBeenCalledWith("pub-siosia");
    expect(b.sendMessage).toHaveBeenCalledWith("dm:new", "Hello", null);
    await waitFor(() => expect(b.conversation).toHaveBeenCalledTimes(2)); // the new room comes with the next page
    directRoom.mockRejectedValueOnce(new ServerError("no_thread"));
    await userEvent.type(screen.getByTestId("chat-input"), "Again{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("You can write to this person once you share");
  });

  it("nothing to write in: one line says why — the server's rule, or (without General) the 24 h window", async () => {
    const closed = conversation({ writable: [], canDirect: false, topics: [conversation().topics[0]] });
    const first = setup("en", <ConversationPanel />, convBackend(closed), { panel: "conversation", panelArg: "p:pub-siosia" });
    expect(await screen.findByTestId("conv-why")).toHaveTextContent("You can write to this person once you share an appointment");
    expect(screen.getByTestId("chat-input")).toBeDisabled();
    first.unmount();
    setup("pl", <ConversationPanel />, convBackend({ ...closed, canDirect: true }), { panel: "conversation", panelArg: "p:pub-siosia", deployment: without("direct") });
    expect(await screen.findByTestId("conv-why")).toHaveTextContent("Nic w rozmowie z: Siosia nie jest teraz otwarte do pisania");
  });

  it("defaultTarget: came from a closed topic → General about it; nothing open and no General → nowhere", () => {
    const c = conversation();
    expect(defaultTarget(c.topics, c.writable, "appt:a0", false, true, now)).toEqual({ room: "general", about: "appt:a0" });
    expect(defaultTarget(c.topics, c.writable, "appt:a0", false, false, now)).toEqual({ room: "ride:r1", about: null });
    expect(defaultTarget(c.topics, c.writable, "dm:g1", false, true, now)).toEqual({ room: "general", about: null });
    expect(defaultTarget(c.topics, [], null, false, false, now)).toBeNull();
  });

  it("pages merge: newer data wins, a message moved under its event leaves General, older pages keep `more`", () => {
    const first = mergePage(null, conversation({ more: true }), false);
    expect(first.cursor).toBe(now - 10 * 24 * H);
    const moved = conversation({ more: true, topics: [topic({ room: "appt:a1", kind: "appointment", messages: [msg("m2", "dm:g1", "Thanks for everything", now - 30 * 60_000, { later: true })] })] });
    const next = mergePage(first, moved, false);
    expect(next.topics.get("dm:g1")!.messages).toEqual([]);
    expect(next.topics.get("appt:a1")!.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(orderTopics(next.topics.values()).map((x) => x.room).at(-1)).toBe("ride:r1");
    const older = mergePage(next, conversation({ more: false, topics: [] }), true);
    expect(older.more).toBe(false);
    expect(mergePage(older, conversation({ more: true, topics: [topic({ room: "ride:r1", kind: "ride", messages: [msg("m5", "ride:r1", "x", now)] })] }), false).more).toBe(false);
  });
});

describe("entry points (FR-391)", () => {
  it("a chat button opens the conversation of the person at that room's topic (the room tells whose it is)", async () => {
    const b = convBackend();
    const { store } = setup("en", <ChatButton room="appt:a1" unread={1} />, b);
    await userEvent.click(screen.getByTestId("chat-open"));
    expect(store.get().panel).toBe("conversation");
    expect(store.get().panelArg).toBe("r:appt:a1");
  });

  it("r:<room>: asks the room whose it is, opens that person at the topic; a gone room says so; no person → the room's own thread", async () => {
    const b = convBackend();
    const first = setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "r:appt:a1" });
    await shown();
    expect(b.chat).toHaveBeenCalledWith("appt:a1", false);
    expect(target()).toBe("appt:a1|");
    first.unmount();
    const gone = setup("en", <ConversationPanel />, convBackend(conversation(), { chat: vi.fn(async () => Promise.reject(new ServerError("not_found"))) }), { panel: "conversation", panelArg: "r:ride:r7" });
    expect(await screen.findByTestId("chat-gone")).toHaveTextContent("the ride got another driver");
    gone.unmount();
    const thread = { room: "appt:a1", other: { nickname: "Deleted user", rating: { mean: null, count: 0 } }, party: null, messages: [], open: false, unread: 0 } as unknown as ChatThread;
    setup("en", <ConversationPanel />, convBackend(conversation(), { chat: vi.fn(async () => thread) }), { panel: "conversation", panelArg: "r:appt:a1" });
    expect(await screen.findByTestId("chat-sheet")).toBeInTheDocument();
  });

  it("a chat button for a closed appointment with no message: its label (asked for as the focus), the input on General about it", async () => {
    const done = topic({ room: "appt:a5", kind: "appointment", appointmentId: "a5", startsAt: OLD, status: "done", open: false, messages: [] });
    const c = conversation({ writable: ["dm:g1"], topics: [done, conversation().topics[2]] });
    const b = convBackend(c);
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "r:appt:a5" });
    await shown();
    expect(b.conversation).toHaveBeenCalledWith("pub-siosia", { markRead: true, limit: undefined, focus: "appt:a5" });
    expect(screen.queryByTestId("conv-focus-gone")).toBeNull();
    expect(screen.getByTestId("conv-start")).toHaveAttribute("data-room", "appt:a5");
    expect(target()).toBe("general|appt:a5");
    await userEvent.type(screen.getByTestId("chat-input"), "Thank you!{Enter}");
    expect(b.sendMessage).toHaveBeenCalledWith("dm:g1", "Thank you!", "appt:a5");
  });

  it("a link to a topic that is not there any more: the conversation, and one line about it", async () => {
    setup("en", <ConversationPanel />, convBackend(), { panel: "conversation", panelArg: "p:pub-siosia@ride:r7" });
    expect(await screen.findByTestId("conv-focus-gone")).toHaveTextContent("the ride got another driver");
  });

  it("Messages: a person opens their one conversation", async () => {
    const entry: ChatEntry = {
      party: "pub-siosia",
      other: SIOSIA,
      unread: 1,
      last: { text: "Thanks", at: now, mine: false, room: "dm:g1", topic: { kind: "general", serviceId: null, at: now } },
      rooms: [{ room: "dm:g1", topic: { kind: "general", serviceId: null, at: now }, at: now, unread: 1, open: true }]
    };
    const { store } = setup("en", <MessagesPanel />, { chats: async () => [entry] }, { panel: "messages", panelArg: null });
    const row = await screen.findByTestId("messages-person");
    expect(row).toHaveTextContent("General");
    await userEvent.click(row);
    expect(store.get().panel).toBe("conversation");
    expect(store.get().panelArg).toBe("p:pub-siosia");
  });

  it("Message on a family member opens General with them; not without the features", async () => {
    const person = (nickname: string, publicId: string) => ({ nickname, publicId, photo: null, icon: null, paint: null }) as unknown as PublicProvider;
    const fam: FamilyView = { id: "f1", members: [{ ...person("Toria", "pub-toria"), me: true, joinedAt: 0 }, { ...person("Roman", "pub-roman"), me: false, joinedAt: 1 }], invites: [], incoming: [] };
    const first = setup("en", <FamilyPanel />, { family: async () => fam, contracts: async () => [] }, { panel: "family" });
    const btn = await screen.findByTestId("family-message");
    expect(btn).toHaveAccessibleName("Message Roman");
    await userEvent.click(btn);
    expect(first.store.get().panel).toBe("conversation");
    expect(first.store.get().panelArg).toBe("p:pub-roman@general");
    first.unmount();
    setup("en", <FamilyPanel />, { family: async () => fam, contracts: async () => [] }, { panel: "family", deployment: without("direct") });
    await screen.findAllByText("Roman");
    expect(screen.queryByTestId("family-message")).toBeNull();
  });

  it("the panel argument: only well-formed parts pass", () => {
    expect(conversationArg("pub-1", "appt:a1")).toBe("p:pub-1@appt:a1");
    expect(conversationArg(null, "ride:r1")).toBe("r:ride:r1");
    expect(conversationArg("bad id", "ride:r1")).toBe("r:ride:r1");
    expect(conversationArg(null, "general")).toBeNull();
    expect(parseConversationArg("p:pub-1@general")).toEqual({ party: "pub-1", room: null, general: true });
    expect(parseConversationArg("p:pub-1@dm:t1")).toEqual({ party: "pub-1", room: "dm:t1", general: false });
    expect(parseConversationArg("r:nope")).toEqual({ party: null, room: null, general: false });
  });
});

describe("APT-14: C3 stays mounted under what opens over it (FR-393)", () => {
  const H24 = 24 * H;
  const done = {
    id: "a1",
    status: "done",
    role: "client",
    open: false,
    serviceId: "childcare",
    service: { name: DEFAULT_SERVICES[2].name, icon: DEFAULT_SERVICES[2].icon },
    startsAt: now - 5 * H,
    durationMin: 180,
    endsAt: now - 2 * H,
    place: null,
    note: "",
    price: null,
    currency: "PLN",
    client: { publicId: "pub-toria", nickname: "Toria", rating: { mean: null, count: 0 }, icon: null },
    provider: { publicId: "pub-siosia", ...SIOSIA },
    requestedAt: now - H24,
    answeredAt: now - H24,
    endedAt: now - 2 * H,
    cancelledBy: null,
    cancelReason: null,
    rides: [],
    reminders: [],
    myRating: null,
    series: null,
    calendar: { google: null, ics: null },
    kids: [],
    kidCount: 0,
    unread: 0,
    updateCount: 0,
    feedOpen: false,
    coming: null,
    rate: null,
    contractId: null,
    customPrice: false,
    actualMin: null,
    cost: null,
    tip: null,
    family: null,
    change: null
  } as unknown as AppointmentView;

  it("a draft in C3 survives its conversation opened over it and back", async () => {
    const b = { ...convBackend(), getAppointment: vi.fn(async () => done), notifications: async () => ({ items: [], unread: 0 }) };
    const { store } = setup("en", <PanelStack />, b);
    act(() => store.openPanel("appointment", "a1"));
    const rate = await screen.findByTestId("appt-rate");
    const box = within(rate).getByRole("textbox");
    await userEvent.type(box, "Lovely afternoon");
    act(() => store.openChat("appt:a1"));
    await shown();
    // C3 is still there, hidden
    expect(screen.getByTestId("panel-under")).toContainElement(box);
    expect(screen.getByTestId("panel-under")).not.toBeVisible();
    act(() => history.back());
    await waitFor(() => expect(store.get().panel).toBe("appointment"));
    expect(screen.queryByTestId("conversation")).toBeNull();
    expect(within(screen.getByTestId("appt-rate")).getByRole("textbox")).toHaveValue("Lovely afternoon");
    expect(b.getAppointment).toHaveBeenCalledTimes(1);
  });
});

describe("review of 2.17: links, the live feed, one copy, panels, the feed under a panel", () => {
  it("a General link opens at the event its newest reply is about, and the reply goes there too", async () => {
    const c = conversation();
    c.topics[0] = { ...c.topics[0], messages: [...c.topics[0].messages, msg("m7", "dm:g1", "Forgot her scarf?", now - 5 * 60_000, { later: true })] };
    setup("en", <ConversationPanel />, convBackend(c), { panel: "conversation", panelArg: "p:pub-siosia@dm:g1" });
    await shown();
    expect(target()).toBe("general|appt:a0");
    expect(screen.getByText("Forgot her scarf?")).toBeInTheDocument();
  });

  it("review of 2.19: a General link scrolls to the newest message of theirs there — not the event's label above", async () => {
    const seen: Element[] = [];
    // jsdom has no scrollIntoView: one that records what was scrolled to
    const had = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      value: function (this: Element) {
        seen.push(this);
      },
      configurable: true,
      writable: true
    });
    const spy = { mockRestore: () => (had ? Object.defineProperty(Element.prototype, "scrollIntoView", had) : delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView) };
    const c = conversation();
    c.topics[0] = { ...c.topics[0], messages: [...c.topics[0].messages, msg("m7", "dm:g1", "Forgot her scarf?", now - 5 * 60_000, { later: true })] };
    setup("en", <ConversationPanel />, convBackend(c), { panel: "conversation", panelArg: "p:pub-siosia@dm:g1" });
    await shown();
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen[0].textContent).toContain("Forgot her scarf?");
    spy.mockRestore();
  });

  it("live: one small page of the whole conversation per change (no thread per room); a message of theirs is announced", async () => {
    let changed: () => void = () => {};
    const onMyChanges = vi.fn((cb: () => void) => {
      changed = cb;
      return () => {};
    });
    const live = conversation({ topics: [topic({ room: "appt:a1", kind: "appointment", appointmentId: "a1", messages: [msg("m1", "appt:a1", "Is 4 ok?", now - H), msg("m9", "appt:a1", "Running late", now)] })] });
    const conv = vi.fn(async (_p: string, o: { limit?: number } = {}) => (o.limit === 20 ? live : conversation()));
    const b = convBackend(conversation(), { conversation: conv as unknown as Backend["conversation"], onMyChanges });
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia" });
    await shown();
    expect(onMyChanges).toHaveBeenCalledTimes(1);
    expect(b.onMessage).not.toHaveBeenCalled();
    act(() => changed());
    expect(await screen.findByText("Running late")).toBeInTheDocument();
    expect(conv).toHaveBeenCalledWith("pub-siosia", { markRead: true, limit: 20, focus: null });
    await waitFor(() => expect(screen.getByTestId("conv-announce")).toHaveTextContent("Siosia: Running late"));
    expect(screen.getByTestId("conv-thread")).not.toHaveAttribute("aria-live");
  });

  it("a chat button for a room of the conversation already open (or under C3) comes back to it — never a second copy", async () => {
    history.replaceState({ screen: "home" }, "");
    const b = { ...convBackend(), notifications: async () => ({ items: [], unread: 0 }), getAppointment: vi.fn(async () => Promise.reject(new ServerError("not_found"))) };
    const { store } = setup("en", <PanelStack />, b);
    act(() => store.openPanel("conversation", "p:pub-siosia"));
    await shown();
    act(() => store.openChat("appt:a1"));
    expect(store.get().panel).toBe("conversation");
    expect(store.get().panelArg).toBe("p:pub-siosia");
    expect(screen.getAllByTestId("conversation")).toHaveLength(1);
    act(() => store.openPanel("appointment", "a1"));
    act(() => store.openChat("ride:r1"));
    await waitFor(() => expect(store.get().panel).toBe("conversation"));
    expect(store.get().under).toEqual([]);
    expect(screen.getAllByTestId("conversation")).toHaveLength(1);
  });

  it("closeAllPanels: every panel goes, those under the top one too", async () => {
    history.replaceState({ screen: "home" }, "");
    const { store } = setup("en", <span />, {});
    act(() => store.openPanel("history"));
    act(() => store.openPanel("ride", "r1"));
    act(() => store.openPanel("chat", "ride:r1"));
    expect(store.get().under).toHaveLength(2);
    act(() => store.closeAllPanels());
    await waitFor(() => expect(store.get().panel).toBeNull());
    expect(store.get().under).toEqual([]);
  });

  it("C3's session feed under another panel stamps no presence; back on top it is seen", async () => {
    const updates = vi.fn(async () => ({ appointmentId: "a1", open: true, items: [] }) as SessionFeed);
    const a = { id: "a1", role: "client", status: "accepted", open: true, feedOpen: true, family: null, client: { nickname: "Toria" }, provider: { nickname: "Siosia" } } as unknown as AppointmentView;
    const ui = (top: boolean) => (
      <PanelSlotContext.Provider value={{ panel: "appointment", arg: "a1", top }}>
        <SessionFeedSection a={a} />
      </PanelSlotContext.Provider>
    );
    const { rerender, store } = setup("en", ui(false), { updates });
    await waitFor(() => expect(updates).toHaveBeenCalled());
    expect(updates.mock.calls.every((c) => (c as unknown[])[1] === false)).toBe(true);
    rerender(
      <StoreContext.Provider value={store}>
        <I18nProvider lang="en">{ui(true)}</I18nProvider>
      </StoreContext.Provider>
    );
    await waitFor(() => expect(updates).toHaveBeenLastCalledWith("a1", true));
  });
});

describe("History in pages and its search (FR-392, APP-5)", () => {
  const row = (id: string, at: number, nickname: string, place: string): HistoryItem =>
    ({
      kind: "appointment",
      at,
      appointment: {
        id,
        status: "done",
        role: "client",
        open: false,
        serviceId: "childcare",
        service: { name: DEFAULT_SERVICES[2].name, icon: DEFAULT_SERVICES[2].icon },
        startsAt: at,
        durationMin: 60,
        endsAt: at + H,
        place: { lat: 52, lng: 21, label: place },
        note: "",
        price: null,
        currency: "PLN",
        client: { publicId: "pub-toria", nickname: "Toria", rating: { mean: null, count: 0 } },
        provider: { publicId: `pub-${id}`, nickname, rating: { mean: null, count: 0 } },
        requestedAt: at,
        answeredAt: at,
        endedAt: at + H,
        cancelledBy: null,
        cancelReason: null,
        rides: [],
        reminders: [],
        myRating: 4,
        series: null,
        calendar: { google: null, ics: null },
        kids: [],
        kidCount: 0,
        unread: 0,
        updateCount: 0,
        feedOpen: false,
        coming: null,
        rate: null,
        contractId: null,
        customPrice: false,
        actualMin: null,
        cost: null,
        tip: null,
        family: null,
        change: null
      }
    }) as unknown as HistoryItem;
  const p1 = [row("h1", now - 1 * 24 * H, "Siosia", "Plac Defilad 1"), row("h2", now - 2 * 24 * H, "Ewa", "School")];
  const p2 = [row("h3", now - 30 * 24 * H, "Niania", "Praga")];

  it("the first page, Show more for the next (before the oldest shown); search by person or place, Search everything", async () => {
    const timelinePage = vi.fn(async (o: { before?: number | null; limit?: number } = {}) => (o.before ? { items: p2, more: false } : { items: p1, more: true }));
    setup("en", <HistoryScreen />, { timelinePage, timeline: vi.fn(), earnings: vi.fn() });
    expect(await screen.findAllByTestId("history-appointment")).toHaveLength(2);
    expect(timelinePage).toHaveBeenCalledWith({ limit: 50 });
    await userEvent.click(screen.getByTestId("history-more"));
    expect(timelinePage).toHaveBeenLastCalledWith({ before: p1[1].at });
    await waitFor(() => expect(screen.getAllByTestId("history-appointment")).toHaveLength(3));
    expect(screen.queryByTestId("history-more")).toBeNull();
    await userEvent.type(screen.getByTestId("history-search"), "school");
    expect(screen.getAllByTestId("history-appointment")).toHaveLength(1);
    await userEvent.clear(screen.getByTestId("history-search"));
    await userEvent.type(screen.getByTestId("history-search"), "niania");
    expect(screen.getAllByTestId("history-appointment")).toHaveLength(1);
    await userEvent.type(screen.getByTestId("history-search"), "xyz");
    expect(screen.getByTestId("history-no-match")).toHaveTextContent("Nothing matches.");
  });

  it("Search everything loads the remaining pages; in Polish; without the feature the one list stays (V89)", async () => {
    const timelinePage = vi.fn(async (o: { before?: number | null } = {}) => (o.before ? { items: p2, more: false } : { items: p1, more: true }));
    const first = setup("pl", <HistoryScreen />, { timelinePage, earnings: vi.fn() });
    await screen.findAllByTestId("history-appointment");
    await userEvent.type(screen.getByTestId("history-search"), "praga");
    expect(screen.getByTestId("history-no-match")).toHaveTextContent("Nic nie pasuje.");
    await userEvent.click(screen.getByTestId("history-load-all"));
    await waitFor(() => expect(screen.getAllByTestId("history-appointment")).toHaveLength(1));
    first.unmount();
    const timeline = vi.fn(async () => p1);
    setup("en", <HistoryScreen />, { timeline, timelinePage, earnings: vi.fn() }, { deployment: without("historyPages") });
    expect(await screen.findAllByTestId("history-appointment")).toHaveLength(2);
    expect(screen.queryByTestId("history-search")).toBeNull();
    expect(screen.queryByTestId("history-more")).toBeNull();
  });

  it("a reload refreshes the pages shown and keeps the older ones", () => {
    const shown = [...p1, ...p2];
    const fresh = [row("h0", now, "Ewa", "Home"), ...p1];
    expect(mergeHistory(shown, { items: fresh, more: true }, false).map((i) => (i.kind === "appointment" ? i.appointment.id : ""))).toEqual(["h0", "h1", "h2", "h3"]);
    expect(mergeHistory(shown, { items: fresh, more: false }, false)).toHaveLength(3);
    expect(mergeHistory(p1, { items: p2, more: false }, true)).toHaveLength(3);
  });
});
