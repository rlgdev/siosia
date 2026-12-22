// 2.25 (FR-419, V156): an online driver, also with a ride, uses the whole app. The real App tree:
// leaving Drive stops nothing (online, presence, the ride channel), a new ride pulls to Drive once,
// the request card and "the ride ended" reach every screen, and the bar leads back.

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/App";
import type { Backend, RideChannel } from "../../src/backend/types";
import { CADENCE, DEFAULT_CONFIG } from "../../src/core/defaults";
import type { MyState, OfferView, Profile, RideView } from "../../src/core/types";
import * as device from "../../src/services/device";
import { AppStore } from "../../src/state/store";

vi.mock("../../src/components/MapView", () => ({ MapView: () => null }));
vi.mock("../../src/services/routing", () => ({ getRoute: async () => ({ km: 5, min: 12, line: [], estimate: false }) }));

const PROFILE = {
  userId: "u",
  nickname: "Roman",
  language: "en",
  riderCancels: 0,
  driverCancels: 0,
  lateCancels: 0,
  rating: { mean: null, count: 0 },
  masterId: null,
  masterRole: null,
  icon: null,
  photo: null,
  publicId: "pub-roman",
  offers: [],
  offersPreset: false,
  home: null
} as unknown as Profile;
const VEHICLE = { make: "Kia", model: "Ceed", colour: "Blue", plate: "WX1", seats: 4 };

const state = (over: Partial<MyState> = {}): MyState => ({
  serverNow: Date.now(),
  ride: null,
  offer: null,
  queuedOffers: 0,
  driverOnline: true,
  hasVehicle: true,
  nearbyRequests: 2,
  pendingReceipt: null,
  bookings: 0,
  driverBookings: 0,
  hasProfile: true,
  standby: false,
  openBookings: 0,
  toAnswer: 0,
  openRequests: 0,
  unreadChats: 0,
  familyPending: 0,
  unreadNotifications: 0,
  planned: 0,
  nextPlanned: null,
  ...over
});

const BOOKED = new Date(2027, 0, 5, 14, 35).getTime();
const trip = (over: Partial<RideView> = {}): RideView =>
  ({
    id: "r1",
    status: "accepted",
    role: "driver",
    round: 1,
    pickup: { lat: 52.2, lng: 21, label: "Centrum" },
    dropoff: { lat: 52.25, lng: 21.05, label: "Praga" },
    estKm: 5,
    estMin: 12,
    fare: 20,
    currency: "PLN",
    scheduledFor: BOOKED,
    departedAt: Date.now(),
    arrivedAt: null,
    startedAt: null,
    cancelledBy: null,
    cancelReason: null,
    unread: 0,
    rider: { nickname: "Toria", rating: { mean: null, count: 0 } },
    ...over
  }) as unknown as RideView;

const OFFER = {
  id: "o1",
  rideId: "r1",
  status: "offered",
  offeredAt: Date.now(),
  driverDistanceKm: 1,
  pickup: { lat: 52.2, lng: 21, label: "Centrum" },
  dropoff: { lat: 52.25, lng: 21.05, label: "Praga" },
  estKm: 5,
  estMin: 12,
  fare: 20,
  currency: "PLN",
  fareIsEstimate: false,
  rider: { nickname: "Toria", rating: { mean: null, count: 0 } }
} as unknown as OfferView;

let cleanup: (() => void) | null = null;
afterEach(async () => {
  cleanup?.();
  cleanup = null;
  await settle();
});

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

/** The app as launched with that state; `server` is what the backend answers from now on. */
async function start(first: MyState, backend: Partial<Backend> = {}, lang: "en" | "pl" = "en") {
  const server = { my: first };
  const channel = { close: vi.fn(), sendSharingStop: vi.fn(), sendDriverPos: vi.fn(), sendRiderPos: vi.fn() };
  const presence = { track: vi.fn(), close: vi.fn() };
  const spies = {
    openRide: vi.fn(() => channel as unknown as RideChannel),
    driverPresence: vi.fn(() => presence as unknown as ReturnType<Backend["driverPresence"]>),
    setOnline: vi.fn(async (on: boolean) => {
      server.my = { ...server.my, driverOnline: on };
    })
  };
  history.pushState(null, "", "/");
  const store = new AppStore();
  store.backend = {
    getProfile: async () => ({ ...PROFILE, language: lang }),
    getVehicle: async () => VEHICLE,
    onMyChanges: () => () => {},
    onDriverPing: () => () => {},
    myState: async () => ({ ...server.my, serverNow: Date.now() }),
    heartbeat: async () => ({ ...server.my, serverNow: Date.now() }),
    earnings: async () => ({ todayTotal: 0, todayCount: 0, monthTotal: 0, monthCount: 0, currency: "PLN" }),
    planned: async () => ({ appointments: [], rides: [], open: [] }),
    openBookings: async () => [],
    bookings: async () => [],
    catalog: async () => [],
    watchDrivers: () => () => {},
    ...spies,
    ...backend
  } as unknown as Backend;
  (store as unknown as { snap: object }).snap = { ...store.get(), uid: "u", lang, deployment: DEFAULT_CONFIG, cfg: { backend: "supabase", map: {}, fallbackCenter: { lat: 52.23, lng: 21.01 } } };
  await (store as unknown as { afterMember(): Promise<void> }).afterMember();
  store.boot = async () => {};
  const view = render(<App store={store} />);
  cleanup = view.unmount;
  await settle();
  /** What a heartbeat or a realtime event does. */
  const push = async (my: Partial<MyState>) => {
    server.my = state(my);
    act(() => store.applyMy(server.my));
    await settle();
  };
  return { store, server, push, channel, presence, ...spies };
}

const bar = () => screen.getByTestId("drive-bar");

describe("an online driver looks around", () => {
  it("leaves D1 with ← and stays online; heartbeats don't pull back; the bar leads back", async () => {
    const app = await start(state());
    expect(app.store.get().screen).toBe("drive");
    expect(screen.queryByTestId("drive-bar")).toBeNull(); // not on Drive itself
    fireEvent.click(screen.getByTestId("back-home"));
    await settle();
    expect(app.store.get().screen).toBe("home");
    await app.push({});
    await app.push({});
    expect(app.store.get().screen).toBe("home");
    expect(app.setOnline).not.toHaveBeenCalled();
    expect(screen.getByTestId("sharing-banner")).toBeInTheDocument();
    expect(app.driverPresence).toHaveBeenCalledTimes(1);
    expect(app.presence.close).not.toHaveBeenCalled();
    expect(bar()).toHaveTextContent("Online · 2 requests nearby");
    await app.push({ nearbyRequests: 0 });
    fireEvent.click(bar());
    await settle();
    expect(app.store.get().screen).toBe("drive");
    expect(history.state).toEqual({ screen: "drive" });
  });

  it("the phone's back gesture too; a panel stays reachable with the bar over it, which closes it", async () => {
    const app = await start(state({ nearbyRequests: 1 }));
    act(() => history.back());
    await settle();
    expect(app.store.get().screen).toBe("home");
    expect(history.state).toEqual({ screen: "home" });
    expect(bar()).toHaveTextContent("Online · 1 request nearby");
    act(() => app.store.openPanel("profile"));
    await settle();
    fireEvent.click(bar());
    await settle();
    expect(app.store.get().screen).toBe("drive");
    expect(app.store.get().panel).toBeNull();
    expect(history.state).toEqual({ screen: "drive" });
  });

  it("a new ride opens Drive once; then the driver goes where they like, the channel open throughout", async () => {
    const app = await start(state());
    act(() => app.store.go("planned"));
    await settle();
    await app.push({ ride: trip() });
    expect(app.store.get().screen).toBe("drive");
    act(() => app.store.home());
    await settle();
    await app.push({ ride: trip() });
    expect(app.store.get().screen).toBe("home");
    expect(bar()).toHaveTextContent("To the pickup · Toria · 14:35");
    await app.push({ ride: trip({ status: "arrived" }) });
    expect(bar()).toHaveTextContent("Waiting for Toria");
    await app.push({ ride: trip({ status: "in_progress" }) });
    expect(bar()).toHaveTextContent("On the trip · Toria");
    expect(app.store.get().screen).toBe("home");
    act(() => app.store.go("planned"));
    await settle();
    fireEvent.click(bar());
    await settle();
    expect(app.openRide).toHaveBeenCalledTimes(1);
    expect(app.channel.sendSharingStop).not.toHaveBeenCalled();
    expect(app.channel.close).not.toHaveBeenCalled();
  });

  it("in Polish, and with a ride but no sharing banner the bar still shows", async () => {
    const app = await start(state({ driverOnline: false, ride: trip({ scheduledFor: null }) }), {}, "pl");
    act(() => app.store.home());
    await settle();
    expect(screen.queryByTestId("sharing-banner")).toBeNull();
    expect(bar()).toHaveTextContent("Do odbioru · Toria");
  });

  it("answers a request from Planned: the card is there, accepting opens Drive", async () => {
    let answered: MyState | null = null;
    const app = await start(state(), {
      decideOffer: vi.fn(async () => {
        answered!.offer = null;
        answered!.ride = trip();
        return "won" as const;
      })
    });
    answered = app.server.my;
    act(() => app.store.go("planned"));
    await settle();
    await app.push({ offer: OFFER });
    answered = app.server.my;
    expect(app.store.get().screen).toBe("planned");
    expect(screen.getAllByTestId("offer-card")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("accept-offer"));
    await settle();
    expect(app.store.get().screen).toBe("drive");
    expect(screen.queryByTestId("offer-card")).toBeNull();
    expect(screen.getByTestId("arrived")).toBeInTheDocument();
    expect(history.state).toEqual({ screen: "drive" });
  });

  it("a ride the rider cancels while the driver is elsewhere: a message, a tap to Drive, D1's notice", async () => {
    const app = await start(state({ ride: trip() }), { getRide: async () => trip({ status: "cancelled", cancelledBy: "rider" }) });
    act(() => app.store.home());
    await settle();
    await app.push({});
    const toast = screen.getByTestId("lost-ride-toast");
    expect(toast).toHaveAttribute("role", "status");
    expect(toast).toHaveTextContent("The rider cancelled the ride.");
    fireEvent.click(toast);
    await settle();
    expect(app.store.get().screen).toBe("drive");
    expect(screen.queryByTestId("lost-ride-toast")).toBeNull();
    expect(screen.getByText("The rider cancelled the ride.", { exact: false })).toBeInTheDocument();
  });

  it("a ride completed by the driver shows no message, and its summary waits on D1", async () => {
    const app = await start(state({ ride: trip({ status: "in_progress" }) }), { getRide: async () => trip({ status: "completed", endedAt: Date.now() }) });
    act(() => app.store.home());
    await settle();
    await app.push({});
    expect(screen.queryByTestId("lost-ride-toast")).toBeNull();
    act(() => app.store.go("drive"));
    await settle();
    expect(screen.queryByTestId("toggle-online")).toBeNull(); // D4, not the dashboard
  });

  it("Ride still asks to go offline — with no 'you were set offline' note afterwards", async () => {
    const app = await start(state());
    act(() => app.store.home());
    await settle();
    act(() => app.store.go("ride"));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Go offline and leave?");
    await act(async () => app.store.leaveDriveConfirmed());
    await settle();
    expect(app.store.get().screen).toBe("ride");
    expect(history.state).toEqual({ screen: "ride" });
    act(() => history.back());
    await settle();
    expect(app.store.get().screen).toBe("home");
    act(() => app.store.go("drive"));
    await settle();
    expect(screen.getByTestId("driver-state")).toHaveTextContent("Offline");
    expect(screen.queryByText("You were set offline", { exact: false })).toBeNull();
  });

  it("Ride during a ride one drives: not now, said once", async () => {
    const app = await start(state({ ride: trip() }));
    act(() => app.store.go("catalog"));
    await settle();
    act(() => app.store.go("ride"));
    expect(app.store.get().screen).toBe("catalog");
    expect(app.store.get().leaveDrive).toBeNull();
    expect(screen.getByTestId("held-toast")).toHaveTextContent("You can order a ride after this one.");
  });

  it("standby never turns the driver online away from Drive (V137); on Drive it does", async () => {
    const getCurrentPosition = vi.fn();
    const nav = navigator as unknown as { geolocation?: unknown };
    const had = nav.geolocation;
    nav.geolocation = { getCurrentPosition, watchPosition: () => 1, clearWatch: () => {} };
    try {
      const app = await start(state({ driverOnline: false }));
      expect(app.store.get().screen).toBe("home");
      await app.push({ driverOnline: false, standby: true });
      expect(getCurrentPosition).not.toHaveBeenCalled();
      act(() => app.store.go("drive"));
      await settle();
      expect(getCurrentPosition).toHaveBeenCalled();
    } finally {
      nav.geolocation = had;
    }
  });

  it("set offline while the phone was locked on Home: back online there, on the phone that was driving", async () => {
    const getCurrentPosition = vi.fn();
    const nav = navigator as unknown as { geolocation?: unknown };
    const had = nav.geolocation;
    nav.geolocation = { getCurrentPosition, watchPosition: () => 1, clearWatch: () => {} };
    try {
      const app = await start(state());
      act(() => app.store.home());
      await settle();
      await app.push({ driverOnline: false, standby: true });
      expect(app.store.get().screen).toBe("home");
      expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    } finally {
      nav.geolocation = had;
    }
  });

  /** A phone whose location answers as told (or never). */
  async function withGeo(answer: "never" | "error" | "ok", run: () => Promise<void>): Promise<void> {
    const nav = navigator as unknown as { geolocation?: unknown };
    const had = nav.geolocation;
    nav.geolocation = {
      getCurrentPosition: (ok: (p: unknown) => void, no: (e: unknown) => void) => {
        if (answer === "ok") ok({ coords: { latitude: 52.2, longitude: 21, accuracy: 5, heading: null, speed: null }, timestamp: Date.now() });
        if (answer === "error") no({ code: 2, PERMISSION_DENIED: 1 });
      },
      watchPosition: () => 1,
      clearWatch: () => {}
    };
    try {
      await run();
    } finally {
      cleanup?.(); // the location watch is cleared while it is still there
      cleanup = null;
      nav.geolocation = had;
    }
  }
  const note = () => screen.queryByTestId("auto-offline-toast");
  /** Whether the note was ever put on the page, however briefly. */
  function watchNote() {
    const seen = vi.fn();
    const watch = new MutationObserver((records) => {
      const added = records.flatMap((r) => [...r.addedNodes]);
      if (added.some((n) => n instanceof Element && (n.matches('[data-testid="auto-offline-toast"]') || n.querySelector('[data-testid="auto-offline-toast"]')))) seen();
    });
    watch.observe(document.body, { childList: true, subtree: true });
    return { seen, stop: () => watch.disconnect() };
  }
  const away = async (backend: Partial<Backend> = {}) => {
    const app = await start(state(), backend);
    act(() => app.store.home());
    await settle();
    return app;
  };

  it("set offline elsewhere and not brought back: said once, a tap opens Drive", () =>
    withGeo("error", async () => {
      const app = await away();
      await app.push({ driverOnline: false, standby: true });
      expect(note()).toHaveTextContent("You were set offline");
      expect(note()).toHaveClass("toast", "toast-wide");
      fireEvent.click(note()!);
      await settle();
      expect(app.store.get().screen).toBe("drive");
      expect(note()).toBeNull();
      act(() => app.store.home());
      await settle();
      expect(note()).toBeNull();
    }));

  it("standby of a booked ride brings nobody back: said, and gone after 10 s or once online", async () => {
    const app = await away();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      app.server.my = state({ driverOnline: false, standby: true, standbyBooked: true });
      await act(async () => {
        app.store.applyMy(app.server.my);
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(note()).not.toBeNull();
      await act(async () => void (await vi.advanceTimersByTimeAsync(10_100)));
      expect(note()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    await app.push({});
    act(() => app.store.go("drive"));
    await settle();
    act(() => app.store.home());
    await settle();
    await app.push({ driverOnline: false, standby: true, standbyBooked: true }); // the next drop speaks again
    expect(note()).not.toBeNull();
    await app.push({});
    expect(note()).toBeNull();
  });

  it.each(["never", "ok"] as const)("no flash while the resume is under way or succeeds (location: %s)", (geo) =>
    withGeo(geo, async () => {
      const app = await away();
      const { seen, stop } = watchNote();
      await app.push({ driverOnline: false, standby: true });
      stop();
      expect(seen).not.toHaveBeenCalled();
      expect(app.setOnline).toHaveBeenCalledTimes(geo === "ok" ? 1 : 0);
    })
  );

  it("dropped behind a hidden page: nothing until it is shown, then the resume, no flash", () =>
    withGeo("ok", async () => {
      let hidden = false;
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
      const show = async (on: boolean) => {
        hidden = !on;
        act(() => void document.dispatchEvent(new Event("visibilitychange")));
        await settle();
      };
      let watch: ReturnType<typeof watchNote> | null = null;
      try {
        const app = await away();
        await show(false);
        watch = watchNote();
        await app.push({ driverOnline: false, standby: true });
        expect(app.setOnline).not.toHaveBeenCalled();
        await show(true);
        expect(app.setOnline).toHaveBeenCalledWith(true);
        expect(watch.seen).not.toHaveBeenCalled();
      } finally {
        watch?.stop();
        delete (document as unknown as { visibilityState?: unknown }).visibilityState;
      }
    }));

  it("another device going offline by hand says nothing here", async () => {
    const app = await away();
    await app.push({ driverOnline: false, standby: false });
    expect(note()).toBeNull();
    act(() => app.store.go("drive"));
    await settle();
    expect(screen.queryByText("You were set offline", { exact: false })).toBeNull();
  });

  it("chimes for a request only where its card is shown", async () => {
    const chime = vi.spyOn(device, "chime").mockImplementation(() => {});
    try {
      const app = await start(state({ driverOnline: false }));
      await app.push({ offer: OFFER }); // another device is driving: no card, no sound
      expect(chime).not.toHaveBeenCalled();
      await app.push({ driverOnline: false, offer: OFFER }); // nobody is: the card, with its sound
      expect(screen.getByTestId("offer-card")).toBeInTheDocument();
      expect(chime).toHaveBeenCalledTimes(1);
    } finally {
      chime.mockRestore();
    }
  });

  it("No to the go-offline question keeps the driver online where they are", async () => {
    const app = await start(state());
    act(() => app.store.home());
    await settle();
    act(() => app.store.go("ride"));
    fireEvent.click(screen.getByRole("button", { name: "No" }));
    expect(app.store.get().leaveDrive).toBeNull();
    expect(app.store.get().screen).toBe("home");
    expect(app.setOnline).not.toHaveBeenCalled();
  });

  it("Go offline on D1 returns to S1, the bar and banner gone", async () => {
    const app = await start(state());
    fireEvent.click(screen.getByTestId("toggle-online"));
    await settle();
    expect(app.setOnline).toHaveBeenCalledWith(false);
    expect(app.store.get().screen).toBe("home");
    expect(history.state).toEqual({ screen: "home" });
    expect(screen.queryByTestId("drive-bar")).toBeNull();
    expect(screen.queryByTestId("sharing-banner")).toBeNull();
  });

  it("a rider's own ride still holds its screen", async () => {
    const store = new AppStore();
    (store as unknown as { snap: object }).snap = { ...store.get(), phase: "ready", profile: PROFILE, screen: "ride", my: state({ driverOnline: false, ride: trip({ role: "rider" }) }) };
    store.go("home");
    store.openFromUrl("./?open=planned");
    expect(store.get().screen).toBe("ride");
    expect(store.get().heldNotice).toBe("planned");
    await waitFor(() => expect(store.quietForReload()).toBe(false));
  });

  it("my own ride as a rider stops the driving: no heartbeat, card, bar or note; it resumes after", async () => {
    const heartbeat = vi.fn(async () => state());
    const app = await start(state(), { heartbeat, getRide: async () => trip({ role: "rider", status: "completed", endedAt: Date.now() }) });
    expect(screen.getByTestId("sharing-banner")).toBeInTheDocument();
    await app.push({ ride: trip({ role: "rider" }), offer: OFFER });
    expect(app.store.get().screen).toBe("ride");
    expect(screen.queryByTestId("offer-card")).toBeNull();
    expect(screen.queryByTestId("drive-bar")).toBeNull();
    expect(screen.queryByText("online as a driver", { exact: false })).toBeNull();
    expect(app.presence.close).toHaveBeenCalled();
    const beats = heartbeat.mock.calls.length;
    await act(async () => new Promise((r) => setTimeout(r, CADENCE.heartbeatMs + 300)));
    expect(heartbeat.mock.calls.length).toBe(beats);
    await app.push({});
    expect(heartbeat.mock.calls.length).toBeGreaterThan(beats);
    expect(app.driverPresence).toHaveBeenCalledTimes(2);
    act(() => app.store.go("drive"));
    await settle();
    expect(screen.getByTestId("driver-state")).toHaveTextContent("Online");
    expect(screen.queryByText("You were set offline", { exact: false })).toBeNull();
  }, 15_000);

  it("a device on Home does not join when the account goes online — until it shows Drive", async () => {
    const heartbeat = vi.fn(async () => state());
    const app = await start(state({ driverOnline: false }), { heartbeat });
    await app.push({ offer: OFFER });
    expect(heartbeat).not.toHaveBeenCalled();
    expect(app.driverPresence).not.toHaveBeenCalled();
    expect(screen.queryByTestId("sharing-banner")).toBeNull();
    expect(screen.queryByTestId("offer-card")).toBeNull();
    await app.push({ driverOnline: false }); // the other device went offline: nothing to tell here
    await app.push({});
    expect(bar()).toHaveTextContent("Online");
    fireEvent.click(bar());
    await settle();
    expect(heartbeat).toHaveBeenCalled();
    expect(app.driverPresence).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("sharing-banner")).toBeInTheDocument();
    expect(screen.queryByText("You were set offline", { exact: false })).toBeNull();
    act(() => app.store.home()); // latched: it stays the driving device
    await settle();
    expect(screen.getByTestId("sharing-banner")).toBeInTheDocument();
  });

  it("what was done on the summary is still done after leaving and returning", async () => {
    let collected = false;
    const done = () => trip({ status: "completed", endedAt: Date.now(), collected });
    const app = await start(state({ ride: trip({ status: "in_progress" }) }), {
      getRide: async () => done(),
      markCollected: vi.fn(async () => {
        collected = true;
      })
    });
    await app.push({});
    fireEvent.click(screen.getByTestId("mark-paid"));
    await settle();
    expect(screen.queryByTestId("mark-paid")).toBeNull();
    act(() => app.store.home());
    await settle();
    act(() => app.store.go("drive"));
    await settle();
    expect(screen.getByTestId("after-ride-title")).toBeInTheDocument();
    expect(screen.queryByTestId("mark-paid")).toBeNull();
  });

  it("the request card shows a booked pickup's time", async () => {
    const app = await start(state());
    await app.push({ offer: { ...OFFER, scheduledFor: BOOKED } });
    expect(screen.getByTestId("booked-for")).toHaveTextContent("Booked pickup: 14:35");
  });
});
