// 2.17 part 2 — the screens of one conversation per person (FR-388–393, V127–V130): the conversation
// view (topics, headers, folded topics, event lines and session notes, Show earlier, search), the
// input's topic chip (default, picker, Reply on a closed topic into General with an about tag, General
// made on first use, why one cannot write), the entry points (Messages, chat buttons, a link to a room
// and a gone room, Message on a family member), APT-14 (C3 stays mounted under its chat) and History
// in pages with its search. A fake backend, EN and PL.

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
import { ConversationPanel, defaultTarget, eventText, mergePage, orderTopics } from "../../src/screens/Conversation";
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

const topicsShown = () => screen.findAllByTestId("conv-topic");
const byRoom = (room: string) => screen.getAllByTestId("conv-topic").find((el) => el.getAttribute("data-room") === room)!;

describe("the conversation view (FR-388, FR-390)", () => {
  it("one scroll, oldest on top: headers like a subject, a status chip, the arrow; a closed topic folded to one line", async () => {
    const b = convBackend();
    const { store } = setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia" });
    const list = await topicsShown();
    expect(list.map((el) => el.getAttribute("data-room"))).toEqual(["appt:a0", "appt:a1", "dm:g1", "ride:r1"]);
    expect(await screen.findByRole("dialog", { name: "Siosia" })).toBeInTheDocument();
    // the closed one: one line, with its counts
    expect(within(list[0]).getByTestId("conv-fold")).toHaveTextContent("Childcare · 26 Oct — 5 messages, 2 photos");
    expect(within(list[0]).queryByTestId("conv-thread")).toBeNull();
    // an open one: the subject, the chip, the arrow to C3
    expect(within(list[1]).getByTestId("conv-title")).toHaveTextContent("Childcare · Tue 3 Nov 16:00–19:00");
    expect(within(list[1]).getByTestId("conv-status")).toHaveTextContent("Planned");
    expect(within(list[2]).getByTestId("conv-title")).toHaveTextContent("General");
    expect(within(list[2]).queryByTestId("conv-status")).toBeNull();
    expect(within(list[3]).getByTestId("conv-title")).toHaveTextContent(/^Ride · /);
    // read while in front: every room at once
    expect(b.conversation).toHaveBeenCalledWith("pub-siosia", { markRead: true, limit: undefined, focus: null });
    await userEvent.click(within(list[1]).getByTestId("conv-open"));
    expect(store.get().panel).toBe("appointment");
    expect(store.get().panelArg).toBe("a1");
    expect(store.get().under).toEqual([{ panel: "conversation", arg: "p:pub-siosia" }]);
  });

  it("a folded topic opens on tap: its messages, the thin lines of what happened and the session notes with photos", async () => {
    const b = convBackend();
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia" });
    await topicsShown();
    expect(b.updates).not.toHaveBeenCalled(); // folded: nothing fetched yet
    await userEvent.click(screen.getByTestId("conv-fold"));
    const a0 = byRoom("appt:a0");
    expect(within(a0).getByText("See you at four")).toBeInTheDocument();
    const lines = within(a0).getAllByTestId("conv-event");
    expect(lines.map((l) => l.getAttribute("data-kind"))).toEqual(["requested", "accepted", "change", "settled"]);
    expect(lines[0]).toHaveTextContent("You sent the request “Zosia has a cold”");
    expect(lines[1]).toHaveTextContent("Siosia accepted");
    expect(lines[2]).toHaveTextContent(/Moved to .*“bus is late”/);
    expect(lines[3]).toHaveTextContent(/Settled \d+ Nov/);
    expect(b.updates).toHaveBeenCalledWith("a0", false);
    const note = await within(a0).findByTestId("conv-update");
    expect(note).toHaveTextContent("Siosia · Zosia");
    expect(note).toHaveTextContent("Ate all her lunch");
    expect(within(note).getByTestId("conv-photo")).toHaveAttribute("src", "data:image/jpeg;base64,AAAA");
    // tapping the header folds it again
    await userEvent.click(within(a0).getByTestId("conv-unfold"));
    expect(within(byRoom("appt:a0")).getByTestId("conv-fold")).toBeInTheDocument();
  });

  it("Show earlier pages back before the oldest message shown, and the older topics join the scroll", async () => {
    const older = conversation({
      more: false,
      topics: [topic({ room: "appt:a9", kind: "appointment", appointmentId: "a9", startsAt: OLD - 30 * 24 * H, status: "done", open: false, count: 1, messages: [msg("m9", "appt:a9", "long ago", now - 40 * 24 * H)] })]
    });
    const conv = vi.fn(async (_p: string, o: { before?: number }) => (o?.before ? older : conversation({ more: true })));
    setup("en", <ConversationPanel />, convBackend(conversation(), { conversation: conv as unknown as Backend["conversation"] }), { panel: "conversation", panelArg: "p:pub-siosia" });
    await topicsShown();
    await userEvent.click(screen.getByTestId("conv-earlier"));
    expect(conv).toHaveBeenLastCalledWith("pub-siosia", { before: now - 10 * 24 * H });
    await waitFor(() => expect(screen.getAllByTestId("conv-topic")[0]).toHaveAttribute("data-room", "appt:a9"));
    expect(screen.queryByTestId("conv-earlier")).toBeNull();
  });

  it("search filters what is loaded (messages, notes, event notes); Search everything fetches the rest first; PL words", async () => {
    const conv = vi.fn(async (_p: string, o: { before?: number }) =>
      o?.before
        ? conversation({ more: false, topics: [topic({ room: "appt:a9", kind: "appointment", appointmentId: "a9", startsAt: OLD - 30 * 24 * H, open: false, status: "done", messages: [msg("m9", "appt:a9", "cztery godziny", now - 40 * 24 * H)] })] })
        : conversation({ more: true })
    );
    setup("pl", <ConversationPanel />, convBackend(conversation(), { conversation: conv as unknown as Backend["conversation"] }), { panel: "conversation", panelArg: "p:pub-siosia" });
    await topicsShown();
    await userEvent.type(screen.getByTestId("conv-search"), "cztery");
    expect(await screen.findByTestId("conv-no-match")).toHaveTextContent("Nic nie pasuje.");
    await userEvent.click(screen.getByTestId("conv-load-all"));
    await waitFor(() => expect(screen.getAllByTestId("conv-topic")).toHaveLength(1));
    expect(screen.getByText("cztery godziny")).toBeInTheDocument();
    await userEvent.clear(screen.getByTestId("conv-search"));
    await userEvent.type(screen.getByTestId("conv-search"), "cold");
    // an event's note matches: the folded topic opens to show it
    expect(within(byRoom("appt:a0")).getAllByTestId("conv-event")).toHaveLength(1);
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

describe("writing: the topic chip (FR-389)", () => {
  it("defaults to the topic I came from; the picker lists the writable topics and General", async () => {
    setup("en", <ConversationPanel />, convBackend(), { panel: "conversation", panelArg: "p:pub-siosia@appt:a1" });
    const chip = (await screen.findByTestId("conv-topic-chip")) as HTMLSelectElement;
    expect(chip.value).toBe("appt:a1|");
    const opts = within(chip).getAllByRole("option").map((o) => o.textContent);
    expect(opts).toHaveLength(3);
    expect(opts[0]).toMatch(/^Re: Childcare · /);
    expect(opts[1]).toMatch(/^Re: Ride · today /);
    expect(opts[2]).toBe("General");
  });

  it("else the open topic nearest to now; sending goes into the chosen room and shows at once", async () => {
    const b = convBackend();
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia" });
    const chip = (await screen.findByTestId("conv-topic-chip")) as HTMLSelectElement;
    expect(chip.value).toBe("ride:r1|");
    await userEvent.selectOptions(chip, "appt:a1|");
    await userEvent.type(screen.getByTestId("chat-input"), "See you{Enter}");
    expect(b.sendMessage).toHaveBeenCalledWith("appt:a1", "See you", null);
    await waitFor(() => expect(within(byRoom("appt:a1")).getByText("See you")).toBeInTheDocument());
  });

  it("Reply on a closed topic writes into General with the about tag — shown under that topic as a later reply", async () => {
    const b = convBackend();
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia" });
    await topicsShown();
    await userEvent.click(screen.getByTestId("conv-fold"));
    await userEvent.click(within(byRoom("appt:a0")).getByTestId("conv-reply"));
    const chip = screen.getByTestId("conv-topic-chip") as HTMLSelectElement;
    expect(chip.selectedOptions[0].textContent).toBe("Re: Childcare · 26 Oct (in General)");
    await userEvent.type(screen.getByTestId("chat-input"), "Forgot her scarf{Enter}");
    expect(b.sendMessage).toHaveBeenCalledWith("dm:g1", "Forgot her scarf", "appt:a0");
    const later = await within(byRoom("appt:a0")).findByTestId("conv-later");
    expect(later).toHaveTextContent("later, in General");
  });

  it("General made on first use (siosia_direct_room); not allowed → the server's reason", async () => {
    const c = conversation({ writable: ["appt:a1"], topics: conversation().topics.filter((x) => x.kind !== "general" && x.room !== "ride:r1") });
    const directRoom = vi.fn(async () => "dm:new" as const);
    const b = convBackend(c, { directRoom });
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "p:pub-siosia@general" });
    const chip = (await screen.findByTestId("conv-topic-chip")) as HTMLSelectElement;
    expect(chip.value).toBe("general|");
    expect(chip.selectedOptions[0].textContent).toBe("General (new thread)");
    await userEvent.type(screen.getByTestId("chat-input"), "Hello{Enter}");
    expect(directRoom).toHaveBeenCalledWith("pub-siosia");
    expect(b.sendMessage).toHaveBeenCalledWith("dm:new", "Hello", null);
    await waitFor(() => expect(b.conversation).toHaveBeenCalledTimes(2)); // the new topic comes with the next page
    directRoom.mockRejectedValueOnce(new ServerError("no_thread"));
    await userEvent.type(screen.getByTestId("chat-input"), "Again{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("You can write to this person once you share");
  });

  it("nothing to write in: one line says why — the server's rule, or (without General) the 24 h window", async () => {
    const closed = conversation({ writable: [], canDirect: false, topics: [conversation().topics[0]] });
    const first = setup("en", <ConversationPanel />, convBackend(closed), { panel: "conversation", panelArg: "p:pub-siosia" });
    expect(await screen.findByTestId("conv-why")).toHaveTextContent("You can write to this person once you share an appointment");
    expect(screen.getByTestId("chat-input")).toBeDisabled();
    expect(screen.queryByTestId("conv-topic-chip")).toBeNull();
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
    const chip = (await screen.findByTestId("conv-topic-chip")) as HTMLSelectElement;
    expect(b.chat).toHaveBeenCalledWith("appt:a1", false);
    expect(chip.value).toBe("appt:a1|");
    first.unmount();
    const gone = setup("en", <ConversationPanel />, convBackend(conversation(), { chat: vi.fn(async () => Promise.reject(new ServerError("not_found"))) }), { panel: "conversation", panelArg: "r:ride:r7" });
    expect(await screen.findByTestId("chat-gone")).toHaveTextContent("the ride got another driver");
    gone.unmount();
    const thread = { room: "appt:a1", other: { nickname: "Deleted user", rating: { mean: null, count: 0 } }, party: null, messages: [], open: false, unread: 0 } as unknown as ChatThread;
    setup("en", <ConversationPanel />, convBackend(conversation(), { chat: vi.fn(async () => thread) }), { panel: "conversation", panelArg: "r:appt:a1" });
    expect(await screen.findByTestId("chat-sheet")).toBeInTheDocument();
  });

  it("a chat button for a closed appointment with no message: its topic (asked for as the focus), the input on General about it", async () => {
    const done = topic({ room: "appt:a5", kind: "appointment", appointmentId: "a5", startsAt: OLD, status: "done", open: false, messages: [] });
    const c = conversation({ writable: ["dm:g1"], topics: [done, conversation().topics[2]] });
    const b = convBackend(c);
    setup("en", <ConversationPanel />, b, { panel: "conversation", panelArg: "r:appt:a5" });
    const chip = (await screen.findByTestId("conv-topic-chip")) as HTMLSelectElement;
    expect(b.conversation).toHaveBeenCalledWith("pub-siosia", { markRead: true, limit: undefined, focus: "appt:a5" });
    expect(screen.queryByTestId("conv-focus-gone")).toBeNull();
    expect(within(byRoom("appt:a5")).getByTestId("conv-status")).toHaveTextContent("Done");
    expect(within(byRoom("appt:a5")).getByTestId("conv-topic-empty")).toBeInTheDocument();
    expect(chip.value).toBe("general|appt:a5");
    expect(chip.selectedOptions[0].textContent).toBe("Re: Childcare · 26 Oct (in General)");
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
    await screen.findAllByTestId("conv-topic");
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

describe("review of 2.17: folds, links, the live feed, one copy, panels, the feed under a panel", () => {
  it("an older closed topic with a message I had not seen stays open on the first open (unreadBefore)", async () => {
    const c = conversation();
    c.topics[0] = { ...c.topics[0], unread: 0, unreadBefore: 1 };
    setup("en", <ConversationPanel />, convBackend(c), { panel: "conversation", panelArg: "p:pub-siosia" });
    await topicsShown();
    expect(within(byRoom("appt:a0")).queryByTestId("conv-fold")).toBeNull();
    expect(within(byRoom("appt:a0")).getByText("See you at four")).toBeInTheDocument();
  });

  it("a General link opens at the event its newest reply is about, and the reply goes there too", async () => {
    const c = conversation();
    c.topics[0] = { ...c.topics[0], messages: [...c.topics[0].messages, msg("m7", "dm:g1", "Forgot her scarf?", now - 5 * 60_000, { later: true })] };
    setup("en", <ConversationPanel />, convBackend(c), { panel: "conversation", panelArg: "p:pub-siosia@dm:g1" });
    const chip = (await screen.findByTestId("conv-topic-chip")) as HTMLSelectElement;
    expect(chip.value).toBe("general|appt:a0");
    expect(chip.selectedOptions[0].textContent).toBe("Re: Childcare · 26 Oct (in General)");
    expect(within(byRoom("appt:a0")).queryByTestId("conv-fold")).toBeNull(); // the topic linked to is never folded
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
    await topicsShown();
    expect(onMyChanges).toHaveBeenCalledTimes(1);
    expect(b.onMessage).not.toHaveBeenCalled();
    act(() => changed());
    expect(await within(byRoom("appt:a1")).findByText("Running late")).toBeInTheDocument();
    expect(conv).toHaveBeenCalledWith("pub-siosia", { markRead: true, limit: 20, focus: null });
    await waitFor(() => expect(screen.getByTestId("conv-announce")).toHaveTextContent("Siosia: Running late"));
    expect(screen.getByTestId("conv-topics")).not.toHaveAttribute("aria-live");
  });

  it("a chat button for a room of the conversation already open (or under C3) comes back to it — never a second copy", async () => {
    history.replaceState({ screen: "home" }, "");
    const b = { ...convBackend(), notifications: async () => ({ items: [], unread: 0 }), getAppointment: vi.fn(async () => Promise.reject(new ServerError("not_found"))) };
    const { store } = setup("en", <PanelStack />, b);
    act(() => store.openPanel("conversation", "p:pub-siosia"));
    await topicsShown();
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
