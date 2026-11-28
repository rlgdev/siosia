// 2.15 (FR-352): a past ride opened from History (panel "ride", panelArg = the ride id) — when, the
// status, the route, the other party, and for a completed ride its receipt: fare, rating given, tip,
// paid / collected, with Mark as paid / Collected, Rate and Tip while the server still takes them
// (24 h after the end), read-only after; and the chat with the driver / rider (room ride:<id>).

import { useCallback, useEffect, useState } from "react";
import { ChatButton } from "../components/ChatSheet";
import { PartyAvatar } from "../components/ProfileIcon";
import { Panel } from "../components/ui";
import type { RideView } from "../core/types";
import { ServerError } from "../core/types";
import { useI18n } from "../i18n";
import type { MessageKey } from "../i18n/en";
import { useListsKey, useStore, usePanelArg } from "../state/store";
import { afterRideOpen, RideReceipt } from "./AfterRide";
import { Route } from "./Bookings";

export function RidePanel() {
  const { t, locale } = useI18n();
  const panelArg = usePanelArg();
  const store = useStore();
  const id = panelArg ?? "";
  const [r, setR] = useState<RideView | null>(null);
  const [gone, setGone] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    () =>
      store.api.getRide(id).then(
        (v) => (setR(v), setGone(false), setFailed(false)),
        (e) => (setFailed(true), setGone(e instanceof ServerError && e.code === "not_found"))
      ),
    [store, id]
  );
  const listsKey = useListsKey();
  useEffect(() => {
    void load();
  }, [load, listsKey]);
  const other = r ? (r.role === "driver" ? r.rider : r.driver) : null;
  return (
    <Panel title={t("ride.title")} onClose={() => store.closePanel()}>
      {gone || (failed && !r) ? (
        <p className="form-error" data-testid="ride-gone">
          {t("err.not_found")}
        </p>
      ) : !r ? (
        <p className="muted">{t("common.loading")}</p>
      ) : (
        <div className="stack" data-testid="ride-panel">
          <section className="card stack">
            <div className="row spread">
              <small className="muted">{new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(r.scheduledFor ?? r.requestedAt)}</small>
              <span className={`status status-${r.status}`} data-testid="ride-status">
                {t(`status.${r.status}` as MessageKey)}
              </span>
            </div>
            <Route r={r} />
            {other && (
              <div className="row" data-testid="ride-other">
                <PartyAvatar p={other} />
                <span>{t("ride.with", { name: other.nickname })}</span>
                {r.driver && <ChatButton room={`ride:${r.id}`} unread={r.unread} small />}
              </div>
            )}
          </section>
          {r.status === "completed" && (
            <section className="card stack" data-testid="ride-receipt">
              <RideReceipt key={r.id} r={r} onChange={setR} live={afterRideOpen(r, store.serverNow())} />
            </section>
          )}
        </div>
      )}
    </Panel>
  );
}
