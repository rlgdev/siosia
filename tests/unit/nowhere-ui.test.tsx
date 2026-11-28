// 2.15 "nothing leads nowhere" — the screens (FR-349–358): History's chat buttons and the past ride
// panel, the chat buttons on C3, the Messages panel and its header icon, a gone room, the bell's
// "new" marks after opening, and the deferred reload helper. A fake backend, EN and PL.

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../../src/backend/types";
import { PushPrompt } from "../../src/components/AppInstall";
import { ChatPanel } from "../../src/components/ChatSheet";
import { NotificationsBell } from "../../src/components/Notifications";
import { Page, Panel } from "../../src/components/ui";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
/** 2.17 (V89): these cases are the app before the features "conversations", "direct" and "historyPages" (tests/unit/conversation-ui.test.tsx has them). */
const BEFORE_217 = { ...DEFAULT_CONFIG, features: DEFAULT_CONFIG.features!.filter((f) => f !== "conversations" && f !== "direct" && f !== "historyPages") };
import type { AppointmentView, ChatEntry, ChatThread, HistoryItem, Lang, NotificationItem, Profile, RideView } from "../../src/core/types";
import { ServerError } from "../../src/core/types";
import { I18nProvider } from "../../src/i18n";
import { AppointmentPanel } from "../../src/screens/Appointment";
import { HistoryScreen } from "../../src/screens/HistoryScreen";
import { MessagesPanel, topicTitle } from "../../src/screens/Messages";
import { RidePanel } from "../../src/screens/RidePanel";
import { reloadWhenQuiet } from "../../src/services/update";
import { AppStore, StoreContext } from "../../src/state/store";

afterEach(() => {
  vi.useRealTimers();
});

const PROFILE = { userId: "u", nickname: "Toria", language: "en", publicId: "pub-toria", photo: null, icon: null, masterId: null, masterRole: null, home: null } as unknown as Profile;
const MY = { toAnswer: 0, planned: 0, nextPlanned: null, openBookings: 0, openRequests: 0, unreadChats: 0, familyPending: 0, unreadNotifications: 0, ride: null };
const NO_CHATS = { ...DEFAULT_CONFIG, features: DEFAULT_CONFIG.features!.filter((f) => f !== "chats") };

function setup(lang: Lang, ui: ReactNode, backend: Partial<Backend>, extra: Record<string, unknown> = {}) {
  const store = new AppStore();
  store.backend = backend as Backend;
  (store as unknown as { snap: object }).snap = {
    ...store.get(),
    phase: "ready",
    lang,
    profile: { ...PROFILE, language: lang },
    deployment: BEFORE_217,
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

const SIOSIA = { publicId: "pub-siosia", nickname: "Siosia", rating: { mean: 4.8, count: 5 }, icon: null };
const TORIA = { publicId: "pub-toria", nickname: "Toria", rating: { mean: null, count: 0 }, icon: null };
const ROMAN = { nickname: "Roman", rating: { mean: 4.9, count: 12 }, icon: null, vehicle: null };
const H = 3600_000;

function appt(over: Partial<AppointmentView> = {}): AppointmentView {
  const startsAt = over.startsAt ?? Date.now() - 5 * H;
  return {
    id: "a1",
    status: "done",
    role: "client",
    open: false,
    serviceId: "childcare",
    service: { name: DEFAULT_SERVICES[2].name, icon: DEFAULT_SERVICES[2].icon },
    startsAt,
    durationMin: 180,
    endsAt: startsAt + 3 * H,
    place: null,
    note: "",
    price: null,
    currency: "PLN",
    client: TORIA,
    provider: SIOSIA,
    requestedAt: startsAt - 24 * H,
    answeredAt: startsAt - 23 * H,
    endedAt: startsAt + 3 * H,
    cancelledBy: null,
    cancelReason: null,
    rides: [],
    reminders: [],
    myRating: 5,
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
    change: null,
    ...over
  } as AppointmentView;
}

const ride = (over: Partial<RideView> = {}): RideView =>
  ({
    id: "r1",
    status: "completed",
    role: "rider",
    pickup: { lat: 52.2, lng: 21, label: "Marszałkowska 1" },
    dropoff: { lat: 52.25, lng: 21.05, label: "Praga" },
    estKm: 5.2,
    estMin: 14,
    fare: 25.5,
    currency: "PLN",
    fareIsEstimate: false,
    actualKm: 5.4,
    actualMin: 15,
    requestedAt: Date.now() - 2 * H,
    dispatchStartedAt: Date.now() - 2 * H,
    acceptedAt: Date.now() - 2 * H,
    departedAt: null,
    arrivedAt: null,
    startedAt: Date.now() - 1.5 * H,
    endedAt: Date.now() - H,
    cancelledBy: null,
    cancelReason: null,
    paid: false,
    collected: false,
    notifiedCount: 1,
    redispatchCount: 0,
    round: 1,
    expiresAt: Date.now(),
    scheduledFor: null,
    rider: TORIA,
    driver: ROMAN,
    myRating: null,
    tip: null,
    unread: 0,
    ...over
  }) as RideView;

describe("H1: chats and past rides (2.15: FR-350, FR-352)", () => {
  it("a done appointment's row has its Chat with the unread count; a ride with a driver opens, shows its tip and its chat; one without stays a line", async () => {
    const a = appt({ unread: 2 });
    const r = ride({ id: "r2", tip: 5, unread: 1 });
    const lone = ride({ id: "r3", status: "cancelled", driver: null, endedAt: Date.now() - 3 * H });
    const timeline = async (): Promise<HistoryItem[]> => [
      { kind: "appointment", at: a.startsAt, appointment: a },
      { kind: "ride", at: r.requestedAt, ride: r },
      { kind: "ride", at: lone.requestedAt, ride: lone }
    ];
    const { store } = setup("en", <HistoryScreen />, { timeline });
    const rows = (await screen.findByTestId("history-list")).children;
    const apptChat = within(rows[0] as HTMLElement).getByTestId("chat-open");
    expect(apptChat).toHaveAccessibleName("Chat · 2 unread");
    await userEvent.click(apptChat);
    expect(store.get().panel).toBe("chat");
    expect(store.get().panelArg).toBe("appt:a1");
    act(() => store.closePanel());
    expect(within(rows[1] as HTMLElement).getByTestId("history-ride-tip")).toHaveTextContent(/\+ .*5[.,]00.* tip/);
    expect(within(rows[1] as HTMLElement).getByTestId("chat-unread")).toHaveTextContent("1");
    await userEvent.click(within(rows[1] as HTMLElement).getByTestId("history-ride-open"));
    expect(store.get().panel).toBe("ride");
    expect(store.get().panelArg).toBe("r2");
    expect(within(rows[2] as HTMLElement).queryByTestId("history-ride-open")).toBeNull();
    expect(within(rows[2] as HTMLElement).queryByTestId("chat-open")).toBeNull();
  });
});

describe("the ride panel (2.15: FR-352)", () => {
  it("within 24 h: the receipt with Mark as paid, rating and tip, and the chat with the driver", async () => {
    const markPaid = vi.fn(async () => undefined);
    const getRide = vi.fn(async () => ride()).mockResolvedValueOnce(ride()).mockResolvedValue(ride({ paid: true }));
    const { store } = setup("en", <RidePanel />, { getRide, markPaid }, { panel: "ride", panelArg: "r1" });
    expect(await screen.findByTestId("receipt-fare")).toHaveTextContent(/25[.,]50/);
    expect(screen.getByTestId("ride-other")).toHaveTextContent("With Roman");
    expect(screen.getByTestId("send-rating")).toBeInTheDocument();
    expect(screen.getByTestId("tip-box")).toBeInTheDocument();
    expect(screen.queryByTestId("receipt-closed")).toBeNull();
    await userEvent.click(screen.getByTestId("mark-paid"));
    await waitFor(() => expect(markPaid).toHaveBeenCalledWith("r1"));
    expect(await screen.findByText("Paid")).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("chat-open"));
    expect(store.get().panel).toBe("chat");
    expect(store.get().panelArg).toBe("ride:r1");
  });

  it("after 24 h: read-only — what was done, what was not — in Polish; the driver sees the tip", async () => {
    const old = ride({ endedAt: Date.now() - 30 * H, myRating: 4 });
    const first = setup("pl", <RidePanel />, { getRide: async () => old }, { panel: "ride", panelArg: "r1" });
    expect(await screen.findByTestId("receipt-closed")).toHaveTextContent("przez 24 godziny po przejeździe");
    expect(screen.getByTestId("receipt-unpaid")).toHaveTextContent("Nie oznaczono jako zapłacone");
    expect(screen.getByTestId("receipt-rated")).toHaveTextContent("4");
    expect(screen.queryByTestId("mark-paid")).toBeNull();
    expect(screen.queryByTestId("send-rating")).toBeNull();
    expect(screen.queryByTestId("tip-box")).toBeNull();
    first.unmount();
    setup("en", <RidePanel />, { getRide: async () => ride({ role: "driver", tip: 10, endedAt: Date.now() - 30 * H }) }, { panel: "ride", panelArg: "r1" });
    expect(await screen.findByTestId("ride-tip")).toHaveTextContent(/10[.,]00/);
    expect(screen.getByTestId("ride-other")).toHaveTextContent("With Toria");
  });

  it("a ride that is no longer mine (another driver took it) says so", async () => {
    setup("en", <RidePanel />, { getRide: async () => Promise.reject(new ServerError("not_found")) }, { panel: "ride", panelArg: "r1" });
    expect(await screen.findByTestId("ride-gone")).toBeInTheDocument();
  });
});

describe("C3: the chats sit where they are seen (2.15: FR-350)", () => {
  it("the appointment's chat next to the other party; my attached ride's chat with its driver in the ride section", async () => {
    const a = appt({
      status: "accepted",
      startsAt: Date.now() + 26 * H,
      endedAt: null,
      myRating: null,
      unread: 1,
      rides: [
        { rideId: "r7", leg: "there", passenger: "client", mine: true, scheduledFor: Date.now() + 25.5 * H, status: "confirmed", underway: false, driver: { nickname: "Roman" }, unread: 3 },
        { rideId: "r8", leg: "back", passenger: "client", mine: true, scheduledFor: Date.now() + 29.5 * H, status: "pending", underway: false, driver: null, unread: 0 }
      ]
    });
    const { store } = setup("en", <AppointmentPanel />, { getAppointment: async () => a }, { panel: "appointment", panelArg: "a1" });
    const party = await screen.findByTestId("appt-party");
    expect(within(party).getByTestId("chat-open")).toHaveAccessibleName("Chat · 1 unread");
    const rideChat = screen.getByTestId("ride-chat-there");
    expect(rideChat).toHaveTextContent("Chat with Roman");
    expect(rideChat).toHaveAccessibleName("Chat with Roman · 3 unread");
    expect(screen.queryByTestId("ride-chat-back")).toBeNull(); // no driver yet: no room
    await userEvent.click(rideChat);
    expect(store.get().panel).toBe("chat");
    expect(store.get().panelArg).toBe("ride:r7");
  });
});

const entry = (over: Partial<ChatEntry> = {}): ChatEntry => ({
  party: "pub-siosia",
  other: SIOSIA,
  unread: 2,
  last: { text: "See you at four", at: Date.now() - 60_000, mine: false, room: "appt:a2", topic: { kind: "appt", serviceId: "childcare", at: Date.UTC(2026, 10, 3, 15) } },
  rooms: [
    { room: "appt:a2", topic: { kind: "appt", serviceId: "childcare", at: Date.UTC(2026, 10, 3, 15) }, at: Date.now() - 60_000, unread: 2, open: true },
    { room: "ride:r1", topic: { kind: "ride", serviceId: null, at: Date.UTC(2026, 9, 27, 7) }, at: Date.now() - 5 * 86_400_000, unread: 0, open: false }
  ],
  ...over
});

describe("Messages (2.15: FR-349, FR-351, V99)", () => {
  it("lists people with the topic, the last line and the unread count → a person's chats → the thread", async () => {
    const chats = vi.fn(async () => [entry(), entry({ party: "pub-roman", other: ROMAN, unread: 0, last: { ...entry().last, text: "On my way", mine: true, room: "ride:r1", topic: { kind: "ride", serviceId: null, at: Date.UTC(2026, 9, 27, 7) } }, rooms: [entry().rooms[1]] })]);
    const { store } = setup("en", <MessagesPanel />, { chats }, { panel: "messages", panelArg: null });
    const people = await screen.findAllByTestId("messages-person");
    expect(people).toHaveLength(2);
    expect(people[0]).toHaveTextContent("Siosia");
    expect(people[0]).toHaveTextContent("Childcare · Tue 3 Nov");
    expect(people[0]).toHaveTextContent("See you at four");
    expect(within(people[0]).getByTestId("messages-unread")).toHaveTextContent("2");
    expect(people[1]).toHaveTextContent("You: On my way");
    expect(people[1]).toHaveTextContent("Ride · Tue 27 Oct");
    expect(within(people[1]).queryByTestId("messages-unread")).toBeNull();
    // The Messages icon is not shown on Messages itself.
    expect(screen.queryByTestId("messages-open")).toBeNull();
    await userEvent.click(people[0]);
    expect(store.get().panel).toBe("messages");
    expect(store.get().panelArg).toBe("p:pub-siosia");
    const rooms = await screen.findAllByTestId("messages-room");
    expect(rooms).toHaveLength(2);
    expect(rooms[1]).toHaveTextContent("read only");
    expect(screen.getByRole("dialog", { name: "Siosia" })).toBeInTheDocument();
    await userEvent.click(rooms[1]);
    expect(store.get().panel).toBe("chat");
    expect(store.get().panelArg).toBe("ride:r1");
  });

  it("in Polish: nothing yet, a person no longer there, and the topic words", async () => {
    const first = setup("pl", <MessagesPanel />, { chats: async () => [] }, { panel: "messages", panelArg: null });
    expect(await screen.findByTestId("messages-empty")).toHaveTextContent("Nie ma jeszcze wiadomości");
    first.unmount();
    setup("pl", <MessagesPanel />, { chats: async () => [entry()] }, { panel: "messages", panelArg: "p:pub-gone" });
    expect(await screen.findByTestId("messages-gone")).toHaveTextContent("Już nic tu nie ma");
    expect(topicTitle({ kind: "appt", serviceId: "childcare", at: Date.UTC(2026, 10, 3, 15) }, DEFAULT_SERVICES, "pl", "pl-PL", "Przejazd")).toMatch(/^Opieka nad dziećmi · wt\.?, 3 lis/);
    expect(topicTitle({ kind: "ride", serviceId: null, at: Date.UTC(2026, 10, 3, 15) }, DEFAULT_SERVICES, "pl", "pl-PL", "Przejazd")).toMatch(/^Przejazd · /);
  });

  it("a person whose profile is gone is found by a room of theirs", async () => {
    const { store } = setup("en", <MessagesPanel />, { chats: async () => [entry({ party: null, other: { nickname: "Deleted user", rating: { mean: null, count: 0 } } })] });
    act(() => store.openPanel("messages"));
    await userEvent.click(await screen.findByTestId("messages-person"));
    expect(store.get().panelArg).toBe("r:appt:a2");
    expect(await screen.findAllByTestId("messages-room")).toHaveLength(2);
  });

  it("the Messages icon with the unread count sits next to the bell on pages and panels — only with the feature", async () => {
    const first = setup("en", <Page title="Planned">x</Page>, {}, { my: { ...MY, unreadChats: 4 } });
    expect(screen.getByTestId("messages-badge")).toHaveTextContent("4");
    await userEvent.click(screen.getByTestId("messages-open"));
    expect(first.store.get().panel).toBe("messages");
    first.unmount();
    const second = setup("en", <Panel title="Family" onClose={() => {}}>x</Panel>, {});
    expect(screen.getByTestId("messages-open")).toHaveAccessibleName("Messages");
    second.unmount();
    setup("en", <Page title="Planned">x</Page>, {}, { deployment: NO_CHATS, my: { ...MY, unreadChats: 4 } });
    expect(screen.queryByTestId("messages-open")).toBeNull();
  });
});

describe("a chat that is gone (2.15: FR-356)", () => {
  const thread: ChatThread = { room: "ride:r1", other: ROMAN, messages: [], open: true, unread: 0 };

  it("not_found on the first load: one sentence, the way to Messages, and no more asking", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const chat = vi.fn(async () => Promise.reject(new ServerError("not_found")));
    const { store } = setup("en", <ChatPanel />, { chat, onMessage: () => () => {} }, { panel: "chat", panelArg: "ride:r1" });
    expect(await screen.findByTestId("chat-gone")).toHaveTextContent("This chat is no longer available — the ride got another driver or the booking was given back.");
    expect(screen.queryByText("Retry")).toBeNull();
    const calls = chat.mock.calls.length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(65_000)));
    expect(chat.mock.calls.length).toBe(calls);
    await userEvent.click(screen.getByTestId("chat-to-messages"));
    expect(store.get().panel).toBe("messages");
  });

  it("without the Messages list: the sentence alone (V89); another failure keeps Retry", async () => {
    const first = setup("pl", <ChatPanel />, { chat: async () => Promise.reject(new ServerError("not_found")), onMessage: () => () => {} }, { deployment: NO_CHATS, panel: "chat", panelArg: "ride:r1" });
    expect(await screen.findByTestId("chat-gone")).toHaveTextContent("Ten czat nie jest już dostępny");
    expect(screen.queryByTestId("chat-to-messages")).toBeNull();
    first.unmount();
    const chat = vi.fn<Backend["chat"]>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(thread);
    setup("en", <ChatPanel />, { chat, onMessage: () => () => {} }, { panel: "chat", panelArg: "ride:r1" });
    await userEvent.click(await screen.findByText("Retry"));
    expect(await screen.findByTestId("chat-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-gone")).toBeNull();
  });

  it("the sentence fits the room: an appointment's words, and a neutral one for a link that names no room", async () => {
    const first = setup("en", <ChatPanel />, { chat: async () => Promise.reject(new ServerError("not_found")), onMessage: () => () => {} }, { panel: "chat", panelArg: "appt:a1" });
    expect(await screen.findByTestId("chat-gone")).toHaveTextContent("the request was withdrawn or declined");
    expect(screen.getByTestId("chat-gone")).not.toHaveTextContent("driver");
    first.unmount();
    const second = setup("pl", <ChatPanel />, { chat: async () => Promise.reject(new ServerError("not_found")), onMessage: () => () => {} }, { panel: "chat", panelArg: "appt:a1" });
    expect(await screen.findByTestId("chat-gone")).toHaveTextContent("prośbę wycofano lub odrzucono");
    second.unmount();
    setup("en", <ChatPanel />, {}, { panel: "chat", panelArg: "nope" });
    expect(screen.getByTestId("chat-gone").querySelector("p")).toHaveTextContent(/^This chat is no longer available\.$/);
  });

  it("another room opened over an open one starts afresh: no draft, no old thread, no gone state carried across", async () => {
    const other: ChatThread = { ...thread, room: "ride:r2", other: { ...ROMAN, nickname: "Adam" }, messages: [] };
    let resolveB: (t: ChatThread) => void = () => {};
    const chat = vi.fn<Backend["chat"]>(async (room) => (room === "ride:r1" ? thread : new Promise<ChatThread>((r) => (resolveB = r))));
    const sendMessage = vi.fn<Backend["sendMessage"]>();
    const { store } = setup("en", <ChatPanel />, { chat, sendMessage, onMessage: () => () => {} }, { panel: "chat", panelArg: "ride:r1" });
    await userEvent.type(await screen.findByTestId("chat-input"), "for the nanny");
    act(() => store.openPanel("chat", "ride:r2"));
    // Room B is loading: A's thread and the draft are gone, nothing can be sent into B yet.
    expect(screen.queryByTestId("chat-input")).toBeNull();
    expect(screen.queryByTestId("chat-other")).toBeNull();
    await waitFor(() => expect(chat).toHaveBeenCalledWith("ride:r2", expect.anything()));
    await act(async () => resolveB(other));
    expect(await screen.findByTestId("chat-input")).toHaveValue("");
    expect(screen.getByTestId("chat-other")).toHaveTextContent("Adam");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("a gone room, then another one: the other is still fetched and shown", async () => {
    const chat = vi.fn<Backend["chat"]>(async (room) => (room === "ride:r1" ? Promise.reject(new ServerError("not_found")) : { ...thread, room: "ride:r2" }));
    const { store } = setup("en", <ChatPanel />, { chat, onMessage: () => () => {} }, { panel: "chat", panelArg: "ride:r1" });
    expect(await screen.findByTestId("chat-gone")).toBeInTheDocument();
    act(() => store.openPanel("chat", "ride:r2"));
    expect(await screen.findByTestId("chat-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-gone")).toBeNull();
  });
});

describe("the notifications prompt on S1 / Planned (2.15: V103)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("shows for a phone whose notifications are simply not on, never after a deliberate off in Profile", async () => {
    vi.stubGlobal("Notification", { permission: "default" });
    Object.defineProperty(navigator, "serviceWorker", { value: {}, configurable: true });
    const first = setup("en", <PushPrompt />, { kind: "mock" } as Partial<Backend>);
    expect(await screen.findByTestId("push-prompt-enable")).toBeInTheDocument();
    first.unmount();
    // Profile → Turn off: push.off stays on this phone while the permission stays granted.
    vi.stubGlobal("Notification", { permission: "granted" });
    localStorage.setItem("siosia.push.off", "true");
    setup("en", <PushPrompt />, { kind: "supabase" } as Partial<Backend>);
    await act(async () => {});
    expect(screen.queryByTestId("push-prompt-enable")).toBeNull();
  });
});

describe("the bell keeps what was new (2.15: FR-357)", () => {
  it("the items unread when the list opened stay marked after they are marked read and refetched", async () => {
    const at = Date.now() - 60_000;
    const item = (read: boolean): NotificationItem => ({ id: "n1", kind: "appt_accepted", params: { provider: "Siosia", service: "Childcare", at }, rideId: null, appointmentId: "a1", createdAt: at, read });
    const old: NotificationItem = { id: "n0", kind: "driver_arrived", params: { driver: "Adam" }, rideId: "r1", appointmentId: null, createdAt: at - 86_400_000, read: true };
    const notifications = vi.fn(async () => ({ items: [item(false), old], unread: 1 })).mockResolvedValueOnce({ items: [item(false), old], unread: 1 }).mockResolvedValue({ items: [item(true), old, { ...old, id: "n00" }], unread: 0 });
    const readNotifications = vi.fn(async () => {});
    const { store } = setup("en", <NotificationsBell />, { notifications, readNotifications, myState: async () => ({ ...MY, unreadNotifications: 0, serverNow: Date.now() }) as never }, { uid: "u", my: { ...MY, unreadNotifications: 1 } });
    await userEvent.click(screen.getByTestId("bell"));
    await waitFor(() => expect(readNotifications).toHaveBeenCalled());
    // The badge drops (my state renewed): the list is fetched again, now all read.
    act(() => store.applyMy({ ...MY, unreadNotifications: 0, serverNow: Date.now() } as never));
    await waitFor(() => expect(notifications).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getAllByTestId("bell-item")).toHaveLength(3)); // the refetched list
    const items = screen.getAllByTestId("bell-item");
    expect(items[0]).toHaveClass("bell-item-new");
    expect(items[1]).not.toHaveClass("bell-item-new");
    // Closed and opened again: only what is unread now is new.
    await userEvent.click(screen.getByTestId("bell"));
    await userEvent.click(screen.getByTestId("bell"));
    await waitFor(() => expect(notifications).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getAllByTestId("bell-item")[0]).not.toHaveClass("bell-item-new"));
  });
});

describe("the deferred reload of a new version (2.15: V101)", () => {
  it("waits while the app is busy, reloads once quiet or hidden, saving first", () => {
    vi.useFakeTimers();
    let quiet = false;
    const before = vi.fn();
    const reload = vi.fn();
    reloadWhenQuiet({ quiet: () => quiet, before, reload, everyMs: 1000 });
    vi.advanceTimersByTime(5000);
    expect(reload).not.toHaveBeenCalled();
    quiet = true;
    vi.advanceTimersByTime(1000);
    expect(before).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    expect(reload).toHaveBeenCalledTimes(1); // once
    // Busy but the page goes to the background: then.
    const reload2 = vi.fn();
    reloadWhenQuiet({ quiet: () => false, before: () => {}, reload: reload2, everyMs: 1000 });
    const vis = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(reload2).toHaveBeenCalledTimes(1);
    vis.mockRestore();
  });
});
