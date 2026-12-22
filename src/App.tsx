import { useEffect, useState } from "react";
import type { MessageKey } from "./i18n/en";
import { Launch, launchWanted } from "./components/Launch";
import { OfflineBanner, SharingBanner } from "./components/SharingBanner";
import { applyTheme, watchSystemTheme } from "./services/theme";
import { I18nProvider, useI18n } from "./i18n";
import { InviteScreen, Loading, NicknameScreen, SignInScreen, Unavailable, Unsupported } from "./screens/Boot";
import { wordsOf } from "./components/SignIn";
import { DriverApp } from "./screens/driver/DriverApp";
import { DriverLayer } from "./components/DriverLayer";
import { RideTimeAskCard } from "./components/RideTime";
import { DriverRuntimeProvider } from "./state/driverRuntime";
import { VehiclePanel } from "./screens/driver/VehicleForm";
import { ChatPanel } from "./components/ChatSheet";
import { ConversationPanel } from "./screens/Conversation";
import { AppointmentPanel } from "./screens/Appointment";
import { DriverBookingsPanel } from "./screens/Bookings";
import { Home } from "./screens/Home";
import { Catalog, YoloPanel } from "./screens/Catalog";
import { HistoryPanel, HistoryScreen } from "./screens/HistoryScreen";
import { Planned } from "./screens/Planned";
import { RequestPanel } from "./screens/RequestForm";
import { ProfilePanel } from "./screens/Profile";
import { FamilyPanel } from "./screens/Family";
import { ReportPanel } from "./screens/Report";
import { MessagesPanel } from "./screens/Messages";
import { SettlePanel } from "./screens/SettleUp";
import { RidePanel } from "./screens/RidePanel";
import { RiderApp } from "./screens/rider/RiderApp";
import { Confirm } from "./components/ui";
import { useRobotSiosia } from "./state/demo";
import { AppStore, PanelSlotContext, StoreContext, useApp, useStore, type PanelSlot } from "./state/store";

/** A move code on an app that already has a profile: merge only after a clear yes. */
function MoveConfirm() {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  return (
    <Confirm
      open={!!app.moveConfirm && app.phase !== "loading"}
      message={app.profile?.nickname ? t("move.confirm", { name: app.profile.nickname }) : t("move.confirmAny")}
      confirmLabel={t("move.confirmYes")}
      onConfirm={() => void store.confirmMove()}
      onCancel={() => store.cancelMove()}
    />
  );
}

/** A master link on a phone that already has a profile: replace it only after a clear yes. */
function MasterConfirm() {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  const name = app.profile?.nickname;
  return (
    <Confirm
      open={!!app.masterConfirm && app.phase !== "loading"}
      message={name ? t("master.confirmBody", { name }) : t("master.confirmBodyAny")}
      confirmLabel={t("master.confirmYes")}
      onConfirm={() => void store.confirmMaster()}
      onCancel={() => store.cancelMaster()}
    />
  );
}

/** 2.25 (FR-419): an online driver asking for Ride goes offline first; the rest of the app is theirs. */
export function LeaveDriveConfirm() {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  return (
    <Confirm
      open={!!app.leaveDrive}
      message={t("drive.leaveConfirm")}
      confirmLabel={t("drive.leaveYes")}
      onConfirm={() => void store.leaveDriveConfirmed().catch(() => store.cancelLeaveDrive())}
      onCancel={() => store.cancelLeaveDrive()}
    />
  );
}

/** A notification while the app is in front (demo backend). Tap to close — a chat message: to open its thread. */
function PushToast() {
  const app = useApp();
  const store = useStore();
  const p = app.pushToast;
  useEffect(() => {
    if (!p) return;
    const id = setTimeout(() => store.clearPushToast(), 8000);
    return () => clearTimeout(id);
  }, [p, store]);
  if (!p) return null;
  const tap = () => {
    if (p.url) store.openFromUrl(p.url);
    store.clearPushToast();
  };
  return (
    <div className="toast toast-wide push-toast" role="status" data-testid="push-toast" onClick={tap}>
      <strong>{p.title}</strong>
      <span>{p.body}</span>
    </div>
  );
}

/** 2.15 (V100): a link a ride's screen holds back says when it opens ("Open Planned after your ride"). */
function HeldToast() {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  const target = app.phase === "ready" ? app.heldNotice : null;
  useEffect(() => {
    if (!target) return;
    const id = setTimeout(() => store.clearHeldNotice(), 6000);
    return () => clearTimeout(id);
  }, [target, store]);
  if (!target) return null;
  const name = t(target === "catalog" ? "start.siosia" : target === "history" ? "start.history" : "start.planned");
  const text = target === "ride" ? t("held.ride") : t("held.after", { screen: name });
  return (
    <div className="toast toast-wide" role="status" data-testid="held-toast" onClick={() => store.clearHeldNotice()}>
      {text}
    </div>
  );
}

/** Says once whether a master-profile link worked. */
function LinkToast() {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  const n = app.linkNotice;
  const visible = !!n && ((n !== "joined" && n !== "moved") || app.phase === "ready") && app.phase !== "loading";
  useEffect(() => {
    if (!visible) return;
    const id = setTimeout(() => store.clearLinkNotice(), 7000);
    return () => clearTimeout(id);
  }, [visible, store]);
  if (!visible || !n) return null;
  return (
    <div className="toast toast-wide" role="status" data-testid="link-toast" onClick={() => store.clearLinkNotice()}>
      {n === "joined"
        ? t("master.joined", { name: app.profile?.nickname ?? "" })
        : n === "moved"
          ? t("move.done", { name: app.profile?.nickname ?? "" })
          : n === "moved_away"
            ? t("move.away")
          : n === "merged"
            ? t("signin.merged")
          : n === "google_failed"
            ? wordsOf(t, app.signInDetail)
        : n === "link_failed"
          ? t("master.failed")
          : n === "invited"
            ? t("invite.welcome")
            : t(`err.${n}` as MessageKey)}
    </div>
  );
}

/** One panel of the stack (its argument comes from its slot: a lower one keeps its own). */
function PanelOf({ slot }: { slot: PanelSlot }) {
  const arg = slot.arg;
  switch (slot.panel) {
    case "profile":
      return <ProfilePanel />;
    case "history":
      return <HistoryPanel />;
    case "vehicle":
      return <VehiclePanel />;
    case "appointment":
      return <AppointmentPanel key={arg ?? ""} />;
    case "bookings":
      return <DriverBookingsPanel />;
    case "request":
      return <RequestPanel />;
    case "chat":
      return <ChatPanel />;
    case "family":
      return <FamilyPanel key={arg ?? ""} />;
    case "yolo":
      return <YoloPanel />;
    case "report":
      return <ReportPanel key={arg ?? "now"} />;
    case "messages":
      return <MessagesPanel />;
    case "ride":
      return <RidePanel key={arg ?? ""} />;
    case "settle":
      return <SettlePanel key={arg ?? "all"} />;
    case "conversation":
      return <ConversationPanel key={arg ?? ""} />;
  }
}

/**
 * 2.17 (FR-393, APT-14): the open panel over the ones it was opened from — those stay mounted but
 * hidden, so a draft in C3 survives its chat or a bell item opened over it, and ← shows it as it was.
 */
export function PanelStack() {
  const app = useApp();
  if (!app.panel) return null;
  const slots: PanelSlot[] = [...app.under, { panel: app.panel, arg: app.panelArg }];
  return (
    <>
      {slots.map((slot, i) => {
        const top = i === slots.length - 1;
        const view = (
          <PanelSlotContext.Provider value={{ ...slot, top }}>
            <PanelOf slot={slot} />
          </PanelSlotContext.Provider>
        );
        // the key stays the same when a panel goes under another or comes back on top
        return top ? (
          <div key={`${i}|${slot.panel}|${slot.arg ?? ""}`} className="panel-slot">
            {view}
          </div>
        ) : (
          <div key={`${i}|${slot.panel}|${slot.arg ?? ""}`} className="panel-slot" hidden data-testid="panel-under">
            {view}
          </div>
        );
      })}
    </>
  );
}

function Screens() {
  const app = useApp();
  useRobotSiosia();
  let main;
  switch (app.phase) {
    case "loading":
      main = <Loading />;
      break;
    case "unsupported":
      main = <Unsupported />;
      break;
    case "unavailable":
      main = <Unavailable />;
      break;
    case "signin":
      main = <SignInScreen />;
      break;
    case "invite":
      main = <InviteScreen />;
      break;
    case "nickname":
      main = <NicknameScreen />;
      break;
    default:
      main =
        app.screen === "ride" ? (
          <RiderApp />
        ) : app.screen === "drive" ? (
          <DriverApp />
        ) : app.screen === "catalog" ? (
          <Catalog />
        ) : app.screen === "planned" ? (
          <Planned />
        ) : app.screen === "history" ? (
          <HistoryScreen />
        ) : (
          <Home />
        );
  }
  return (
    <DriverRuntimeProvider>
      <SharingBanner />
      {!app.online && <OfflineBanner />}
      {main}
      {app.phase === "ready" && <DriverLayer />}
      {app.phase === "ready" && <RideTimeAskCard />}
      <LinkToast />
      <PushToast />
      <HeldToast />
      <MasterConfirm />
      <MoveConfirm />
      <LeaveDriveConfirm />
      {app.phase === "ready" && <PanelStack />}
    </DriverRuntimeProvider>
  );
}

function LangRoot() {
  const app = useApp();
  // The launch overlay (V52): once per page load, over the boot, gone for good when it ends.
  const [launch, setLaunch] = useState(launchWanted);
  useEffect(() => {
    document.documentElement.lang = app.lang;
  }, [app.lang]);
  // Appearance (V50): the choice on <html> and the meta colour; "system" follows the phone live.
  useEffect(() => {
    applyTheme(app.theme);
    return watchSystemTheme(() => app.theme);
  }, [app.theme]);
  return (
    <I18nProvider lang={app.lang}>
      <Screens />
      {launch && <Launch onDone={() => setLaunch(false)} />}
    </I18nProvider>
  );
}

export function App({ store }: { store: AppStore }) {
  useEffect(() => {
    void store.boot();
    return () => store.dispose();
  }, [store]);
  return (
    <StoreContext.Provider value={store}>
      <LangRoot />
    </StoreContext.Provider>
  );
}
