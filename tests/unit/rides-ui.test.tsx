// Siosia 2.18 part 1 in the app: the rider's End ride (RIDE-2, FR-395), how a receipt says the ride
// ended, Stop notifications on D1 while offline (RIDE-5, FR-397), the offer card over every panel
// (RIDE-4, FR-398), a stopped GPS shown as last seen and the "share my location" choice kept across a
// reload (RIDE-6, FR-399).

import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Backend, RideChannel } from "../../src/backend/types";
import { DEFAULT_CONFIG } from "../../src/core/defaults";
import { ServerError, type Lang, type MyState, type OfferView, type RideView } from "../../src/core/types";
import { I18nProvider, translator } from "../../src/i18n";
import { AfterRide } from "../../src/screens/AfterRide";
import { DriverLayer } from "../../src/components/DriverLayer";
import { DriverApp, driverLostNotice } from "../../src/screens/driver/DriverApp";
import { DriverRuntimeProvider } from "../../src/state/driverRuntime";
import { RiderActive } from "../../src/screens/rider/RiderActive";
import type { GeoFix } from "../../src/services/geolocation";
import { fixAge, seenAtOf, sharingFor, STALE_FIX_MS, useRiderRuntime, type RiderRuntime } from "../../src/state/runtime";
import { AppStore, StoreContext } from "../../src/state/store";

vi.mock("../../src/components/MapView", () => ({ MapView: () => null }));

const BEFORE_218 = { ...DEFAULT_CONFIG, features: DEFAULT_CONFIG.features!.filter((f) => f !== "riderEnd") };
const MIN = 60_000;

function mount(lang: Lang, ui: ReactNode, opts: { backend?: Partial<Backend>; deployment?: typeof DEFAULT_CONFIG; extra?: Record<string, unknown> } = {}) {
  const store = new AppStore();
  store.backend = (opts.backend ?? {}) as Backend;
  (store as unknown as { snap: object }).snap = {
    ...store.get(),
    phase: "ready",
    lang,
    uid: "u",
    profile: { userId: "u", nickname: "Ola", language: lang, riderCancels: 0, driverCancels: 0, lateCancels: 0, rating: { mean: null, count: 0 } },
    deployment: opts.deployment ?? DEFAULT_CONFIG,
    cfg: { backend: "mock", map: {}, fallbackCenter: { lat: 52.23, lng: 21.01 } },
    ...opts.extra
  };
  const view = render(
    <StoreContext.Provider value={store}>
      <I18nProvider lang={lang}>{ui}</I18nProvider>
    </StoreContext.Provider>
  );
  return { store, view };
}

/** D1 as the app runs it (2.25): on Drive, under the driver's runtime, with the card that lives above it. */
function mountDrive(opts: Parameters<typeof mount>[2] = {}) {
  return mount(
    "en",
    <DriverRuntimeProvider>
      <DriverApp />
      <DriverLayer />
    </DriverRuntimeProvider>,
    { ...opts, extra: { screen: "drive", ...opts?.extra } }
  );
}

const ride = (over: Partial<RideView> = {}): RideView => ({
  id: "r1",
  status: "in_progress",
  role: "rider",
  pickup: { lat: 52.2, lng: 21, label: "Centrum" },
  dropoff: { lat: 52.25, lng: 21.05, label: "Praga" },
  estKm: 5.2,
  estMin: 14,
  fare: 25.5,
  currency: "PLN",
  fareIsEstimate: false,
  actualKm: null,
  actualMin: null,
  requestedAt: Date.now() - 90 * MIN,
  dispatchStartedAt: Date.now() - 90 * MIN,
  acceptedAt: Date.now() - 85 * MIN,
  departedAt: null,
  arrivedAt: Date.now() - 80 * MIN,
  startedAt: Date.now() - 30 * MIN,
  endedAt: null,
  cancelledBy: null,
  cancelReason: null,
  paid: false,
  collected: false,
  notifiedCount: 1,
  redispatchCount: 0,
  round: 1,
  expiresAt: Date.now(),
  scheduledFor: null,
  rider: { nickname: "Ola", rating: { mean: null, count: 0 } },
  driver: { nickname: "Roman", rating: { mean: null, count: 0 }, icon: null, vehicle: { make: "Skoda", model: "Fabia", colour: "Blue", plate: "WX 1", seats: 4 } },
  myRating: null,
  ...over
} as RideView);

const rt = (over: Partial<RiderRuntime> = {}): RiderRuntime => ({
  driverPos: { lat: 52.21, lng: 21.01, heading: null, accuracy: 5, t: Date.now() },
  driverSeenAt: Date.now(),
  driverPresent: true,
  sharingOn: true,
  setSharingOn: () => {},
  fix: null,
  ...over
});
const route = { line: null, km: 2, min: 5, estimate: false };

afterEach(() => {
  localStorage.clear();
});

describe("R3: End ride once the driver should long have pressed Complete (RIDE-2, FR-395)", () => {
  it("only after max(3 × the estimate, 60 min) in progress, only with the server's riderEnd; asks first, then ends", async () => {
    const onEnd = vi.fn();
    // 30 min in, estimate 14 min: not yet (60 min)
    const early = mount("en", <RiderActive ride={ride()} rt={rt()} route={route} busy={false} error={null} onCancel={() => {}} onEnd={onEnd} />);
    expect(screen.queryByTestId("rider-end")).toBeNull();
    early.view.unmount();
    // 61 min in
    const late = ride({ startedAt: Date.now() - 61 * MIN });
    const old = mount("en", <RiderActive ride={late} rt={rt()} route={route} busy={false} error={null} onCancel={() => {}} onEnd={onEnd} />, { deployment: BEFORE_218 });
    expect(screen.queryByTestId("rider-end")).toBeNull(); // a database before 2.18
    old.view.unmount();
    mount("pl", <RiderActive ride={late} rt={rt()} route={route} busy={false} error={null} onCancel={() => {}} onEnd={onEnd} />);
    expect(screen.getByTestId("rider-end")).toHaveTextContent("Kierowca nie oznaczył przejazdu");
    fireEvent.click(screen.getByTestId("rider-end-ride"));
    expect(onEnd).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "Zakończ przejazd" }).at(-1)!); // the confirmation's (not the driver's „Zakończ kurs”)
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("End ride refused as too early (this phone's clock ran ahead): the ride's own words, not the no-show's", async () => {
    const late = ride({ startedAt: Date.now() - 61 * MIN });
    const state = { serverNow: Date.now(), ride: late, offer: null, queuedOffers: 0, driverOnline: false, hasVehicle: false, nearbyRequests: null, pendingReceipt: null, bookings: 0, driverBookings: 0, hasProfile: true, standby: false, openBookings: 0, toAnswer: 0, openRequests: 0, unreadChats: 0, familyPending: 0, unreadNotifications: 0, planned: 0, nextPlanned: null } as unknown as MyState;
    const riderEnd = vi.fn(async () => {
      throw new ServerError("too_early");
    });
    const channel = { close: () => {}, sendSharingStop: () => {}, sendRiderPos: () => {}, sendDriverPos: () => {} };
    const { RiderApp } = await import("../../src/screens/rider/RiderApp");
    mount("en", <RiderApp />, {
      backend: { riderEnd, myState: async () => state, openRide: () => channel as unknown as RideChannel, watchDrivers: () => () => {} } as Partial<Backend>,
      extra: { my: state, screen: "ride" }
    });
    fireEvent.click(await screen.findByTestId("rider-end-ride"));
    fireEvent.click(screen.getAllByRole("button", { name: "End ride" }).at(-1)!);
    await waitFor(() => expect(riderEnd).toHaveBeenCalled());
    expect(await screen.findByText(/too early to end this ride/)).toBeInTheDocument();
    expect(screen.queryByText(/No-show is available/)).toBeNull();
  });

  it("never while the ride is not under way", () => {
    mount("en", <RiderActive ride={ride({ status: "arrived", startedAt: null, arrivedAt: Date.now() - 3 * 3600_000 })} rt={rt()} route={route} busy={false} error={null} onCancel={() => {}} onEnd={() => {}} />);
    expect(screen.queryByTestId("rider-end")).toBeNull();
  });

  it("the receipt says how the ride ended; the driver's D1 is told", () => {
    const done = (over: Partial<RideView>) => ride({ status: "completed", endedAt: Date.now(), ...over });
    const a = mount("en", <AfterRide ride={done({ cancelledBy: "rider", cancelReason: "rider_ended" })} onDone={() => {}} />);
    expect(screen.getByTestId("receipt-ended-how")).toHaveTextContent("You ended this ride");
    a.view.unmount();
    const b = mount("pl", <AfterRide ride={done({ role: "driver", cancelledBy: "system", cancelReason: "driver_silent" })} onDone={() => {}} />);
    expect(screen.getByTestId("receipt-ended-how")).toHaveTextContent("Zakończony sam");
    b.view.unmount();
    mount("en", <AfterRide ride={done({})} onDone={() => {}} />);
    expect(screen.queryByTestId("receipt-ended-how")).toBeNull();
    const t = translator("en");
    expect(driverLostNotice(t, done({ role: "driver", cancelReason: "rider_ended" }))).toMatch(/^The rider ended the ride/);
    expect(driverLostNotice(t, done({ role: "driver", cancelReason: "driver_silent" }))).toMatch(/ended by itself/);
    expect(driverLostNotice(t, done({ role: "driver" }))).toBeNull();
  });
});

describe("D1 (RIDE-5, RIDE-4)", () => {
  const my = (over: Partial<MyState>): MyState =>
    ({
      serverNow: Date.now(),
      ride: null,
      offer: null,
      queuedOffers: 0,
      driverOnline: false,
      hasVehicle: true,
      nearbyRequests: null,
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
    }) as MyState;
  const vehicle = { make: "Skoda", model: "Fabia", colour: "Blue", plate: "WX 1", seats: 4 };
  const backend = (extra: Partial<Backend> = {}): Partial<Backend> => ({
    earnings: async () => ({ todayTotal: 0, todayCount: 0, monthTotal: 0, monthCount: 0, currency: "PLN" }),
    myState: async () => my({}),
    onDriverPing: () => () => {},
    driverPresence: () => ({ track: () => {}, close: () => {} }) as unknown as ReturnType<Backend["driverPresence"]>,
    heartbeat: async () => my({ driverOnline: true }),
    ...extra
  });

  it("offers Stop notifications while offline with standby on, which ends it (no going online first)", async () => {
    const setOnline = vi.fn(async () => {});
    const { store } = mountDrive({ backend: backend({ setOnline }), extra: { vehicle, my: my({ standby: true }) } });
    // the standby resume may try to go online (no location here) — the row stays
    const row = await screen.findByTestId("standby-row");
    expect(row).toHaveTextContent("New-request notifications are still on");
    fireEvent.click(screen.getByTestId("stop-standby"));
    await waitFor(() => expect(setOnline).toHaveBeenCalledWith(false));
    act(() => store.applyMy(my({ standby: false })));
    await waitFor(() => expect(screen.queryByTestId("standby-row")).toBeNull());
  });

  it("no Stop notifications without standby, or while online", async () => {
    mountDrive({ backend: backend(), extra: { vehicle, my: my({}) } });
    expect(screen.queryByTestId("standby-row")).toBeNull();
  });

  it("standby of the driver's own: opening Drive resumes it, the row waiting while the fix comes; a booked ride's: never by itself", async () => {
    // a location that answers only when the test says so (an iPhone's fix takes a few seconds)
    let answer: ((p: GeolocationPosition) => void) | null = null;
    const nav = navigator as unknown as { geolocation?: unknown };
    const had = nav.geolocation;
    nav.geolocation = {
      getCurrentPosition: (ok: (p: GeolocationPosition) => void) => (answer = ok),
      watchPosition: () => 1,
      clearWatch: () => {}
    };
    try {
      const setOnline = vi.fn(async () => {});
      const own = mountDrive({ backend: backend({ setOnline }), extra: { vehicle, my: my({ standby: true }) } });
      await waitFor(() => expect(answer).not.toBeNull());
      expect(screen.queryByTestId("standby-row")).toBeNull(); // resuming: nothing to stop meanwhile
      await act(async () => answer!({ coords: { latitude: 52.2, longitude: 21, accuracy: 5, heading: null, speed: null }, timestamp: Date.now() } as unknown as GeolocationPosition));
      await waitFor(() => expect(setOnline).toHaveBeenCalledWith(true));
      own.view.unmount();

      answer = null;
      const setOnline2 = vi.fn(async () => {});
      mountDrive({ backend: backend({ setOnline: setOnline2 }), extra: { vehicle, my: my({ standby: true, standbyBooked: true }) } });
      expect(await screen.findByTestId("standby-row")).toBeInTheDocument();
      await new Promise((r) => setTimeout(r, 50));
      expect(answer).toBeNull(); // no location asked, no going online
      expect(setOnline2).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("stop-standby"));
      await waitFor(() => expect(setOnline2).toHaveBeenCalledWith(false));
    } finally {
      nav.geolocation = had;
    }
  });

  it("Complete after the rider's End ride: no error, the trip closes into its summary and D1's notice", async () => {
    const trip = ride({ role: "driver", status: "in_progress" });
    let ended = false;
    const advance = vi.fn(async () => {
      ended = true;
      throw new ServerError("illegal_transition");
    });
    const channel = { close: () => {}, sendSharingStop: () => {}, sendRiderPos: () => {}, sendDriverPos: () => {} };
    mountDrive({
      backend: backend({
        advance,
        openRide: () => channel as unknown as RideChannel,
        myState: async () => my(ended ? { driverOnline: true } : { driverOnline: true, ride: trip }),
        heartbeat: async () => my(ended ? { driverOnline: true } : { driverOnline: true, ride: trip }),
        getRide: async () => ({ ...trip, status: "completed", endedAt: Date.now(), cancelledBy: "rider", cancelReason: "rider_ended" }) as RideView
      }),
      extra: { vehicle, my: my({ driverOnline: true, ride: trip }) }
    });
    fireEvent.click(await screen.findByTestId("complete-trip"));
    await waitFor(() => expect(advance).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId("complete-trip")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("That action is no longer possible.")).toBeNull();
  });

  it("a step the rider's cancel overtook (Start trip → illegal_transition, the ride gone): D1 shows no trip error", async () => {
    const trip = ride({ role: "driver", status: "arrived", startedAt: null });
    let gone = false;
    const advance = vi.fn(async () => {
      gone = true;
      throw new ServerError("illegal_transition");
    });
    const channel = { close: () => {}, sendSharingStop: () => {}, sendRiderPos: () => {}, sendDriverPos: () => {} };
    const { store } = mountDrive({
      backend: backend({
        advance,
        openRide: () => channel as unknown as RideChannel,
        myState: async () => my(gone ? { driverOnline: true } : { driverOnline: true, ride: trip }),
        heartbeat: async () => my(gone ? { driverOnline: true } : { driverOnline: true, ride: trip }),
        getRide: async () => ({ ...trip, status: "cancelled", endedAt: Date.now(), cancelledBy: "rider", cancelReason: null }) as RideView
      }),
      extra: { vehicle, my: my({ driverOnline: true, ride: trip }) }
    });
    // a phone renders the refreshed state (D1, its effects run) before the step's error comes back
    const refresh = store.refresh.bind(store);
    store.refresh = async () => {
      await refresh();
      await new Promise((r) => setTimeout(r, 20));
    };
    fireEvent.click(await screen.findByTestId("start-trip"));
    await waitFor(() => expect(advance).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId("start-trip")).toBeNull());
    await act(async () => new Promise((r) => setTimeout(r, 30))); // run() settled
    expect(screen.queryByText("That action is no longer possible.")).toBeNull();
  });

  it("a step that fails while the ride goes on still shows its error", async () => {
    const trip = ride({ role: "driver", status: "arrived", startedAt: null });
    const advance = vi.fn(async () => {
      throw new ServerError("illegal_transition");
    });
    const channel = { close: () => {}, sendSharingStop: () => {}, sendRiderPos: () => {}, sendDriverPos: () => {} };
    mountDrive({
      backend: backend({
        advance,
        openRide: () => channel as unknown as RideChannel,
        myState: async () => my({ driverOnline: true, ride: trip }),
        heartbeat: async () => my({ driverOnline: true, ride: trip })
      }),
      extra: { vehicle, my: my({ driverOnline: true, ride: trip }) }
    });
    fireEvent.click(await screen.findByTestId("start-trip"));
    expect(await screen.findByText("That action is no longer possible.")).toBeInTheDocument();
  });

  it("accepting an offer over open panels closes them: the trip under them is the screen", async () => {
    const offer = { id: "o3", rideId: "r7", status: "offered", offeredAt: Date.now(), driverDistanceKm: 1, pickup: { lat: 52.2, lng: 21, label: "Centrum" }, dropoff: { lat: 52.25, lng: 21.05, label: "Praga" }, estKm: 5, estMin: 12, fare: 20, currency: "PLN", fareIsEstimate: false, rider: { nickname: "Ola", rating: { mean: null, count: 0 } } } as OfferView;
    const trip = ride({ id: "r7", role: "driver", status: "accepted", arrivedAt: null, startedAt: null });
    let current = my({ driverOnline: true, offer });
    const decideOffer = vi.fn(async () => {
      current = my({ driverOnline: true, ride: trip });
      return "ok" as const;
    });
    const channel = { close: () => {}, sendSharingStop: () => {}, sendRiderPos: () => {}, sendDriverPos: () => {} };
    const { store } = mountDrive({
      backend: backend({ decideOffer, openRide: () => channel as unknown as RideChannel, heartbeat: async () => current, myState: async () => current }),
      extra: { vehicle, my: current }
    });
    await screen.findByTestId("offer-card");
    act(() => store.openPanel("history"));
    expect(store.get().panel).toBe("history");
    fireEvent.click(screen.getByTestId("accept-offer"));
    await waitFor(() => expect(decideOffer).toHaveBeenCalledWith("o3", "accept"));
    await waitFor(() => expect(store.get().panel).toBeNull());
    expect(await screen.findByTestId("arrived")).toBeInTheDocument();
  });

  it("a new offer leaves the open panels as they are; the card takes the focus", async () => {
    const offer = { id: "o2", rideId: "r8", status: "offered", offeredAt: Date.now(), driverDistanceKm: 1, pickup: { lat: 52.2, lng: 21, label: "Centrum" }, dropoff: { lat: 52.25, lng: 21.05, label: "Praga" }, estKm: 5, estMin: 12, fare: 20, currency: "PLN", fareIsEstimate: false, rider: { nickname: "Ola", rating: { mean: null, count: 0 } } } as OfferView;
    let current = my({ driverOnline: true });
    const { store } = mountDrive({ backend: backend({ heartbeat: async () => current, myState: async () => current }), extra: { vehicle, my: current } });
    await act(async () => new Promise((r) => setTimeout(r, 50))); // the going-online beat answered
    act(() => store.openPanel("history"));
    current = my({ driverOnline: true, offer });
    act(() => store.applyMy(current));
    const card = await screen.findByTestId("offer-card");
    expect(store.get().panel).toBe("history");
    expect(card).toHaveAttribute("aria-modal", "true");
    expect(document.activeElement).toBe(card);
  });

  it("the offer card sits on the page itself, over a panel opened while it is up", async () => {
    const offer: OfferView = {
      id: "o1",
      rideId: "r9",
      status: "offered",
      offeredAt: Date.now(),
      driverDistanceKm: 1.2,
      pickup: { lat: 52.2, lng: 21, label: "Centrum" },
      dropoff: { lat: 52.25, lng: 21.05, label: "Praga" },
      estKm: 5,
      estMin: 12,
      fare: 20,
      currency: "PLN",
      fareIsEstimate: false,
      rider: { nickname: "Ola", rating: { mean: null, count: 0 } }
    } as OfferView;
    const { store } = mountDrive({ backend: backend({ decideOffer: vi.fn(async () => "ok" as const), heartbeat: async () => my({ driverOnline: true, offer }) }), extra: { vehicle, my: my({ driverOnline: true, offer }) } });
    const card = await screen.findByTestId("offer-card");
    expect(card.parentElement).toBe(document.body); // not inside the screen's own layer, under every panel
    expect(card.closest(".screen")).toBeNull();
    act(() => store.openPanel("history"));
    expect(store.get().panel).toBe("history");
    expect(screen.getByTestId("offer-card").parentElement).toBe(document.body);
    // the stylesheet puts it over the panels (1500) and under the dialogs (2000)
    const css = (await import("node:fs")).readFileSync("src/styles/theme.css", "utf-8");
    expect(css).toMatch(/body > \.offer \{\s*position: fixed;\s*z-index: 1550;/);
  });
});

describe("live positions (RIDE-6, FR-399, V138)", () => {
  const fix = (t: number): GeoFix => ({ lat: 52.2, lng: 21, accuracy: 5, heading: null, speed: null, t });

  it("a keep-alive sends its fix's age on the sender's clock; a fix older than 2 min counts as seen that long ago", () => {
    const now = Date.UTC(2026, 10, 30, 9);
    expect(fixAge(fix(now - 5 * MIN), false, now)).toBe(5 * MIN);
    expect(fixAge(fix(now + 1000), false, now)).toBe(0); // never ahead of this phone's clock
    expect(fixAge(fix(now - 5 * MIN), true, now)).toBe(0); // a simulated position is always current
    expect(seenAtOf(30_000, now)).toBe(now); // a fix a moment old: live
    expect(seenAtOf(STALE_FIX_MS + 1, now)).toBe(now - STALE_FIX_MS - 1); // a stopped GPS
    expect(seenAtOf(undefined, now)).toBe(now); // an app before 2.18 sends no age: live
  });

  it("two phones' clocks never matter: the age is the sender's own (finding: a clock 3 min behind)", () => {
    const driverNow = Date.UTC(2026, 10, 30, 9); // the driver's phone runs 3 min behind the rider's
    const riderNow = driverNow + 3 * MIN;
    const sent = { t: driverNow, age: fixAge(fix(driverNow - 2000), false, driverNow) };
    expect(seenAtOf(sent.age, riderNow)).toBe(riderNow); // a fresh fix stays live
  });

  it("a quiet watch is asked for a fresh fix before the keep-alive resends an old one", async () => {
    const { geo } = await import("../../src/services/geolocation");
    const spy = vi.spyOn(geo, "refresh").mockImplementation(() => {});
    const channel = { close: () => {}, sendSharingStop: () => {}, sendRiderPos: vi.fn(), sendDriverPos: () => {} };
    const store = new AppStore();
    store.backend = { openRide: () => channel } as unknown as Backend;
    const wrap = ({ children }: { children: ReactNode }) => <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
    vi.useFakeTimers();
    try {
      act(() => geo.push(fix(Date.now() - 10_000))); // a fresh fix, then the watch goes quiet
      const h = renderHook(() => useRiderRuntime(ride({ status: "accepted", startedAt: null })), { wrapper: wrap });
      act(() => void vi.advanceTimersByTime(20_000));
      expect(spy).not.toHaveBeenCalled(); // under 45 s old: resent as it is
      act(() => void vi.advanceTimersByTime(20_000));
      expect(spy).toHaveBeenCalled(); // older: asked for afresh (the answer comes as a watch fix)
      expect(channel.sendRiderPos).toHaveBeenCalled(); // and the keep-alive still goes out
      h.unmount();
    } finally {
      vi.useRealTimers();
      spy.mockRestore();
    }
  });

  it("R3 says 'last seen 5 min ago' for a car whose GPS stopped and drops its ETA", () => {
    const seen = seenAtOf(5 * MIN, Date.now());
    mount("en", <RiderActive ride={ride({ status: "accepted", startedAt: null })} rt={rt({ driverSeenAt: seen })} route={route} busy={false} error={null} onCancel={() => {}} />);
    expect(screen.getByTestId("driver-last-seen")).toHaveTextContent("Last seen 5 min ago");
    expect(screen.getByTestId("ride-status")).not.toHaveTextContent("ETA");
  });

  it("'share my location' turned off for a ride stays off after a reload; another ride starts with it on", () => {
    const channel = { close: () => {}, sendSharingStop: () => {}, sendRiderPos: () => {}, sendDriverPos: () => {} } as unknown as RideChannel;
    const store = new AppStore();
    store.backend = { openRide: () => channel } as unknown as Backend;
    const wrap = ({ children }: { children: ReactNode }) => <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
    const r = ride({ status: "accepted", startedAt: null });
    const first = renderHook(() => useRiderRuntime(r), { wrapper: wrap });
    expect(first.result.current.sharingOn).toBe(true);
    act(() => first.result.current.setSharingOn(false));
    expect(first.result.current.sharingOn).toBe(false);
    first.unmount();
    const reloaded = renderHook(() => useRiderRuntime(r), { wrapper: wrap });
    expect(reloaded.result.current.sharingOn).toBe(false);
    reloaded.unmount();
    expect(sharingFor("r1")).toBe(false);
    expect(sharingFor("r2")).toBe(true);
    const other = renderHook(() => useRiderRuntime(ride({ id: "r2", status: "accepted", startedAt: null })), { wrapper: wrap });
    expect(other.result.current.sharingOn).toBe(true);
    act(() => other.result.current.setSharingOn(true));
    other.unmount();
    // turning it back on forgets the choice
    const again = renderHook(() => useRiderRuntime(r), { wrapper: wrap });
    act(() => again.result.current.setSharingOn(true));
    expect(sharingFor("r1")).toBe(true);
    again.unmount();
  });
});
