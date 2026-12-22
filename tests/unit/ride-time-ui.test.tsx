// 2.25 (FR-420–422, V157): the slider sheet, the ride's own box and the card on every screen.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/App";
import type { Backend, RideChannel } from "../../src/backend/types";
import { RiderBookingCard } from "../../src/screens/Bookings";
import { RideTimeBox, timeRideOf } from "../../src/components/RideTime";
import { RiderActive } from "../../src/screens/rider/RiderActive";
import { DEFAULT_CONFIG } from "../../src/core/defaults";
import { ServerError, type MyState, type Profile, type RideTimeAsk, type RideView } from "../../src/core/types";
import { I18nProvider } from "../../src/i18n";
import * as device from "../../src/services/device";
import { AppStore, StoreContext } from "../../src/state/store";

vi.mock("../../src/components/MapView", () => ({ MapView: () => null }));
vi.mock("../../src/services/routing", () => ({ getRoute: async () => ({ km: 5, min: 12, line: [], estimate: false }) }));

const MIN = 60_000;
const NOW = new Date(2027, 0, 5, 14, 0, 30).getTime();
const AT = new Date(2027, 0, 5, 14, 30).getTime();

const PROFILE = {
  userId: "u", nickname: "Roman", language: "en", riderCancels: 0, driverCancels: 0, lateCancels: 0, rating: { mean: null, count: 0 },
  masterId: null, masterRole: null, icon: null, photo: null, publicId: "pub-roman", offers: [], offersPreset: false, home: null
} as unknown as Profile;
const VEHICLE = { make: "Kia", model: "Ceed", colour: "Blue", plate: "WX1", seats: 4 };

const ride = (over: Partial<RideView> = {}): RideView =>
  ({
    id: "r1", status: "scheduled", role: "rider", round: 1, redispatchCount: 0,
    pickup: { lat: 52.2, lng: 21, label: "Centrum" }, dropoff: { lat: 52.25, lng: 21.05, label: "Praga" },
    estKm: 5, estMin: 12, fare: 20, currency: "PLN", scheduledFor: AT, requestedAt: NOW, departedAt: null, arrivedAt: null, startedAt: null,
    cancelledBy: null, cancelReason: null, unread: 0,
    driver: { nickname: "Ewa", rating: { mean: null, count: 0 }, vehicle: null },
    rider: { nickname: "Toria", rating: { mean: null, count: 0 } },
    ...over
  }) as unknown as RideView;

const ask = (over: Partial<RideTimeAsk> = {}): RideTimeAsk => ({ id: "ta1", to: AT + 10 * MIN, from: AT, by: "rider", mine: false, at: NOW, ...over });

const state = (over: Partial<MyState> = {}): MyState => ({
  serverNow: Date.now(), ride: null, offer: null, queuedOffers: 0, driverOnline: false, hasVehicle: true, nearbyRequests: null,
  pendingReceipt: null, bookings: 0, driverBookings: 0, hasProfile: true, standby: false, openBookings: 0, toAnswer: 0, openRequests: 0,
  unreadChats: 0, familyPending: 0, unreadNotifications: 0, planned: 0, nextPlanned: null, ...over
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
  localStorage.clear();
});
afterEach(async () => {
  await settle();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(1);
  });
}

function makeStore(backend: Partial<Backend>, features = true): AppStore {
  const store = new AppStore();
  store.backend = backend as Backend;
  (store as unknown as { snap: object }).snap = {
    ...store.get(), uid: "u", lang: "en", phase: "ready",
    deployment: features ? DEFAULT_CONFIG : { ...DEFAULT_CONFIG, features: [] },
    cfg: { backend: "supabase", map: {}, fallbackCenter: { lat: 52.23, lng: 21.01 } }
  };
  return store;
}

const calls = () => {
  const askRideTime = vi.fn(async () => ride());
  const answerRideTime = vi.fn(async () => ride());
  const myState = vi.fn(async () => state());
  return { askRideTime, answerRideTime, myState };
};

/** The ride's box alone. */
async function box(r: RideView, eta?: number | null, backend = calls(), features = true) {
  const store = makeStore(backend as unknown as Partial<Backend>, features);
  const view = render(
    <StoreContext.Provider value={store}>
      <I18nProvider lang="en">
        <RideTimeBox ride={timeRideOf(r)} eta={eta} />
      </I18nProvider>
    </StoreContext.Provider>
  );
  await settle();
  return { view, store, ...backend };
}

const open = async () => {
  fireEvent.click(screen.getByTestId("ride-time-change"));
  await settle();
  return screen.getByTestId("ride-time-slider") as HTMLInputElement;
};
const slide = (el: HTMLInputElement, v: number) => fireEvent.change(el, { target: { value: String(v) } });
const send = async () => {
  fireEvent.click(screen.getByTestId("ride-time-send"));
  await settle();
};

describe("the slider", () => {
  it("rider, booked: 1–15 min later, starts at 5, sends the shown time", async () => {
    const app = await box(ride());
    const s = await open();
    expect([s.min, s.max, s.value]).toEqual(["1", "15", "5"]);
    expect(document.activeElement).toBe(s);
    slide(s, 10);
    expect(screen.getByTestId("ride-time-live")).toHaveTextContent("14:30 → 14:40 · 10 min later");
    expect(s).toHaveAttribute("aria-valuetext", "14:40, 10 min later");
    expect(screen.getByTestId("ride-time-send")).toHaveTextContent("Ask Ewa");
    await send();
    expect(app.askRideTime).toHaveBeenCalledWith("r1", AT + 10 * MIN);
    expect(screen.queryByTestId("ride-time-sheet")).toBeNull();
  });

  it("driver, booked: 15 either way; no change can't be sent", async () => {
    await box(ride({ role: "driver" }));
    const s = await open();
    expect([s.min, s.max, s.value]).toEqual(["-15", "15", "5"]);
    expect(screen.getByTestId("ride-time-ends")).toHaveTextContent("14:15");
    expect(screen.getByTestId("ride-time-ends")).toHaveTextContent("14:45");
    slide(s, 0);
    expect(screen.getByTestId("ride-time-send")).toBeDisabled();
    slide(s, -3);
    expect(screen.getByTestId("ride-time-live")).toHaveTextContent("14:30 → 14:27 · 3 min earlier");
  });

  it("Escape closes; a booking nobody took says Change the time", async () => {
    await box(ride({ driver: null }));
    await open();
    expect(screen.getByTestId("ride-time-send")).toHaveTextContent("Change the time");
    fireEvent.keyDown(document, { key: "Escape" });
    await settle();
    expect(screen.queryByTestId("ride-time-sheet")).toBeNull();
  });

  it("the booked time has passed: the rider picks up to now + 15", async () => {
    vi.setSystemTime(AT + 20 * MIN + 30_000);
    await box(ride({ status: "arrived" }));
    const s = await open();
    expect([s.min, s.max]).toEqual(["21", "35"]);
  });

  it("a ride for now counts from the expected arrival", async () => {
    const app = await box(ride({ status: "accepted", scheduledFor: null }), 11.2);
    const s = await open();
    expect(screen.getByTestId("ride-time-sheet")).toHaveTextContent("Expected at 14:12");
    expect([s.min, s.max]).toEqual(["1", "15"]);
    await send();
    expect(app.askRideTime).toHaveBeenCalledWith("r1", new Date(2027, 0, 5, 14, 17).getTime());
  });

  it("the rider's ride: a stale driver position still gives the expected arrival", async () => {
    const r = ride({ status: "accepted", scheduledFor: null });
    const store = makeStore(calls() as unknown as Partial<Backend>);
    render(
      <StoreContext.Provider value={store}>
        <I18nProvider lang="en">
          <RiderActive
            ride={r}
            rt={{ driverPos: { lat: 52.2, lng: 21, heading: null, accuracy: 5, t: NOW }, driverSeenAt: NOW - 60_000, driverPresent: true, sharingOn: false, setSharingOn: () => {}, fix: null }}
            route={{ line: null, km: 4, min: 11.2, estimate: false }}
            busy={false}
            error={null}
            onCancel={() => {}}
          />
        </I18nProvider>
      </StoreContext.Provider>
    );
    await settle();
    expect(screen.getByTestId("driver-last-seen")).toBeInTheDocument();
    await open();
    expect(screen.getByTestId("ride-time-sheet")).toHaveTextContent("Expected at 14:12");
  });

  it.each(["rider", "driver"] as const)("a ride for now and no position at all (%s): just times, nothing 'expected'", async (role) => {
    const app = await box(ride({ status: "accepted", scheduledFor: null, role }), null);
    const s = await open();
    expect(screen.getByTestId("ride-time-sheet")).not.toHaveTextContent("Expected at");
    expect(screen.getByTestId("ride-time-ends")).not.toHaveTextContent(/later|earlier|same/);
    expect([s.min, s.max]).toEqual(role === "rider" ? ["1", "15"] : ["0", "15"]);
    slide(s, 3);
    expect(screen.getByTestId("ride-time-live").textContent).toBe("New pickup: 14:04");
    expect(s).toHaveAttribute("aria-valuetext", "14:04");
    slide(s, Number(s.min));
    await send();
    expect(app.askRideTime).toHaveBeenCalledWith("r1", new Date(2027, 0, 5, 14, role === "rider" ? 2 : 1).getTime());
  });

  it("a ride for now, the car there: the driver cannot go into the past", async () => {
    await box(ride({ status: "arrived", role: "driver", scheduledFor: null }), 0);
    const s = await open();
    expect([s.min, s.max]).toEqual(["0", "15"]);
  });

  it("a time that passed meanwhile is not sent; the range is counted again", async () => {
    const app = await box(ride({ status: "arrived", scheduledFor: null }), 0);
    const s = await open();
    slide(s, 2);
    vi.setSystemTime(NOW + 5 * MIN);
    await send();
    expect(app.askRideTime).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("no longer possible");
    expect(screen.getByTestId("ride-time-sheet")).toHaveTextContent("Expected at 14:06");
  });

  it("bad_time and overlap have their own words; a double tap sends once", async () => {
    const c = calls();
    c.askRideTime.mockRejectedValue(new ServerError("overlap"));
    await box(ride({ role: "driver" }), undefined, c);
    await open();
    fireEvent.click(screen.getByTestId("ride-time-send"));
    fireEvent.click(screen.getByTestId("ride-time-send"));
    await settle();
    expect(c.askRideTime).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent("That time clashes with another ride or appointment");
    c.askRideTime.mockRejectedValue(new ServerError("bad_time"));
    await send();
    expect(screen.getByRole("alert")).toHaveTextContent("no longer possible");
  });
});

describe("the box in a ride's card", () => {
  it("mine: waiting, and Take back", async () => {
    const app = await box(ride({ timeAsk: ask({ mine: true }) }));
    expect(screen.getByTestId("ride-time-waiting")).toHaveTextContent("Asked for 14:40 — waiting for Ewa");
    fireEvent.click(screen.getByTestId("ride-time-withdraw"));
    await settle();
    expect(app.answerRideTime).toHaveBeenCalledWith("r1", "ta1", "withdraw");
  });

  it("the other side's: old → new, Accept and Decline, or another time", async () => {
    const app = await box(ride({ role: "driver", timeAsk: ask() }));
    expect(screen.getByTestId("ride-time-times")).toHaveTextContent("14:30 → 14:40");
    fireEvent.click(screen.getByTestId("ride-time-decline"));
    await settle();
    fireEvent.click(screen.getByTestId("ride-time-accept"));
    await settle();
    expect(app.answerRideTime.mock.calls.map((c) => (c as unknown[])[2])).toEqual(["decline", "accept"]);
    fireEvent.click(screen.getByTestId("ride-time-counter"));
    expect(screen.getByTestId("ride-time-sheet")).toBeInTheDocument();
  });

  it("a stale answer and a clash are told", async () => {
    const c = calls();
    c.answerRideTime.mockRejectedValueOnce(new ServerError("changed"));
    await box(ride({ timeAsk: ask({ by: "driver" }) }), undefined, c);
    fireEvent.click(screen.getByTestId("ride-time-accept"));
    await settle();
    expect(screen.getByRole("alert")).toHaveTextContent("This changed in the meantime.");
    c.answerRideTime.mockRejectedValueOnce(new ServerError("overlap"));
    fireEvent.click(screen.getByTestId("ride-time-accept"));
    await settle();
    expect(screen.getByRole("alert")).toHaveTextContent("That time clashes with another ride or appointment");
    expect(c.myState).toHaveBeenCalledTimes(2);
  });

  it("feature off, or a ride under way: nothing", async () => {
    const off = await box(ride({ timeAsk: ask() }), undefined, calls(), false);
    expect(off.view.container).toBeEmptyDOMElement();
    off.view.unmount();
    const trip = await box(ride({ status: "in_progress" }));
    expect(trip.view.container).toBeEmptyDOMElement();
  });

  it("is on a booking card", async () => {
    const store = makeStore(calls() as unknown as Partial<Backend>);
    render(
      <StoreContext.Provider value={store}>
        <I18nProvider lang="en">
          <RiderBookingCard r={ride()} onChanged={() => {}} />
        </I18nProvider>
      </StoreContext.Provider>
    );
    expect(screen.getByTestId("ride-time-change")).toHaveTextContent("Change pickup time");
  });
});

/** The real app, launched with that state. */
async function start(first: MyState, features = true) {
  const server = { my: first };
  const c = calls();
  history.pushState(null, "", "/");
  const store = new AppStore();
  store.backend = {
    getProfile: async () => PROFILE,
    getVehicle: async () => VEHICLE,
    onMyChanges: () => () => {},
    onDriverPing: () => () => {},
    ...c,
    myState: async () => ({ ...server.my, serverNow: Date.now() }),
    heartbeat: async () => ({ ...server.my, serverNow: Date.now() }),
    getRide: async () => ride(),
    earnings: async () => ({ todayTotal: 0, todayCount: 0, monthTotal: 0, monthCount: 0, currency: "PLN" }),
    planned: async () => ({ appointments: [], rides: [], open: [] }),
    openBookings: async () => [],
    bookings: async () => [],
    catalog: async () => [],
    watchDrivers: () => () => {},
    openRide: () => ({ close() {}, sendSharingStop() {}, sendDriverPos() {}, sendRiderPos() {} }) as unknown as RideChannel,
    driverPresence: () => ({ track() {}, close() {} }) as unknown as ReturnType<Backend["driverPresence"]>,
    setOnline: async () => {}
  } as unknown as Backend;
  (store as unknown as { snap: object }).snap = {
    ...store.get(), uid: "u", lang: "en",
    deployment: features ? DEFAULT_CONFIG : { ...DEFAULT_CONFIG, features: [] },
    cfg: { backend: "supabase", map: {}, fallbackCenter: { lat: 52.23, lng: 21.01 } }
  };
  await (store as unknown as { afterMember(): Promise<void> }).afterMember();
  store.boot = async () => {};
  render(<App store={store} />);
  await settle();
  const push = async (my: Partial<MyState>) => {
    server.my = state(my);
    act(() => store.applyMy(server.my));
    await settle();
  };
  return { store, push, ...c };
}

describe("the card on every screen", () => {
  const asked = () => ride({ role: "driver", timeAsk: ask({ id: "card-1" }) });

  it("shows away from Drive, chimes once, answers, and hides for good with ×", async () => {
    const chime = vi.spyOn(device, "chime").mockImplementation(() => {});
    const app = await start(state({ timeAsk: asked() }));
    act(() => app.store.go("planned"));
    await settle();
    const card = screen.getByTestId("ride-time-card");
    expect(card).toHaveTextContent("Toria asks for a new pickup time");
    expect(card).toHaveTextContent("14:30 → 14:40");
    expect(card).toHaveTextContent("Centrum");
    await app.push({ timeAsk: asked() });
    act(() => app.store.home());
    await settle();
    expect(chime).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("ride-time-card-accept"));
    await settle();
    expect(app.answerRideTime).toHaveBeenCalledWith("r1", "card-1", "accept");
    await app.push({ timeAsk: asked() });
    fireEvent.click(screen.getByTestId("ride-time-hide"));
    await app.push({ timeAsk: asked() });
    expect(screen.queryByTestId("ride-time-card")).toBeNull();
    expect(JSON.parse(localStorage.getItem("siosia.hiddenTimeAsks.u") ?? JSON.stringify(device.readPref("hiddenTimeAsks.u", [])))).toContain("card-1");
  });

  it("one set of Accept buttons while the card is up over the ride's own box", async () => {
    vi.spyOn(device, "chime").mockImplementation(() => {});
    const r = ride({ role: "driver", status: "accepted", timeAsk: ask({ id: "card-2" }) });
    await start(state({ ride: r, timeAsk: r, driverOnline: true }));
    expect(screen.getByTestId("ride-time-card-accept")).toBeInTheDocument();
    expect(screen.queryByTestId("ride-time-accept")).toBeNull();
    expect(screen.getByTestId("ride-time-counter")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ride-time-hide"));
    await settle();
    expect(screen.getByTestId("ride-time-accept")).toBeInTheDocument();
  });

  it("goes when its time passes; feature off shows none", async () => {
    vi.spyOn(device, "chime").mockImplementation(() => {});
    await start(state({ timeAsk: ride({ role: "driver", timeAsk: ask({ id: "card-3", to: NOW + 3000 }) }) }));
    expect(screen.getByTestId("ride-time-card")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.queryByTestId("ride-time-card")).toBeNull();
  });

  it("an open sheet closes for a request card shown here, not for one this device does not show", async () => {
    vi.spyOn(device, "chime").mockImplementation(() => {});
    const offer = {
      id: "o1", rideId: "r9", status: "offered", offeredAt: NOW, driverDistanceKm: 1, pickup: ride().pickup, dropoff: ride().dropoff,
      estKm: 5, estMin: 12, fare: 20, currency: "PLN", fareIsEstimate: false, rider: ride().rider
    } as unknown as MyState["offer"];
    const app = await start(state({ bookings: 1 }));
    app.store.api.bookings = async () => [ride()];
    act(() => app.store.go("planned"));
    await settle();
    app.store.api.planned = async () => ({ appointments: [], rides: [ride()], open: [] }) as never;
    await app.push({ planned: 1 });
    await open();
    await app.push({ offer, driverOnline: true }); // another device is the one driving
    expect(screen.queryByTestId("offer-card")).toBeNull();
    expect(screen.getByTestId("ride-time-sheet")).toBeInTheDocument();
    await app.push({ offer, driverOnline: false });
    expect(screen.getByTestId("offer-card")).toBeInTheDocument();
    expect(screen.queryByTestId("ride-time-sheet")).toBeNull();
  });

  it("is off without the feature", async () => {
    await start(state({ timeAsk: asked() }), false);
    expect(screen.queryByTestId("ride-time-card")).toBeNull();
  });

  it("tells the asker the answer on the active ride, not after their own Take back", async () => {
    const mine = (id: string) => ride({ status: "accepted", timeAsk: ask({ id, mine: true }) });
    const app = await start(state({ ride: mine("m1") }));
    await app.push({ ride: ride({ status: "accepted", scheduledFor: AT + 10 * MIN }) });
    expect(screen.getByTestId("ride-time-toast")).toHaveTextContent("Ewa accepted: pickup 14:40");
    fireEvent.click(screen.getByTestId("ride-time-toast"));
    await app.push({ ride: mine("m2") });
    await app.push({ ride: ride({ status: "accepted" }) });
    expect(screen.getByTestId("ride-time-toast")).toHaveTextContent("The pickup time stays 14:30");
    fireEvent.click(screen.getByTestId("ride-time-toast"));
    await app.push({ ride: mine("m3") });
    fireEvent.click(screen.getByTestId("ride-time-withdraw"));
    await settle();
    await app.push({ ride: ride({ status: "accepted" }) });
    expect(screen.queryByTestId("ride-time-toast")).toBeNull();
  });
});
