// 2.25 (FR-419, V156): the driver roams, so the online loop (useDriverRuntime) is mounted once for
// the whole app, not by D1. It runs in a host that draws nothing and publishes into a small store:
// only what reads it re-renders on a GPS fix, and the app's tree never changes shape, so no screen or
// panel remounts (and no heartbeat, channel or wake lock restarts) on navigation.

import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { OfferView, RideView } from "../core/types";
import { shownOffer, useDriverRuntime, type DriverRuntime } from "./runtime";
import { useApp } from "./store";

/** A ride that ended without the driver, as D1 shows it: the summary (D4) and / or a notice. */
export interface GoneRide {
  ended: RideView | null;
  notice: string | null;
}

class Box<T extends object | null> {
  private listeners = new Set<() => void>();
  constructor(private value: T) {}
  get = (): T => this.value;
  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  set = (next: T): void => {
    const prev = this.value as Record<string, unknown> | null;
    const to = next as Record<string, unknown> | null;
    if (prev === to || (prev && to && Object.keys(to).every((k) => Object.is(prev[k], to[k])))) return;
    this.value = next;
    this.listeners.forEach((l) => l());
  };
}

interface Boxes {
  rt: Box<DriverRuntime | null>;
  gone: Box<GoneRide>;
}

const Context = createContext<Boxes | null>(null);

function Host({ box }: { box: Box<DriverRuntime | null> }) {
  const rt = useDriverRuntime();
  useLayoutEffect(() => box.set(rt));
  useLayoutEffect(() => () => box.set(null), [box]);
  return null;
}

/** Runs the driver's runtime for a member with a car who may drive (FR-085). */
export function DriverRuntimeProvider({ children }: { children: ReactNode }) {
  const app = useApp();
  const [boxes] = useState<Boxes>(() => ({ rt: new Box<DriverRuntime | null>(null), gone: new Box<GoneRide>({ ended: null, notice: null }) }));
  const enabled = app.phase === "ready" && !!app.vehicle && app.profile?.masterRole !== "rider";
  return (
    <Context.Provider value={boxes}>
      {enabled && <Host box={boxes.rt} />}
      {children}
    </Context.Provider>
  );
}

const never = () => () => {};

/** The driver's runtime; null when this member does not drive (or for the frame before it starts). */
export function useDriverRt(): DriverRuntime | null {
  const box = useContext(Context)?.rt;
  return useSyncExternalStore(box?.subscribe ?? never, () => box?.get() ?? null);
}

/** Pending requests near the online driver (null = unknown) — re-renders only when the count does. */
export function useNearbyRequests(): number | null {
  const box = useContext(Context)?.rt;
  return useSyncExternalStore(box?.subscribe ?? never, () => box?.get()?.nearbyRequests ?? null);
}

/** The request card shown on this device; none without a driver runtime — re-renders only when that changes. */
export function useShownOffer(): OfferView | null {
  const app = useApp();
  const box = useContext(Context)?.rt;
  const online = useSyncExternalStore(box?.subscribe ?? never, () => box?.get()?.online ?? null);
  return online === null ? null : shownOffer(app.my, online);
}

const NOTHING: GoneRide = { ended: null, notice: null };

export function useGoneRide(): [GoneRide, (patch: Partial<GoneRide>) => void] {
  const box = useContext(Context)?.gone;
  const gone = useSyncExternalStore(box?.subscribe ?? never, () => box?.get() ?? NOTHING);
  const [set] = useState(() => (patch: Partial<GoneRide>) => box?.set({ ...box.get(), ...patch }));
  return [gone, set];
}
