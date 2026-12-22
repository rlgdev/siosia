// 2.25 (FR-419, V156): on every screen but Drive, an online or driving driver sees what is going on
// and gets back with one tap. It sits in the sharing banner's measured container, so it is also
// over every panel.

import { useI18n } from "../i18n";
import { useNearbyRequests } from "../state/driverRuntime";
import { useApp, useStore } from "../state/store";
import { Icon } from "./Icon";

/** The bar's words, or null when there is no bar. */
export function useDriveBar(): string | null {
  const { t, locale } = useI18n();
  const app = useApp();
  const nearby = useNearbyRequests();
  const my = app.my;
  // (none during my own ride as a rider: I am no driver meanwhile)
  if (app.phase !== "ready" || app.screen === "drive" || app.profile?.masterRole === "rider" || my?.ride?.role === "rider") return null;
  const ride = my?.ride && my.ride.role === "driver" ? my.ride : null;
  if (ride) {
    const name = ride.rider.nickname;
    if (ride.status === "arrived") return t("bar.waiting", { name });
    if (ride.status === "in_progress") return t("bar.onTrip", { name });
    const time = ride.scheduledFor !== null ? ` · ${new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(ride.scheduledFor)}` : "";
    return t("bar.toPickup", { name }) + time;
  }
  if (!my?.driverOnline) return null;
  const requests = nearby ? ` · ${nearby === 1 ? t("bar.nearbyOne") : t("bar.nearby", { n: nearby })}` : "";
  return t("driver.online") + requests;
}

export function DriveBar({ text }: { text: string }) {
  const store = useStore();
  return (
    <button type="button" className="drive-bar" onClick={() => store.go("drive")} data-testid="drive-bar">
      <span className="dot dot-on" aria-hidden="true" />
      <span className="drive-bar-text">{text}</span>
      <Icon name="chevron" />
    </button>
  );
}
