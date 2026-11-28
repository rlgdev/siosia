// 2.18 (RIDE-6, V138): a fix is dated when it reaches the app, on the device's own clock — never by
// the location provider's stamp (GNSS time, which a phone whose clock is set by hand disagrees with).
import { afterEach, describe, expect, it, vi } from "vitest";

describe("2.18 fix time on the device's own clock", () => {
  const nav = navigator as unknown as { geolocation?: unknown };
  const had = nav.geolocation;
  afterEach(() => {
    nav.geolocation = had;
    vi.useRealTimers();
    vi.resetModules();
  });

  it("a watch fix and a refreshed fix both carry the moment they arrived, whatever their timestamp", async () => {
    let watch: ((p: GeolocationPosition) => void) | null = null;
    let current: ((p: GeolocationPosition) => void) | null = null;
    nav.geolocation = {
      watchPosition: (ok: (p: GeolocationPosition) => void) => ((watch = ok), 7),
      getCurrentPosition: (ok: (p: GeolocationPosition) => void) => (current = ok),
      clearWatch: () => {}
    };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    const { geo } = await import("../../src/services/geolocation");
    const release = geo.acquire();
    const pos = (timestamp: number) =>
      ({ coords: { latitude: 52.2, longitude: 21, accuracy: 5, heading: null, speed: null }, timestamp }) as unknown as GeolocationPosition;
    const now = Date.now();
    watch!(pos(now - 3 * 60_000)); // the provider's clock 3 min behind this phone's
    expect(geo.getState().fix?.t).toBe(now);
    vi.setSystemTime(now + 60_000);
    geo.refresh();
    current!(pos(now + 10 * 60_000)); // … or ahead
    expect(geo.getState().fix?.t).toBe(now + 60_000);
    release();
  });
});
