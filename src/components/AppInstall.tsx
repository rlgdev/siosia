// "Siosia as an app". On iOS a Home Screen app has its own storage — it does not see the browser's
// session — so a one-time code moves the profile (with its history, vehicle and master link) into
// the app. The same code moves a profile to another phone.

import { Icon } from "./Icon";
import { useEffect, useState, type FormEvent } from "react";
import { InfoTip } from "./InfoTip";
import { disablePush, enablePush, pushState, type PushState } from "../services/push";
import { useI18n } from "../i18n";
import { isIOS, isStandalone, readPref, writePref } from "../services/device";
import { useApp, useStore } from "../state/store";
import { ScreenOnSection } from "./ScreenOn";
import { Notice, useBusy } from "./ui";

/** Profile panel section: install steps, the move code and (inside the app) its status. */
export function AppSection() {
  const { t, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const [busy, run, error] = useBusy();
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [copied, setCopied] = useState(false);
  const ios = isIOS();
  const until = code ? new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(code.expiresAt - app.clockOffset) : "";
  const copy = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code.code);
      setCopied(true);
    } catch {
      /* the code stays visible to type */
    }
  };
  return (
    <section className="card stack" data-testid="app-section">
      <h3>{t("app.title")}</h3>
      {isStandalone() ? (
        <p>{t("app.installed")}</p>
      ) : (
        <ol className="steps">
          <li>{t(ios ? "app.ios1" : "app.other1")}</li>
          <li>{t(ios ? "app.ios2" : "app.other2")}</li>
          <li>{t("app.step3")}</li>
        </ol>
      )}
      {code ? (
        <div className="transfer-code">
          <strong data-testid="transfer-code">{code.code}</strong>
          <span className="muted small with-info">
            {t("app.codeUntil", { time: until })}
            <InfoTip text={t("app.codeIntro")} testId="transfer-code" />
          </span>
          <button type="button" className="btn btn-secondary" onClick={() => void copy()}>
            {t(copied ? "app.copied" : "app.copy")}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={() => void run(async () => setCode(await store.api.createTransfer()))}
          data-testid="show-transfer-code"
        >
          {t("app.showCode")}
        </button>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <Notifications />
      <ScreenOnSection />
      <MoveHere />
    </section>
  );
}

/** `save`: re-save a live subscription while reading (Profile); the prompts only read (2.15, V103). */
function usePush(save = true): [PushState | null, () => Promise<void>, () => Promise<void>] {
  const app = useApp();
  const store = useStore();
  const [state, setState] = useState<PushState | null>(null);
  // From the site config if set there, else the key the server's push sender made.
  const key = app.cfg?.vapidPublicKey || app.deployment?.vapidPublicKey || "";
  useEffect(() => {
    // (no backend yet — a screen shown before boot finished: nothing to offer)
    if (!store.backend) return setState("unsupported");
    void pushState(store.backend, key, { save }).then(setState, () => setState("unsupported"));
  }, [store, key, save]);
  return [
    state,
    async () => setState(await enablePush(store.api, key)),
    async () => setState(await disablePush(store.api))
  ];
}

const PUSH_TEXT: Record<PushState, "push.needsApp" | "push.unsupported" | "push.notConfigured" | "push.blocked" | "push.off" | "push.on"> = {
  "needs-app": "push.needsApp",
  unsupported: "push.unsupported",
  "not-configured": "push.notConfigured",
  blocked: "push.blocked",
  off: "push.off",
  on: "push.on"
};

/** Notifications for this phone: what they are for, and on / off. */
function Notifications() {
  const { t } = useI18n();
  const [state, enable, disable] = usePush();
  const [busy, run, error] = useBusy();
  if (!state) return null;
  return (
    <div className="stack" data-testid="push-section">
      <h4>{t("push.title")}</h4>
      <p className="muted small" data-testid="push-state">
        {t(PUSH_TEXT[state])}
      </p>
      {state === "off" && (
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run(enable)} data-testid="push-enable">
          {t("push.enable")}
        </button>
      )}
      {state === "on" && (
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void run(disable)} data-testid="push-disable">
          {t("push.disable")}
        </button>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Ride / Drive sheets, 2.15 also S1 and Planned: one tap to turn notifications on where they can
 * work (not dismissed). Never for someone who turned them off in Profile (push.off: a deliberate
 * off); it only reads the state — re-saving the subscription is store.checkPush's job (throttled).
 */
export function PushPrompt() {
  const { t } = useI18n();
  const [state, enable] = usePush(false);
  const [busy, run] = useBusy();
  const [hidden, setHidden] = useState(() => readPref<boolean>("pushPrompt.dismissed", false) || readPref<boolean>("push.off", false));
  if (hidden || state !== "off") return null;
  return (
    <Notice kind="info">
      <span>
        <Icon name="bell" className="ico-inline" /> {t("push.prompt")}
      </span>{" "}
      <button type="button" className="btn btn-link" disabled={busy} onClick={() => void run(enable)} data-testid="push-prompt-enable">
        {t("push.enable")}
      </button>
      <button
        type="button"
        className="btn btn-link"
        aria-label={t("common.close")}
        onClick={() => {
          writePref("pushPrompt.dismissed", true);
          setHidden(true);
        }}
      >
        ×
      </button>
    </Notice>
  );
}

/** Start screens: take over a profile with a move code (or a profile link). Open by default in the app. */
export function MoveHere() {
  const { t } = useI18n();
  const store = useStore();
  const app = useApp();
  const [code, setCode] = useState("");
  const [busy, run, error] = useBusy();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(() => store.redeemCode(code));
  };
  // 2.12: a signed-in account never takes a move code (it merges: Profile → Merge another account here)
  if (app.who?.anonymous === false && !!store.backend?.sendCode) return null;
  return (
    <details className="move-here" open={isStandalone()}>
      <summary>{t("move.title")}</summary>
      <form className="stack" onSubmit={submit}>
        <label className="field" htmlFor="move-code">
          <span className="with-info">
            {t("move.label")}
            <InfoTip text={t("move.body")} testId="move-code" />
          </span>
          <input
            id="move-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            autoCapitalize="characters"
            autoComplete="one-time-code"
            spellCheck={false}
            data-testid="move-code"
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy || code.trim().length < 8} data-testid="move-submit">
          {t("move.submit")}
        </button>
      </form>
    </details>
  );
}

/** iPhone in a browser tab: suggest the Home Screen app (notifications only work there). */
export function AppHint() {
  const { t } = useI18n();
  const store = useStore();
  const [hidden, setHidden] = useState(() => readPref<boolean>("appHint.dismissed", false));
  if (hidden || !isIOS() || isStandalone()) return null;
  return (
    <Notice kind="info">
      <span>
        <Icon name="install" className="ico-inline" /> {t("app.hint")}
      </span>{" "}
      <button type="button" className="btn btn-link" onClick={() => store.openPanel("profile")} data-testid="app-hint-how">
        {t("app.how")}
      </button>
      <button
        type="button"
        className="btn btn-link"
        aria-label={t("common.close")}
        onClick={() => {
          writePref("appHint.dismissed", true);
          setHidden(true);
        }}
      >
        ×
      </button>
    </Notice>
  );
}
