// AppStore: boot sequence (config → backend → reachability → deployment → session → sign-in (2.12)
// → invite → nickname), the
// user's live server state (MyState) kept fresh by realtime events plus a polling backstop, the
// server clock offset (countdowns use server time — §12 clock skew) and UI navigation state.
//
// Navigation (2.0, FR-080–084): a screen stack rooted at S1 Home. Siosia (catalog), Planned and
// History open from S1; Ride (R1…) and Drive (D1…) from the catalog. A rider's own active ride holds
// its screen (V1); 2.25 (FR-419, V156): a driver, online or with a ride, roams freely — the app only
// opens on Drive, and goes there once for a new ride. Nothing else is remembered between launches. The browser history
// mirrors it: [S1] or [S1, screen], plus one entry per open panel (a panel opened from inside
// another — the chat from C3 — is a second one, so ← returns to C3) — so ← (a step back) always
// lands on the app's own S1, never outside the app.

import { createContext, useContext, useSyncExternalStore } from "react";
import { createBackend } from "../backend";
import type { Backend, PushMessage } from "../backend/types";
import { pushText, pushUrl } from "../../supabase/functions/_shared/push-text";
import { dropPushSubscription, pushState, showLocal } from "../services/push";
import { clearGoogleStart, markGoogleStart, takeAuthReturn, type GoogleError } from "../services/authReturn";
import { loadConfig, type AppConfig } from "../config";
import { CADENCE } from "../core/defaults";
import type { ChatRoom, DeploymentConfig, Lang, Mode, MyState, NotificationItem, Profile, Vehicle, WhoAmI } from "../core/types";
import { hasFeature, ServerError } from "../core/types";
import { browserLang } from "../i18n";
import { setGeocodeUrl } from "../services/geocode";
import { setRoutingUrl } from "../services/routing";
import { deviceId, readPref, unsupportedFeatures, writePref } from "../services/device";
import { applyTheme, readThemePref, saveThemePref, type ThemePref } from "../services/theme";

export type Phase = "loading" | "unsupported" | "unavailable" | "signin" | "invite" | "nickname" | "ready";
/** 2.12: why the sign-in screen shows (said on it), null = a first sign-in. */
/** 2.16 (FR-380, FAM-3): "merged_sign_in" — a signed-in account (email or Google) merged into another: its own sign-in now leads there. */
export type SignInNotice = "sign_in_required" | "account_merged" | "merged_sign_in" | "session_lost" | "google_failed";
/** Outcome of opening a master-profile link, shown once. */
export type LinkNotice =
  | "joined"
  // 2.8: came in by someone's invite link
  | "invited"
  | "moved"
  | "moved_away"
  | "bad_link"
  | "bad_transfer"
  | "rate_limited"
  | "active_trip"
  | "active_ride"
  | "link_failed"
  // 2.12: this phone's old account joined the signed-in one; Google did not finish (signed in already)
  | "merged"
  | "google_failed";
/** 2.3: "chat" shows one room's thread (panelArg = the room). */
/** 2.6: "family" = Family & contracts; "report" = the weekly report (panelArg = its Monday, or null). */
/** 2.15: "messages" = the Messages list (panelArg = a person, or null); "ride" = a past ride (panelArg = its id). */
/** 2.16: "settle" = Settle up (panelArg = settleArg(party, week): a side and the week the user came from, or null). */
/** 2.17: "conversation" = one conversation with a person (panelArg = conversationArg(party, room)). */
export type Panel =
  | "profile"
  | "history"
  | "vehicle"
  | "bookings"
  | "request"
  | "appointment"
  | "chat"
  | "family"
  | "report"
  | "yolo"
  | "messages"
  | "ride"
  | "settle"
  | "conversation"
  | null;
const PANELS: readonly Exclude<Panel, null>[] = ["profile", "history", "vehicle", "bookings", "request", "appointment", "chat", "family", "report", "yolo", "messages", "ride", "settle", "conversation"];
/** 2.17 (FR-393, APT-14): an open panel and its argument — one of the stack (the lower ones stay mounted, hidden). */
export interface PanelSlot {
  panel: Exclude<Panel, null>;
  arg: string | null;
}
/** A chat room as a link or a notification names it: ride:<id> | appt:<id> (FR-220); 2.17: dm:<id> (FR-382), nothing else. */
export const chatRoomOf = (s: string | null | undefined): ChatRoom | null => (s && /^(ride|appt|dm):[\w-]+$/.test(s) ? (s as ChatRoom) : null);
/** 2.5: an appointment id as a link or a notification names it (./?appointment=<id>), nothing else. */
export const appointmentIdOf = (s: string | null | undefined): string | null => (s && /^[\w-]+$/.test(s) ? s : null);
/** 2.6: a report's week from a link ("YYYY-MM-DD"), else null (this week). */
export const reportWeekOf = (s: string | null | undefined): string | null => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
/**
 * 2.16 (FR-371): Settle up's argument — a side (a public id there) and the week the user came from
 * ("party" or "party@YYYY-MM-DD"); null = every side. Only a well-formed party and Monday pass.
 */
export const settleArg = (party: string | null | undefined, week?: string | null): string | null => {
  const p = party && /^[\w-]{1,64}$/.test(party) ? party : null;
  if (!p) return null;
  const w = reportWeekOf(week ?? null);
  return w ? `${p}@${w}` : p;
};
export const parseSettleArg = (arg: string | null | undefined): { party: string | null; week: string | null } => {
  const [p, w] = String(arg ?? "").split("@");
  const party = p && /^[\w-]{1,64}$/.test(p) ? p : null;
  return { party, week: party ? reportWeekOf(w ?? null) : null };
};
/**
 * 2.17 (FR-388, FR-391): the conversation panel's argument — "p:<party>" (a person, from Messages or
 * a person card), "r:<room>" (a chat button or link: the person is asked from the room), or
 * "p:<party>@<room>" / "p:<party>@general" (that person, at that topic). Only well-formed parts pass.
 */
export const conversationArg = (party: string | null | undefined, room?: string | null): string | null => {
  const p = party && /^[\w-]{1,64}$/.test(party) ? party : null;
  const r = room === "general" ? "general" : chatRoomOf(room);
  if (p) return r ? `p:${p}@${r}` : `p:${p}`;
  return r && r !== "general" ? `r:${r}` : null;
};
export const parseConversationArg = (arg: string | null | undefined): { party: string | null; room: ChatRoom | null; general: boolean } => {
  const s = String(arg ?? "");
  if (s.startsWith("r:")) return { party: null, room: chatRoomOf(s.slice(2)), general: false };
  if (!s.startsWith("p:")) return { party: null, room: null, general: false };
  const at = s.indexOf("@");
  const p = at < 0 ? s.slice(2) : s.slice(2, at);
  const rest = at < 0 ? "" : s.slice(at + 1);
  const party = /^[\w-]{1,64}$/.test(p) ? p : null;
  return { party, room: party ? chatRoomOf(rest) : null, general: !!party && rest === "general" };
};
/** S1 Home, C1 Catalog ("Siosia"), P1 Planned, H1 History, the v1 rider (R) and driver (D) screens. */
export type Screen = "home" | "catalog" | "planned" | "history" | "ride" | "drive";
const SCREENS: readonly Screen[] = ["home", "catalog", "planned", "history", "ride", "drive"];
const modeOf = (s: Screen): Mode | null => (s === "ride" ? "ride" : s === "drive" ? "drive" : null);
/**
 * What this app keeps in a history entry: the screen, and the panel open over it with its argument
 * and how many panel entries sit on the screen's (1 = the first panel, 2 = a panel over a panel).
 */
type NavState = { screen?: Screen; panel?: Panel; arg?: string | null; depth?: number; view?: Record<string, string> } | null;
/** A signed photo URL lives an hour (FR-212): a profile older than this is fetched again (C16). */
export const PROFILE_MAX_AGE_MS = 50 * 60_000;

export interface AppSnapshot {
  phase: Phase;
  cfg: AppConfig | null;
  deployment: DeploymentConfig | null;
  uid: string | null;
  profile: Profile | null;
  vehicle: Vehicle | null;
  lang: Lang;
  /** Appearance (2.4, V50): this phone's choice. */
  theme: ThemePref;
  screen: Screen;
  /** The v1 mode of the screen (ride / drive), null elsewhere. */
  mode: Mode | null;
  panel: Panel;
  /** What the panel shows: the catalog entry of C2, the appointment of C3. */
  panelArg: string | null;
  /**
   * 2.17 (FR-393, APT-14): the panels under the open one, lowest first (C3 under its chat) — they stay
   * mounted, hidden, so a draft survives; ← shows the one beneath again as it was.
   */
  under: PanelSlot[];
  /** A driver who is online tried to leave D1 for this screen: ask before going offline. */
  leaveDrive: Screen | null;
  my: MyState | null;
  /**
   * Counts refreshes of my state (a change event, the app back in front, after an action) — not an
   * online driver's heartbeat every 4 s. Lists fetched from the server reload on it (useListsKey).
   */
  changes: number;
  /** serverNow − Date.now(), ms. */
  clockOffset: number;
  online: boolean;
  missing: string[];
  bootError: string | null;
  linkNotice: LinkNotice | null;
  /** A master link waiting for the user to confirm replacing their profile on this phone. */
  masterConfirm: string | null;
  /** A move code waiting for the user to confirm merging it into the profile already here. */
  moveConfirm: string | null;
  /** A notification shown inside the app while it is in front (demo backend); a tap opens `url`. */
  pushToast: { title: string; body: string; url: string | null } | null;
  /** 2.12 (V81): who this session is (anonymous, member, merged away), from siosia_whoami at boot. */
  who: WhoAmI | null;
  signInNotice: SignInNotice | null;
  /** What the notice names: the account this phone was merged into, Google's reason. */
  signInDetail: string | null;
  /**
   * 2.12 (FR-327): this phone's old account was not joined to the signed-in one — reason = the
   * error (Try again while the code lives), null = it was parked for another sign-in (skipped).
   */
  absorbIssue: { publicId: string | null; reason: string | null; retry: boolean } | null;
  /**
   * 2.15 (V100): a link to a screen that a ride holds (V1) — Planned, the catalog: said in a short
   * toast ("Open Planned after your ride") instead of nothing happening.
   */
  heldNotice: Screen | null;
}

const INITIAL: AppSnapshot = {
  phase: "loading",
  cfg: null,
  deployment: null,
  uid: null,
  profile: null,
  vehicle: null,
  lang: readPref<Lang | null>("lang", null) ?? browserLang(),
  theme: readThemePref(),
  screen: "home",
  mode: null,
  panel: null,
  panelArg: null,
  under: [],
  leaveDrive: null,
  my: null,
  changes: 0,
  clockOffset: 0,
  online: typeof navigator === "undefined" ? true : navigator.onLine,
  missing: [],
  bootError: null,
  linkNotice: null,
  masterConfirm: null,
  moveConfirm: null,
  pushToast: null,
  who: null,
  signInNotice: null,
  signInDetail: null,
  absorbIssue: null,
  heldNotice: null
};

const MASTER_KEY = "siosia.masterToken";

/**
 * A master-profile link (…/#master=<token>) is read once and removed from the address bar (so it
 * is not bookmarked or shared by accident); the token waits in this tab until it has been used.
 */
function takeMasterToken(): string | null {
  if (typeof location === "undefined") return null;
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  const fromUrl = params.get("master")?.trim() ?? null;
  if (params.has("master")) {
    params.delete("master");
    const rest = params.toString();
    history.replaceState(history.state, "", location.pathname + location.search + (rest ? `#${rest}` : ""));
  }
  try {
    if (fromUrl) sessionStorage.setItem(MASTER_KEY, fromUrl);
    return sessionStorage.getItem(MASTER_KEY) || null;
  } catch {
    return fromUrl || null;
  }
}

const JOIN_KEY = "siosia.joinToken";

/** 2.8 (FR-302): an invite link (…/#join=<token>), read once and kept in this tab until used, like a master link. */
function takeJoinToken(): string | null {
  if (typeof location === "undefined") return null;
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  const fromUrl = params.get("join")?.trim() ?? null;
  if (params.has("join")) {
    params.delete("join");
    const rest = params.toString();
    history.replaceState(history.state, "", location.pathname + location.search + (rest ? `#${rest}` : ""));
  }
  try {
    if (fromUrl) sessionStorage.setItem(JOIN_KEY, fromUrl);
    return sessionStorage.getItem(JOIN_KEY) || null;
  } catch {
    return fromUrl || null;
  }
}

function clearJoinToken(): void {
  try {
    sessionStorage.removeItem(JOIN_KEY);
  } catch {
    /* storage unavailable */
  }
}

/** 2.8: the token of an invite link pasted on the invite screen. */
export const joinTokenOf = (input: string): string | null => /(?:^|[#&?])join=([A-Za-z0-9_-]{16,64})/.exec(input.trim())?.[1] ?? null;

// ---------- 2.15: a new version reloads only when nobody is in the middle of something ----------

const RESUME_KEY = "siosia.resume";
/** What was on screen survives the update's reload this long (a reload is immediate; a slow boot is not). */
const RESUME_MS = 10 * 60_000;
type Resume = { screen: Screen; panel: Panel; arg: string | null; at: number };

/** Read once after the reload (and gone): the screen and the panel the app showed before it. */
export function takeResume(): Resume | null {
  try {
    const raw = sessionStorage.getItem(RESUME_KEY);
    sessionStorage.removeItem(RESUME_KEY);
    const r = raw ? (JSON.parse(raw) as Partial<Resume>) : null;
    if (!r || typeof r.at !== "number" || Date.now() - r.at > RESUME_MS || Date.now() < r.at - 60_000) return null;
    const screen = SCREENS.includes(r.screen as Screen) ? (r.screen as Screen) : "home";
    const panel = PANELS.includes(r.panel as Exclude<Panel, null>) ? (r.panel as Panel) : null;
    const arg = typeof r.arg === "string" && r.arg.length <= 200 ? r.arg : null;
    return { screen, panel, arg, at: r.at };
  } catch {
    return null;
  }
}

/** 2.15 (FR-358): the push subscription check runs at most this often (boot, return to the front). */
export const PUSH_CHECK_MS = 10 * 60_000;
/** 2.15 (FR-362, APP-1): the deployment config (features) is fetched again on return to the front at most this often. */
export const CONFIG_REFRESH_MS = 10 * 60_000;

function clearMasterToken(): void {
  try {
    sessionStorage.removeItem(MASTER_KEY);
  } catch {
    /* storage unavailable */
  }
}

// ---------- 2.12: signing in and taking this phone's old account along ----------

export { captureAuthReturn } from "../services/authReturn";

/**
 * This phone's anonymous account, parked before signing in (a transfer code, its 30 minutes): the
 * signed-in account takes it in after the reload — only when the sign-in is the one it was parked
 * for (the email typed, or Google in the same page load), so a shared phone never hands one
 * person's account to another (FR-327).
 */
interface ParkedAbsorb {
  code: string;
  exp: number;
  oldPublicId: string | null;
  /** The email typed (lower case); null = Google. */
  forEmail: string | null;
  /** The sign-in was checked to be the one it was parked for (a retry needs no new check). */
  bound: boolean;
}
const ABSORB_KEY = "siosia.absorb";

export function readAbsorb(): ParkedAbsorb | null {
  try {
    const raw = localStorage.getItem(ABSORB_KEY);
    return raw ? (JSON.parse(raw) as ParkedAbsorb) : null;
  } catch {
    return null;
  }
}

function writeAbsorb(p: ParkedAbsorb): void {
  try {
    localStorage.setItem(ABSORB_KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable: the operator merges the old account by its public id */
  }
}

function clearAbsorb(): void {
  try {
    localStorage.removeItem(ABSORB_KEY);
  } catch {
    /* storage unavailable */
  }
}

const SENT_KEY = "siosia.signinEmail";
const SENT_MS = 30 * 60_000;

/** The address a sign-in code went to from this phone in the last 30 minutes (the code step survives a relaunch). */
export function readSentEmail(): string | null {
  return readSent()?.email ?? null;
}

/** …and when (Resend waits a minute from then, across a relaunch too). */
export function readSent(): { email: string; at: number } | null {
  try {
    const raw = localStorage.getItem(SENT_KEY);
    const s = raw ? (JSON.parse(raw) as { email?: string; at?: number }) : null;
    return s?.email && s.at && Date.now() - s.at < SENT_MS ? { email: s.email, at: s.at } : null;
  } catch {
    return null;
  }
}

export function keepSentEmail(email: string | null): void {
  try {
    if (email) localStorage.setItem(SENT_KEY, JSON.stringify({ email, at: Date.now() }));
    else localStorage.removeItem(SENT_KEY);
  } catch {
    /* storage unavailable: the code step lasts until a reload */
  }
}

/** The words for a Google round trip that did not finish (a fixed reason, never Google's text). */
function googleErrorKey(error: GoogleError, intent: "signin" | "link" | null, d: DeploymentConfig): string {
  const base = error === "cancelled" ? "signin.googleCancelled" : error === "in_use" ? "signin.googleInUse" : "signin.googleFailed";
  return intent !== "link" && d.emailSignIn ? `${base}|signin.useEmail` : base;
}

/**
 * One take-over at a time per phone (two tabs of the app share the parked code). A tab that waits
 * more than 15 s gives up (null): the next boot tries again.
 */
async function exclusive<T>(fn: () => Promise<T>): Promise<T | null> {
  const locks = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  if (!locks) return fn();
  const signal = typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(15_000) : undefined;
  try {
    return (await locks.request("siosia.absorb", signal ? { signal } : {}, fn)) as T;
  } catch (e) {
    if (e instanceof DOMException && (e.name === "AbortError" || e.name === "TimeoutError")) return null;
    throw e;
  }
}

/** Errors that a later try cannot fix: the parked code is dropped. */
const ABSORB_FINAL = new Set([
  "bad_transfer", "already_merged", "account_merged", "other_realm", "two_masters", "two_families",
  "merge_conflict", "sign_in_required", "bad_input", "not_found"
]);

export class AppStore {
  // This phone's appearance choice is read per store (V50): a store made after a change sees it.
  private snap: AppSnapshot = { ...INITIAL, theme: readThemePref() };
  private readonly listeners = new Set<() => void>();
  backend: Backend | null = null;
  private unsubs: (() => void)[] = [];
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  /** navigate() stepped back over a panel's entry: the entry it lands on becomes this screen. */
  private afterPop: Screen | null = null;
  /** A chat notification opened the app (./?chat=<room>): that room opens once the screen is up. */
  private launchChat: ChatRoom | null = null;
  /** 2.5: ./?appointment=<id> at launch (a session update or heading-home notice tapped while the app was closed). */
  private launchAppointment: string | null = null;
  /** 2.6: ./?open=family or ./?open=report[&week=] opened the app: that panel, once the screen is up. */
  private launchPanel: { panel: Exclude<Panel, null>; arg: string | null } | null = null;
  /** 2.15 (V101): the page reloaded on the resumed panel's own entry — the panel is shown on it. */
  private resumeOnEntry = false;
  /** When the profile in the snapshot was fetched: its photo URL expires (C16). */
  private profileAt = Date.now();
  /** 2.15 (FR-358): when this phone's push subscription was last checked (and re-saved). */
  private pushCheckedAt = 0;
  private configAt = 0;
  /** 2.25: the driver chose to go offline from outside the runtime (no "you were set offline" note). */
  offlineAsked = false;
  /** 2.25 (V156): the ride I drive that Drive was opened for — an answer older than it never pulls twice. */
  private drivenRide: string | null = null;

  constructor(private readonly factory: (cfg: AppConfig) => Promise<Backend> = createBackend) {
    if (typeof window !== "undefined") {
      window.addEventListener("online", () => {
        this.patch({ online: true });
        this.requestRefresh();
      });
      window.addEventListener("offline", () => this.patch({ online: false }));
      window.addEventListener("popstate", (ev: PopStateEvent) => {
        if (this.afterPop) {
          // The screen is already shown (navigate); only the history entry is left to update.
          history.replaceState({ screen: this.afterPop }, "");
          this.afterPop = null;
          return;
        }
        const st = ev.state as NavState;
        if (this.snap.panel) {
          // ← from a panel: back to the panel under it (C3 from its chat), else to the screen.
          // 2.17 (APT-14): the one under it is still mounted — it comes back as it was.
          if (st?.panel) {
            const arg = st.arg ?? null;
            const i = this.snap.under.map((u) => u.panel === st.panel && u.arg === arg).lastIndexOf(true);
            this.patch({ panel: st.panel, panelArg: arg, under: i < 0 ? [] : this.snap.under.slice(0, i) });
          } else this.patch({ panel: null, panelArg: null });
          return;
        }
        const target = (st?.screen ?? "home") as Screen;
        const held = this.held();
        if (held && target !== held) {
          // A rider's active ride keeps its screen (V1).
          history.pushState({ screen: held }, "");
          return;
        }
        this.patch({ screen: target, mode: modeOf(target) });
      });
      // The service worker's messages: a notification tapped while the app is open (its link); its
      // question whether this window shows a chat room, answered on the port it sent (FR-222, V48: a
      // thread in front gets no notification); a message handed over instead of one (refresh).
      navigator.serviceWorker?.addEventListener?.("message", (ev: MessageEvent) => {
        const d = ev.data as { type?: string; url?: string; room?: string } | null;
        if (d?.type === "siosia-open" && d.url) this.openFromUrl(d.url);
        else if (d?.type === "siosia-chat-open?") {
          // 2.17 (FR-388, V130): any room of the conversation on screen counts as open
          const open = document.visibilityState === "visible" && this.snap.phase === "ready" && !!d.room && this.roomOnScreen(d.room);
          ev.ports?.[0]?.postMessage({ open });
        } else if (d?.type === "siosia-chat-message") this.requestRefresh();
      });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && this.snap.phase === "ready") {
          this.requestRefresh();
          this.checkPush();
          this.refreshConfig();
        }
      });
      // A master link opened in a tab that already runs the app (only the #hash changed).
      window.addEventListener("hashchange", () => {
        if (/(^#|&)(master|join)=/.test(location.hash)) location.reload();
      });
    }
  }

  get = (): AppSnapshot => this.snap;

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private patch(p: Partial<AppSnapshot>): void {
    if (p.profile && p.profile !== this.snap.profile) this.profileAt = Date.now();
    // 2.17 (APT-14): no panel open — none under it either
    if ("panel" in p && p.panel === null && !("under" in p) && this.snap.under.length) p = { ...p, under: [] };
    this.snap = { ...this.snap, ...p };
    this.listeners.forEach((l) => l());
  }

  get api(): Backend {
    if (!this.backend) throw new ServerError("unavailable");
    return this.backend;
  }

  serverNow = (): number => Date.now() + this.snap.clockOffset;

  // ---------- boot ----------

  async boot(cfgOverride?: AppConfig): Promise<void> {
    this.patch({ phase: "loading", bootError: null });
    const missing = unsupportedFeatures();
    if (missing.length) {
      this.patch({ phase: "unsupported", missing });
      return;
    }
    // Take a master link out of the address bar at once (it waits in this tab until it is used).
    const token = takeMasterToken();
    const joinToken = takeJoinToken();
    const cfg = cfgOverride ?? this.snap.cfg ?? (await loadConfig());
    setRoutingUrl(cfg.map.routingUrl);
    setGeocodeUrl(cfg.map.geocodeUrl);
    this.patch({ cfg });
    try {
      if (!this.backend) this.backend = await this.factory(cfg);
      const api = this.backend;
      await api.ping();
      // 2.12: how this deployment signs people in comes first (siosia_config needs no session).
      const deployment = await api.getConfig();
      this.configAt = Date.now();
      this.patch({ deployment });
      const { uid, sessionLost } = await api.start({ anonymousOk: deployment.authMode !== "accounts" });
      this.patch({ uid });
      // After start(): supabase-js has taken the session from a Google return this tab started.
      const authReturn = takeAuthReturn();
      const googleError = authReturn.error ? googleErrorKey(authReturn.error, authReturn.intent, deployment) : null;
      // Google came back: the parked old account is bound to this sign-in now, before anything can fail.
      const parked = readAbsorb();
      if (authReturn.google && parked && parked.forEmail === null && !parked.bound) writeAbsorb({ ...parked, bound: true });
      // Google did not sign this phone in: nothing to take along for that attempt.
      if (authReturn.error && authReturn.intent === "signin") clearAbsorb();
      if (!uid) {
        this.toSignIn(googleError ? "google_failed" : sessionLost ? "session_lost" : null, googleError);
        return;
      }
      let who = await api.whoami(deviceId());
      this.patch({ who });
      // A merged-away account, or an anonymous one once accounts are required: sign in (V85, V86).
      if (who.mergedInto) {
        // 2.16 (FR-380, FAM-3): an anonymous old account signs in as before; a signed-in one ("Merge
        // another account here") would loop on "sign in the same way": say whose account this
        // sign-in now leads to, and offer to sign out.
        if (who.anonymous) this.toSignIn("account_merged", who.mergedInto);
        else this.toSignIn("merged_sign_in", who.mergedName || who.mergedInto);
        return;
      }
      if (who.signInRequired) {
        this.toSignIn("sign_in_required", null);
        return;
      }
      if (googleError) this.patch({ linkNotice: "google_failed", signInDetail: googleError });
      if (token) await this.openMaster(token, false);
      if (joinToken) await this.openJoinLink(joinToken);
      const absorbed = await this.absorbParked();
      if (token || joinToken || absorbed) {
        who = await api.whoami(deviceId());
        this.patch({ who });
      }
      if (!who.member) {
        this.patch({ phase: "invite" });
        return;
      }
      await this.afterMember();
    } catch (e) {
      this.patch({ phase: "unavailable", bootError: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Joins the master profile behind a link — once: on a failure the user simply opens the link
   * again. Another profile on this account is only replaced after the user confirms; until they
   * answer, the token stays in this tab, so a reload (or an app update) asks again.
   */
  private async openMaster(token: string, replace: boolean): Promise<void> {
    try {
      const p = await this.api.joinMaster(token, deviceId(), this.snap.lang, replace);
      clearMasterToken();
      // 2.12 (FR-328): a closed link opened by a phone already on it (an old bookmark): nothing to say.
      this.patch({ linkNotice: p.noop ? this.snap.linkNotice : "joined", masterConfirm: null });
    } catch (e) {
      const code = e instanceof ServerError ? e.code : null;
      if (code === "has_profile") {
        this.patch({ masterConfirm: token });
        return;
      }
      clearMasterToken();
      if (code === "bad_link" || code === "rate_limited" || code === "active_trip" || code === "active_ride") this.patch({ linkNotice: code });
      else this.patch({ linkNotice: "link_failed" });
    }
  }

  // ---------- 2.12 accounts (FR-326, FR-327) ----------

  private toSignIn(notice: SignInNotice | null, detail: string | null): void {
    this.patch({ phase: "signin", signInNotice: notice, signInDetail: detail });
  }

  /** The invite screen's "I have an account": the sign-in screen (the anonymous session stays until then). */
  showSignIn(): void {
    this.toSignIn(null, null);
  }

  /** Whether the sign-in screen may step back to the invite code (a session that is not frozen). */
  canSkipSignIn(): boolean {
    const s = this.snap;
    if (!s.uid || s.who?.mergedInto || s.signInNotice === "account_merged" || s.signInNotice === "merged_sign_in" || s.signInNotice === "sign_in_required") return false;
    return s.who?.anonymous === false || s.deployment?.authMode !== "accounts";
  }

  /** Back from the sign-in screen to the invite code. */
  skipSignIn(): void {
    if (this.canSkipSignIn()) this.patch({ phase: "invite", signInNotice: null });
  }

  /**
   * Before signing in: this phone's anonymous account (with a profile) hands itself over with a
   * transfer code, parked here for the signed-in account to take in after the reload.
   */
  private async prepareAbsorb(forEmail: string | null): Promise<void> {
    const who = this.snap.who;
    clearAbsorb(); // a sign-in never inherits what an earlier attempt parked
    if (!who?.anonymous || !(who.hasProfile || this.snap.profile)) return;
    try {
      const t = await this.api.createTransfer();
      writeAbsorb({ code: t.code, exp: t.expiresAt, oldPublicId: this.snap.profile?.publicId ?? who.publicId ?? null, forEmail, bound: false });
    } catch {
      // not a member any more: nothing to take along
    }
  }

  /** Emails a 6-digit code (FR-326). */
  async sendCode(email: string): Promise<void> {
    const e = email.trim().toLowerCase();
    await this.prepareAbsorb(e);
    await this.api.sendCode!(e);
  }

  /** Signs in with the code; the page reloads as the signed-in account (and takes the old one in). */
  async verifyCode(email: string, code: string): Promise<void> {
    await this.api.verifyCode!(email.trim().toLowerCase(), code);
    keepSentEmail(null);
  }

  async signInWithGoogle(): Promise<void> {
    await this.prepareAbsorb(null);
    markGoogleStart("signin");
    try {
      await this.api.signInWithGoogle!();
    } catch (e) {
      clearGoogleStart();
      throw e;
    }
  }

  async linkGoogle(): Promise<void> {
    markGoogleStart("link");
    try {
      await this.api.linkGoogle!();
    } catch (e) {
      clearGoogleStart();
      throw e;
    }
  }

  /** This phone only: its notifications for the account stop, the other phones stay signed in. */
  async signOut(): Promise<void> {
    clearAbsorb();
    keepSentEmail(null);
    await dropPushSubscription(this.api).catch(() => {});
    await this.api.signOut!();
    // The session change reloads the page; this is the backstop.
    setTimeout(() => {
      if (typeof location !== "undefined") location.reload();
    }, 1500);
  }

  /**
   * Takes in the parked old account once this phone is signed in to the account it was parked for.
   * True when it was joined. A sign-in it was not parked for drops it (and says so).
   */
  private async absorbParked(): Promise<boolean> {
    const who = this.snap.who;
    if (!who || who.anonymous) return false; // still the old session: the sign-in is not done yet
    const before = readAbsorb();
    if (!before) return false;
    const done = await exclusive(async () => {
      const p = readAbsorb(); // read under the lock: another tab may have used it
      if (!p) return true; // it did: membership may have changed, the boot asks again
      if (p.exp <= Date.now()) {
        clearAbsorb();
        return false;
      }
      if (!p.bound) {
        // Google is bound at its return (boot); an email code by the session's own address, read locally.
        const email = p.forEmail ? await (this.api.sessionEmail?.() ?? Promise.resolve(null)).catch(() => undefined) : null;
        if (email === undefined) {
          this.patch({ absorbIssue: { publicId: p.oldPublicId, reason: "unavailable", retry: true } });
          return false;
        }
        if (!p.forEmail || email !== p.forEmail) {
          clearAbsorb();
          this.patch({ absorbIssue: { publicId: p.oldPublicId, reason: null, retry: false } });
          return false;
        }
        writeAbsorb({ ...p, bound: true });
      }
      try {
        await this.api.absorb(p.code, deviceId(), true);
        clearAbsorb();
        this.patch({ linkNotice: "merged", absorbIssue: null });
        return true;
      } catch (e) {
        const reason = e instanceof ServerError ? e.code : "unavailable";
        const final = ABSORB_FINAL.has(reason);
        if (final) clearAbsorb();
        this.patch({ absorbIssue: { publicId: p.oldPublicId, reason, retry: !final } });
        return false;
      }
    });
    return done ?? false;
  }

  /** "Try again" on a failed take-over (the code lives 30 minutes): boots again, which retries it. */
  async retryAbsorb(): Promise<void> {
    const p = readAbsorb();
    if (!p || p.exp <= Date.now()) {
      clearAbsorb();
      this.patch({ absorbIssue: { publicId: this.snap.absorbIssue?.publicId ?? p?.oldPublicId ?? null, reason: "bad_transfer", retry: false } });
      return;
    }
    this.patch({ absorbIssue: null });
    this.dispose();
    await this.boot();
  }

  dismissAbsorbIssue(): void {
    if (this.snap.absorbIssue) this.patch({ absorbIssue: null });
  }

  /** Account → "Merge another account here": whose account the code is, for the person to confirm. */
  previewMerge(code: string) {
    return this.api.absorbPreview(code.trim());
  }

  /** …then the merge (FR-327): its push does not follow (that account's phones sign in again). */
  async mergeAccount(code: string): Promise<void> {
    await this.api.absorb(code.trim(), deviceId(), false);
    await this.reloadProfile();
    await this.refresh();
  }

  /** 2.8 (FR-302): joins with someone's invite link — once: on a failure the user asks for a new one. */
  private async openJoinLink(token: string): Promise<void> {
    try {
      await this.api.joinWithLink(token, deviceId());
      this.patch({ linkNotice: "invited" });
    } catch (e) {
      const code = e instanceof ServerError ? e.code : null;
      this.patch({ linkNotice: code === "bad_link" || code === "rate_limited" ? code : "link_failed" });
    } finally {
      clearJoinToken();
    }
  }

  /** The user agreed to use the master profile from the link instead of their profile here. */
  async confirmMaster(): Promise<void> {
    const token = this.snap.masterConfirm;
    if (!token || !this.snap.uid) return;
    this.patch({ masterConfirm: null });
    await this.openMaster(token, true);
    if (this.snap.linkNotice === "joined") await this.afterMember();
  }

  /**
   * Takes over a profile on this app/phone: a move code from another app (the iOS Home Screen app
   * has its own storage), or a pasted profile link (…#master=…).
   */
  async redeemCode(input: string): Promise<void> {
    const link = /(?:^|[#&?])master=([A-Za-z0-9_-]{16,128})/.exec(input.trim());
    if (link && this.snap.uid) {
      await this.openMaster(link[1], false);
      if (this.snap.linkNotice === "joined") await this.afterMember();
      return;
    }
    try {
      await this.api.redeemTransfer(input, deviceId(), false);
    } catch (e) {
      if (e instanceof ServerError && e.code === "has_profile") {
        this.patch({ moveConfirm: input });
        return;
      }
      throw e;
    }
    await this.afterMoved();
  }

  async confirmMove(): Promise<void> {
    const code = this.snap.moveConfirm;
    if (!code) return;
    this.patch({ moveConfirm: null });
    try {
      await this.api.redeemTransfer(code, deviceId(), true);
    } catch (e) {
      const c = e instanceof ServerError ? e.code : null;
      this.patch({ linkNotice: c === "active_ride" || c === "bad_transfer" || c === "rate_limited" ? c : "link_failed" });
      return;
    }
    await this.afterMoved();
  }

  cancelMove(): void {
    this.patch({ moveConfirm: null });
  }

  private async afterMoved(): Promise<void> {
    this.patch({ linkNotice: "moved" });
    await this.afterMember();
  }

  cancelMaster(): void {
    clearMasterToken();
    this.patch({ masterConfirm: null });
  }

  clearLinkNotice(): void {
    if (this.snap.linkNotice) this.patch({ linkNotice: null });
  }

  private async afterMember(): Promise<void> {
    const api = this.api;
    const profile = await api.getProfile();
    if (!profile) {
      this.patch({ phase: "nickname" });
      return;
    }
    const vehicle = await api.getVehicle();
    this.patch({ profile, vehicle, lang: profile.language });
    this.listen();
    await this.refresh();
    this.land(this.initialScreen());
    // A chat notification tapped while the app was closed: the thread over the screen it opened.
    const room = this.launchChat;
    this.launchChat = null;
    if (room) this.openChat(room);
    // 2.5: a session update or a heading-home notice tapped while the app was closed (V55).
    const appointment = this.launchAppointment;
    this.launchAppointment = null;
    if (appointment && !room) this.openPanel("appointment", appointment);
    const panel = this.launchPanel;
    this.launchPanel = null;
    const onEntry = this.resumeOnEntry;
    this.resumeOnEntry = false;
    if (panel && !room && !appointment) {
      if (onEntry) this.patch({ panel: panel.panel, panelArg: panel.arg });
      else this.openPanel(panel.panel, panel.arg);
    }
    // 2.15 (FR-358): a subscription the server dropped is saved again
    this.checkPush();
  }

  /**
   * 2.15 (FR-358): the push subscription check (pushState re-saves a live subscription the server
   * may have dropped) — after boot and on return to the front, at most every PUSH_CHECK_MS.
   */
  checkPush(force = false): void {
    if (this.snap.phase !== "ready" || !this.backend) return;
    if (!force && Date.now() - this.pushCheckedAt < PUSH_CHECK_MS) return;
    this.pushCheckedAt = Date.now();
    const key = this.snap.cfg?.vapidPublicKey || this.snap.deployment?.vapidPublicKey || "";
    void pushState(this.backend, key).catch(() => {});
  }

  /**
   * 2.15 (FR-362, V106, APP-1): siosia_config again on return to the front (at most every
   * CONFIG_REFRESH_MS), so a database upgraded under a running app shows its new features without a
   * relaunch. A failure keeps what we had; an unchanged answer changes nothing.
   */
  refreshConfig(force = false): void {
    if (this.snap.phase !== "ready" || !this.backend) return;
    if (!force && Date.now() - this.configAt < CONFIG_REFRESH_MS) return;
    this.configAt = Date.now();
    const api = this.backend;
    // (a backend that throws at once is a failure too, never an uncaught error)
    void Promise.resolve()
      .then(() => api.getConfig())
      .then(
        (deployment) => {
          if (!deployment || api !== this.backend) return;
          if (JSON.stringify(deployment) !== JSON.stringify(this.snap.deployment)) this.patch({ deployment });
        },
        () => {}
      );
  }

  /**
   * 2.15 (FR-357, V101): may a new version reload the page now without taking anything from the
   * user — S1 with nothing open and no ride (or a boot screen nobody types into).
   */
  quietForReload(): boolean {
    const s = this.snap;
    if (s.phase === "loading" || s.phase === "unavailable" || s.phase === "unsupported") return true;
    if (s.phase !== "ready") return false;
    return s.screen === "home" && !s.panel && !s.my?.ride && !s.my?.offer && !s.my?.driverOnline && !s.leaveDrive && !s.masterConfirm && !s.moveConfirm;
  }

  /** Before that reload: what is on screen, for the next boot to show again once (takeResume). */
  saveForReload(): void {
    if (this.snap.phase !== "ready") return;
    try {
      const r: Resume = { screen: this.snap.screen, panel: this.snap.panel, arg: this.snap.panelArg, at: Date.now() };
      sessionStorage.setItem(RESUME_KEY, JSON.stringify(r));
    } catch {
      /* storage unavailable: the reload lands on S1 */
    }
  }

  clearHeldNotice(): void {
    if (this.snap.heldNotice) this.patch({ heldNotice: null });
  }

  /**
   * Shows the first screen. Launched on an entry that is not the app's (a new window, a
   * notification's ./?open=planned, the first launch, a 1.x entry), that entry becomes S1 and the
   * screen goes on top, so ← finds S1 (otherwise a step back would leave the app, or do nothing in
   * an installed app). A reload of the app's own entry steps from it as a navigation does: it is S1
   * or sits right on S1 already, and making it S1 again left one more S1 under D1 on every reload.
   * Already running (a profile link or move code accepted): a normal navigation.
   */
  private land(screen: Screen): void {
    if (this.snap.phase === "ready") {
      this.navigate(screen);
      return;
    }
    if (typeof history !== "undefined") {
      // (the reload's own panel entry stays as it is: afterMember shows the panel on it)
      if (!this.resumeOnEntry) {
        if ((history.state as NavState)?.screen) this.step(screen);
        else {
          history.replaceState({ screen: "home" }, "");
          if (screen !== "home") history.pushState({ screen }, "");
        }
      }
    }
    this.patch({ screen, mode: modeOf(screen), panel: null, panelArg: null, phase: "ready" });
  }

  /** May this profile use the ride (R) or drive (D) screens? A master profile has one role (FR-085). */
  private allowed(screen: Screen): boolean {
    const role = this.snap.profile?.masterRole ?? null;
    if (screen === "ride") return role !== "driver";
    if (screen === "drive") return role !== "rider";
    return true;
  }

  /** 2.25 (FR-419, V156): the screen nobody can leave — only a rider's own active ride. */
  private held(): Screen | null {
    return this.snap.my?.ride?.role === "rider" ? "ride" : null;
  }

  /** The screen the app opens on: an active ride, an offer card or an online driver (V1), or null. */
  private launchPin(): Screen | null {
    const my = this.snap.my;
    if (!my) return null;
    if (my.ride) return my.ride.role === "driver" ? "drive" : "ride";
    if (my.offer || my.driverOnline) return "drive";
    return null;
  }

  /**
   * 2.25 (FR-419): Ride (R1) is the one screen a driver does not just open — during a ride they drive
   * it says when; merely online they are asked to go offline first. True = not now.
   */
  private rideRefused(screen: Screen): boolean {
    const my = this.snap.my;
    if (screen !== "ride" || !my) return false;
    if (my.ride?.role === "driver") this.patch({ heldNotice: "ride" });
    else if (!my.ride && my.driverOnline) this.patch({ leaveDrive: screen });
    else return false;
    return true;
  }

  /**
   * Launch (FR-082, FR-084): S1, unless a ride or an online driver opens a screen; a ?mode= or
   * ?open= link opens that screen once and is removed from the address bar. No mode is remembered.
   */
  private initialScreen(): Screen {
    // The 1.x "last mode" preference is gone for good.
    if (this.snap.uid) writePref(`mode.${this.snap.uid}`, null);
    const holding = this.held();
    // 2.25: a driver online or with a ride opens on D1 — a link may say otherwise.
    const driving = !holding && this.launchPin() === "drive";
    // 2.15 (V101): what was on screen before a new version reloaded the page (read once).
    const resume = takeResume();
    let screen: Screen = holding ?? "home";
    let held: { panel: Exclude<Panel, null>; arg: string | null } | null = null;
    if (typeof location !== "undefined") {
      const url = new URL(location.href);
      const mode = url.searchParams.get("mode");
      const open = url.searchParams.get("open");
      const link = ["mode", "open", "chat", "appointment"].some((k) => url.searchParams.has(k));
      // 2.16 (FR-377, CH-15): ./?open=history&ride=<id> — that ride over History (its receipt, the tip)
      const rideTo = open === "history" ? appointmentIdOf(url.searchParams.get("ride")) : null;
      // A driver on standby (app went quiet while online) reopens on D1, which brings them back
      // online — 2.15 (V100): unless a notification's link (or the reload's resume) says where to go.
      if (!holding && !driving && !link && !resume && this.snap.my?.standby && this.allowed("drive")) screen = "drive";
      if (screen === "home") {
        if ((mode === "ride" || mode === "drive") && this.allowed(mode) && !(driving && mode === "ride")) screen = mode;
        else if (open === "siosia") screen = "catalog";
        else if (open === "planned" || open === "history") screen = open;
        // 2.6: the weekly report sits over H1, Family & contracts over S1; 2.16: Settle up over H1 too.
        else if (open === "report" || open === "settle") screen = "history";
        else if (!link && resume && !driving && this.allowed(resume.screen)) screen = resume.screen;
        if (screen === "home" && driving) screen = "drive";
      } else if (holding) {
        // 2.15 (V100): a held screen keeps the link — History as its panel, Planned / Siosia after the ride.
        // 2.16 (FR-377): a ride's tip / paid news (./?open=history&ride=) opens that ride's panel.
        if (open === "history") held = rideTo ? { panel: "ride", arg: rideTo } : { panel: "history", arg: null };
        else if (open === "planned" || open === "siosia") this.patch({ heldNotice: open === "planned" ? "planned" : "catalog" });
      }
      // 2.16 (FR-371): ./?open=settle[&party=][&week=], and a pay_* notification's ./?open=report&settle=<party>
      // (an app before 2.16 opens the report from it) — Settle up with that side.
      const settle = open === "settle" || (open === "report" && url.searchParams.has("settle"));
      const settleTo = settleArg(url.searchParams.get(open === "settle" ? "party" : "settle"), url.searchParams.get("week"));
      this.launchPanel =
        open === "family"
          ? // 2.16 (FR-377): ./?open=family&contract=<id> — that contract's card, listing what changed
            { panel: "family", arg: appointmentIdOf(url.searchParams.get("contract")) }
          : settle
            ? { panel: "settle", arg: settleTo }
          : open === "report"
            ? { panel: "report", arg: reportWeekOf(url.searchParams.get("week")) }
            : // 2.12.1: the sign-in nudge opens Profile → Account
              open === "account"
              ? { panel: "profile", arg: "account" }
              : rideTo && !holding
                ? { panel: "ride", arg: rideTo }
              : !link && resume?.panel
                ? this.resumePanel(screen, resume.panel, resume.arg)
                : held;
      // ./?chat=<room> (2.3): the thread opens as a panel over whatever screen applies;
      // ./?appointment=<id> (2.5): C3 of that appointment, the same way.
      this.launchChat = chatRoomOf(url.searchParams.get("chat"));
      this.launchAppointment = appointmentIdOf(url.searchParams.get("appointment"));
      if (link) {
        url.searchParams.delete("week");
        url.searchParams.delete("settle");
        url.searchParams.delete("party");
        url.searchParams.delete("ride");
        url.searchParams.delete("contract");
        url.searchParams.delete("mode");
        url.searchParams.delete("open");
        url.searchParams.delete("chat");
        url.searchParams.delete("appointment");
        history.replaceState(history.state, "", url);
      }
    }
    return screen;
  }

  /**
   * 2.15 (V101): the panel a reload's resume brings back. location.reload keeps the history entry, so
   * the page usually reloads on that very panel's entry: the panel is then shown on it (land does not
   * step back from it, nothing is pushed — still one entry per panel). Any other panel entry would
   * be stepped back from while the panel's own entry was pushed (the two race), so then only the
   * screen comes back. Without a panel entry (a fresh tab) the panel opens as usual.
   */
  private resumePanel(screen: Screen, panel: Exclude<Panel, null>, arg: string | null): { panel: Exclude<Panel, null>; arg: string | null } | null {
    if (typeof history === "undefined" || this.snap.phase === "ready") return { panel, arg };
    const st = history.state as NavState;
    if (!st?.panel) return { panel, arg };
    if (st.panel === panel && (st.arg ?? null) === arg && (st.screen ?? "home") === screen) {
      this.resumeOnEntry = true;
      return { panel, arg };
    }
    return null;
  }

  /** Go to a screen (FR-082). A rider's held ride screen stays; a driver roams (rideRefused: Ride). */
  go(screen: Screen): void {
    if (!this.allowed(screen)) return;
    if (screen === this.snap.screen) {
      // (review of 2.17: the screen itself — no panel left over it, not even one that was under)
      if (this.snap.panel) this.closeAllPanels();
      return;
    }
    const held = this.held();
    if ((held && screen !== held) || this.rideRefused(screen)) return;
    this.navigate(screen);
  }

  /** A button inside a panel opens a screen: the panel closes and the history is [S1, screen]. */
  goFromPanel(screen: Screen): void {
    if (!this.allowed(screen)) return;
    const held = this.held();
    if ((held && screen !== held) || this.rideRefused(screen)) return;
    this.navigate(screen);
  }

  /** Shows `target`, the history following it (step). */
  private navigate(target: Screen): void {
    if (typeof history !== "undefined") this.step(target);
    // At once (the popstate of a step back only confirms it).
    this.patch({ screen: target, mode: modeOf(target), panel: null, panelArg: null });
  }

  /**
   * Moves the history to `target` keeping it at [S1] or [S1, target]: from S1 a new entry, between
   * sub-screens the entry is replaced, S1 is a step back. The panels' entries are dropped on the
   * way, else ← from the new screen would step back to the screen under the panel (C2 → C3 → Planned).
   */
  private step(target: Screen): void {
    const st = history.state as NavState;
    if (st?.panel) {
      const below = st.screen ?? "home";
      const depth = st.depth ?? 1;
      if (target === below) history.go(-depth);
      else if (target === "home") history.go(-(depth + 1));
      else if (below === "home" && depth === 1) history.replaceState({ screen: target }, "");
      else {
        // [S1, screen, panel…]: back over the panels, then that screen's entry becomes the target;
        // [S1, panel, panel…]: back to the first panel's entry, which becomes the target's.
        this.afterPop = target;
        history.go(below === "home" ? -(depth - 1) : -depth);
      }
    } else if (target === "home") {
      // A screen's entry always sits right on S1's (land), so S1 is one step back.
      if (st?.screen && st.screen !== "home") history.back();
      else history.replaceState({ screen: "home" }, "");
    } else if ((st?.screen ?? "home") === "home") history.pushState({ screen: target }, "");
    else history.replaceState({ screen: target }, "");
  }

  /** Back to S1 from any screen (the ← in the top bar). */
  home(): void {
    this.go("home");
  }

  /** A link inside the app (notification tap): ./?open=planned and friends; ./?chat=<room> opens that thread. */
  openFromUrl(href: string): void {
    try {
      const params = new URL(href, typeof location !== "undefined" ? location.href : "http://x/").searchParams;
      const room = chatRoomOf(params.get("chat"));
      // A panel over the current screen.
      if (room) {
        this.openChat(room);
        return;
      }
      // 2.5: a session update or a heading-home notice opens its appointment (C3) the same way.
      const appointment = appointmentIdOf(params.get("appointment"));
      if (appointment) {
        this.openPanel("appointment", appointment);
        return;
      }
      const open = params.get("open");
      if (open === "siosia" || open === "planned") {
        const target: Screen = open === "siosia" ? "catalog" : "planned";
        // 2.15 (V100): a ride holds the screen — say when it opens instead of doing nothing.
        const held = this.held();
        if (held && held !== target) this.patch({ heldNotice: target });
        else this.go(target);
      }
      // 2.15: History over a held screen is its panel (as D1's Earnings & history link).
      else if (open === "history") {
        // 2.16 (FR-377, CH-15): a ride's tip / paid news opens that ride (its receipt) over History.
        const ride = appointmentIdOf(params.get("ride"));
        if (this.held()) this.openPanel(ride ? "ride" : "history", ride);
        else {
          this.go("history");
          if (ride) this.openPanel("ride", ride);
        }
      }
      // 2.6: Family & contracts over the current screen; the weekly report over H1.
      // 2.16 (FR-377): ./?open=family&contract=<id> opens that contract's card (what an application changed).
      else if (open === "family") this.openPanel("family", appointmentIdOf(params.get("contract")));
      else if (open === "account") this.openPanel("profile", "account");
      // 2.16 (FR-371): Settle up with a side — ./?open=settle&party= and a pay_* ./?open=report&settle=
      else if (open === "settle" || (open === "report" && params.has("settle"))) {
        if (this.snap.screen !== "history" && !this.held()) this.go("history");
        this.openPanel("settle", settleArg(params.get(open === "settle" ? "party" : "settle"), params.get("week")));
      } else if (open === "report") {
        if (this.snap.screen !== "history" && !this.held()) this.go("history");
        this.openPanel("report", reportWeekOf(params.get("week")));
      }
    } catch {
      /* not a link of ours */
    }
  }

  /**
   * 2.9 (FR-312): a notification in the bell opens what it is about, as its push would; one about a
   * ride ("./") shows the ride in progress, else History, where the past ones are.
   */
  openNotification(n: NotificationItem): void {
    const url = pushUrl(n.kind, n.params, n.appointmentId, n.rideId);
    if (url !== "./") {
      this.openFromUrl(url);
      return;
    }
    this.go(this.launchPin() ?? "history");
  }

  /** The online driver confirmed: go offline, then where they were going (Ride). */
  async leaveDriveConfirmed(): Promise<void> {
    const target = this.snap.leaveDrive ?? "home";
    this.patch({ leaveDrive: null });
    this.offlineAsked = true;
    try {
      await this.api.setOnline(false);
    } catch (e) {
      this.offlineAsked = false;
      throw e;
    }
    await this.refresh();
    this.go(target);
  }

  cancelLeaveDrive(): void {
    this.patch({ leaveDrive: null });
  }

  async join(code: string): Promise<void> {
    // 2.8: an invite link pasted where the code goes works as well.
    const link = joinTokenOf(code);
    if (link) await this.api.joinWithLink(link, deviceId());
    else await this.api.join(code, deviceId());
    await this.afterMember();
  }

  async saveNickname(nickname: string): Promise<void> {
    const profile = await this.api.saveProfile(nickname, this.snap.lang);
    this.patch({ profile });
    if (this.snap.phase === "nickname") await this.afterMember();
  }

  async setLang(lang: Lang): Promise<void> {
    writePref("lang", lang);
    this.patch({ lang });
    if (this.snap.profile) {
      const profile = await this.api.saveProfile(this.snap.profile.nickname, lang).catch(() => null);
      if (profile) this.patch({ profile });
    }
  }

  /** Appearance (2.4, V50): this phone's choice, kept here only (never on the server). */
  setTheme(theme: ThemePref): void {
    saveThemePref(theme);
    applyTheme(theme);
    this.patch({ theme });
  }

  /** v1 compatibility: the ride / drive screens (null = S1). */
  setMode(mode: Mode | null): void {
    this.go(mode === "ride" ? "ride" : mode === "drive" ? "drive" : "home");
  }

  /**
   * Opens a panel over the screen — or over the open panel (the chat from C3, the vehicle form from
   * S2): one history entry per panel, so ← / X from the chat lands on C3, not on the screen (C15).
   * The same panel with the same argument adds nothing.
   */
  openPanel(panel: Panel, arg: string | null = null): void {
    if (!panel) return this.closePanel();
    const same = panel === this.snap.panel && arg === this.snap.panelArg;
    const below = this.snap.under[this.snap.under.length - 1];
    // 2.17 (APT-14): the panel right under this one asked for again (C3's arrow from its conversation): ←
    if (!same && below && below.panel === panel && below.arg === arg && typeof history !== "undefined" && (history.state as NavState)?.panel) {
      history.back();
      return;
    }
    if (!same && typeof history !== "undefined") {
      const st = history.state as NavState;
      const depth = (st?.panel ? st.depth ?? 1 : 0) + 1;
      history.pushState({ panel, arg, screen: this.snap.screen, depth }, "");
    }
    // 2.17 (FR-393, APT-14): the open panel stays mounted under the new one
    const under = same || !this.snap.panel ? this.snap.under : [...this.snap.under, { panel: this.snap.panel, arg: this.snap.panelArg }];
    this.patch({ panel, panelArg: arg, under });
  }

  /**
   * 2.17 (FR-391): a chat button, a link or a notification of a room — with feature "conversations" the
   * conversation of the other person, at that room's topic; before it, the room's own thread (2.3).
   */
  openChat(room: ChatRoom): void {
    if (!hasFeature(this.snap.deployment, "conversations")) return this.openPanel("chat", room);
    // Review of 2.17: a conversation in the stack that holds this room already (the one on top, or one
    // under C3 — C3 A → its chat → the arrow to C3 B → Chat): back to it, at that room's topic — never
    // a second copy of the same conversation.
    const slots: PanelSlot[] = this.snap.panel ? [...this.snap.under, { panel: this.snap.panel, arg: this.snap.panelArg }] : [];
    const direct = conversationArg(null, room);
    const holds = (s: PanelSlot) =>
      s.panel === "conversation" && (s.arg === direct || [...this.convRooms.values()].some((c) => c.arg === s.arg && c.rooms.has(room)));
    const i = slots.map(holds).lastIndexOf(true);
    if (i < 0) return this.openPanel("conversation", direct);
    const up = slots.length - 1 - i;
    if (up > 0) {
      if (typeof history !== "undefined" && (history.state as NavState)?.panel) history.go(-up);
      else this.patch({ panel: slots[i].panel, panelArg: slots[i].arg, under: this.snap.under.slice(0, i) });
    }
    const arg = slots[i].arg;
    this.topicFocus.forEach((l) => l(arg, room));
  }

  /** Review of 2.17: the rooms each mounted conversation holds, by its panel argument (openChat goes back to it). */
  private convRooms = new Map<object, { arg: string | null; rooms: Set<string> }>();
  holdRooms(key: object, arg: string | null, rooms: readonly string[] | null): void {
    if (rooms) this.convRooms.set(key, { arg, rooms: new Set(rooms) });
    else this.convRooms.delete(key);
  }

  /** Review of 2.17: "show this room's topic" for the conversation with that panel argument. */
  private topicFocus = new Set<(arg: string | null, room: ChatRoom) => void>();
  onTopicFocus(l: (arg: string | null, room: ChatRoom) => void): () => void {
    this.topicFocus.add(l);
    return () => this.topicFocus.delete(l);
  }

  /** 2.17 (FR-388, V130): the rooms of the conversation on screen (null = none) — no notification for them. */
  private shownRooms: { key: object; rooms: Set<string> } | null = null;
  showRooms(key: object, rooms: readonly string[] | null): void {
    if (rooms) this.shownRooms = { key, rooms: new Set(rooms) };
    else if (this.shownRooms?.key === key) this.shownRooms = null;
  }

  /** Whether the thread of this room is in front: its chat panel, or a conversation that holds it (V48, V130). */
  roomOnScreen(room: string): boolean {
    if (this.snap.panel === "chat") return this.snap.panelArg === room;
    return this.snap.panel === "conversation" && !!this.shownRooms?.rooms.has(room);
  }

  /**
   * Review of 2.16 (FR-381): what the open panel shows beyond its argument (the report's week and
   * scope), kept in its own history entry — back from a panel opened over it (Settle up) lands on the
   * same view, not on the one it was opened with. Null when the entry is not this panel's.
   */
  panelView(): Record<string, string> | null {
    if (typeof history === "undefined") return null;
    const st = history.state as NavState;
    if (!st?.panel || st.panel !== this.snap.panel || (st.arg ?? null) !== this.snap.panelArg) return null;
    return st.view && typeof st.view === "object" ? st.view : null;
  }

  /** Keeps the open panel's view in its history entry (no new entry). */
  keepPanelView(view: Record<string, string>): void {
    if (typeof history === "undefined") return;
    const st = history.state as NavState;
    if (!st?.panel || st.panel !== this.snap.panel || (st.arg ?? null) !== this.snap.panelArg) return;
    history.replaceState({ ...st, view }, "");
  }

  closePanel(): void {
    if (this.snap.panel && typeof history !== "undefined" && history.state?.panel) history.back();
    else this.patch({ panel: null, panelArg: null });
  }

  /**
   * Review of 2.17: every panel closes — the open one and those under it (a new driver offer must show
   * on D1, not the panel two levels down). One step back over all their history entries.
   */
  closeAllPanels(): void {
    if (!this.snap.panel) return;
    const st = typeof history !== "undefined" ? (history.state as NavState) : null;
    if (st?.panel) history.go(-(st.depth ?? 1));
    else this.patch({ panel: null, panelArg: null, under: [] });
  }

  async saveVehicle(v: Vehicle): Promise<Vehicle> {
    const vehicle = await this.api.saveVehicle(v);
    this.patch({ vehicle });
    await this.refresh();
    return vehicle;
  }

  /**
   * 2.1 (FR-170): the car's colour name (in the driver's words) and paint, from the car icon. The
   * vehicle is replaced at once, so every car icon of this user redraws in the new paint.
   */
  async setCarColour(colour: string, paint: string): Promise<Vehicle> {
    const saved = await this.api.setCarColour(colour, paint);
    const vehicle: Vehicle = { ...saved, paint: saved.paint === undefined ? paint.toLowerCase() : saved.paint };
    this.patch({ vehicle });
    return vehicle;
  }

  async reloadProfile(): Promise<void> {
    const profile = await this.api.getProfile();
    if (profile) this.patch({ profile });
  }

  async deleteProfile(): Promise<void> {
    await this.api.deleteProfile();
    // The live listeners would now only get not_member errors.
    this.dispose();
    // Deleting also removes this device's membership, so a gated deployment asks for the invite
    // code again (join → afterMember → nickname); an open demo goes straight to the nickname.
    const member = await this.api.isMember(deviceId()).catch(() => false);
    this.patch({ profile: null, vehicle: null, screen: "home", mode: null, panel: null, panelArg: null, my: null, phase: member ? "nickname" : "invite" });
  }

  // ---------- live state ----------

  private listen(): void {
    this.unsubs.forEach((u) => u());
    this.unsubs = [this.api.onMyChanges(() => this.requestRefresh())];
    if (this.api.onPush) this.unsubs.push(this.api.onPush((m) => void this.showPush(m)));
    if (this.pollTimer) clearInterval(this.pollTimer);
    // Backstop for missed realtime events; also runs the server-side expiry check on read (§6.7).
    this.pollTimer = setInterval(() => {
      const my = this.snap.my;
      const busy = !!my && (!!my.ride || !!my.offer);
      if (busy && !this.snap.my?.driverOnline) void this.refresh().catch(() => {});
    }, CADENCE.pollActiveMs);
  }

  /** Demo backend: a notification event — a banner in the app, or a system one in the background. */
  private async showPush(m: PushMessage): Promise<void> {
    const room = m.kind === "chat_message" ? chatRoomOf(m.params.room) : null;
    const inFront = typeof document !== "undefined" && document.visibilityState === "visible";
    // A message in the thread the user is looking at needs no banner (FR-222).
    if (room && inFront && this.roomOnScreen(room)) return;
    const text = pushText(m.kind, m.params, this.snap.lang, this.snap.deployment?.timezone ?? "Europe/Warsaw", m.appointmentId ?? m.rideId);
    // As push-dispatch opens them (2.9: one pushUrl for the push, the banner and the bell).
    const target = room ? `./?chat=${encodeURIComponent(room)}` : pushUrl(m.kind, m.params, m.appointmentId, m.rideId);
    const url = target === "./" ? null : target;
    if (inFront) this.patch({ pushToast: { title: text.title, body: text.body, url } });
    else await showLocal(text.title, text.body, text.tag);
  }

  clearPushToast(): void {
    if (this.snap.pushToast) this.patch({ pushToast: null });
  }

  /**
   * Coalesces bursts of realtime events into one fetch. Also the moment to renew a profile fetched
   * long ago: its photo URL is signed for an hour, and a PWA stays open for days (C16).
   */
  requestRefresh(delay = 120): void {
    if (this.snap.profile && this.snap.phase === "ready" && Date.now() - this.profileAt > PROFILE_MAX_AGE_MS) {
      this.profileAt = Date.now(); // once per expiry, whatever the reload does
      void this.reloadProfile().catch(() => {});
    }
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh().catch(() => {});
    }, delay);
  }

  async refresh(): Promise<void> {
    if (!this.backend || !this.snap.uid) return;
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      try {
        do {
          this.refreshAgain = false;
          const t0 = Date.now();
          const my = await this.api.myState();
          this.applyMy(my, t0, true);
        } while (this.refreshAgain);
      } catch (e) {
        if (e instanceof ServerError && (e.code === "not_member" || e.code === "no_profile")) void this.lostProfile();
        // 2.12 (V85, V86): merged away, or accounts now required — boot again, which asks to sign in
        else if (e instanceof ServerError && (e.code === "sign_in_required" || e.code === "account_merged")) void this.lostProfile(true);
        throw e;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** Accepts a MyState from any call (heartbeat returns one too); `refreshed`: from refresh(). */
  applyMy(my: MyState, sentAt = Date.now(), refreshed = false): void {
    const ride = my.ride;
    const newlyDriven = ride?.role === "driver" && ride.id !== this.drivenRide;
    if (newlyDriven) this.drivenRide = ride.id;
    const now = Date.now();
    const rtt = now - sentAt;
    const offset = my.serverNow - (sentAt + rtt / 2);
    // Smooth the offset so a single slow response doesn't make countdowns jump.
    const clockOffset = this.snap.my ? this.snap.clockOffset * 0.7 + offset * 0.3 : offset;
    this.patch(refreshed ? { my, clockOffset, changes: this.snap.changes + 1 } : { my, clockOffset });
    if (this.snap.phase !== "ready") return;
    if (my.hasProfile === false) {
      void this.lostProfile();
      return;
    }
    // The screen follows the active ride (V1): a booking that starts while this phone shows another
    // screen must not stay invisible. 2.25 (V156): a rider's ride holds it; a driver is taken to
    // Drive once for each new ride (then roams); an offer card shows over whatever is open.
    if (ride?.role === "rider") {
      if (this.snap.screen !== "ride") this.navigate("ride");
    } else if (newlyDriven) {
      if (this.snap.leaveDrive) this.patch({ leaveDrive: null });
      // (navigate steps over the panels' entries itself: never a second history step)
      if (this.snap.screen !== "drive" || this.snap.panel) this.navigate("drive");
    }
  }

  private losing = false;

  /**
   * This account lost its profile or membership (moved to another app or phone, deleted, link
   * replaced). `quiet`: it must sign in (2.12) — the sign-in screen says why, no "moved away" toast.
   */
  private async lostProfile(quiet = false): Promise<void> {
    if (this.losing || this.snap.phase !== "ready") return;
    this.losing = true;
    try {
      this.dispose();
      this.patch({
        profile: null, vehicle: null, screen: "home", mode: null, panel: null, panelArg: null, my: null,
        linkNotice: quiet ? this.snap.linkNotice : "moved_away"
      });
      await this.boot();
    } finally {
      this.losing = false;
    }
  }

  dispose(): void {
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }
}

export const StoreContext = createContext<AppStore | null>(null);

export function useStore(): AppStore {
  const s = useContext(StoreContext);
  if (!s) throw new Error("StoreContext missing");
  return s;
}

export function useApp(): AppSnapshot {
  const s = useStore();
  return useSyncExternalStore(s.subscribe, s.get, s.get);
}

/** 2.17 (FR-393, APT-14): which panel of the stack this subtree is — App provides it; null = the open one. */
export const PanelSlotContext = createContext<(PanelSlot & { top: boolean }) | null>(null);

/** The argument of the panel this component is in (a lower, hidden panel keeps its own). */
export function usePanelArg(): string | null {
  const slot = useContext(PanelSlotContext);
  const app = useApp();
  return slot ? slot.arg : app.panelArg;
}

/** Whether the panel this component is in is the one in front (a lower one is hidden: no read marks, no presence). */
export function usePanelOnTop(): boolean {
  return useContext(PanelSlotContext)?.top ?? true;
}

/**
 * Changes when lists fetched from the server (History, Planned, C3, bookings) may be out of date:
 * a refresh of my state or a change in what it counts. Not every new MyState: an online driver's
 * heartbeat brings one every 4 s, and reloading on each refetched the lists all the time.
 */
export function useListsKey(): string {
  const app = useApp();
  const my = app.my;
  return [app.changes, my?.ride?.id, my?.ride?.status, my?.pendingReceipt?.id, my?.toAnswer, my?.openRequests, my?.planned, my?.bookings, my?.driverBookings, my?.openBookings, my?.unreadChats, my?.familyPending].join(
    "|"
  );
}
