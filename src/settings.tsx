import { useEffect, useState, type ReactNode } from "react";
import { api } from "./api.js";
import type { TopiarySettings } from "./model.js";
import { settingsSections, type SettingsSection } from "./route.js";
import { themeFamilies, themeModes, themeParts } from "./themes.js";
import { UpdatesPanel } from "./update-notice.js";
import {
  currentSubscription,
  disablePush,
  enablePush,
  pushSupported,
} from "./web-push.js";

const titles: Record<SettingsSection, { label: string; blurb: string }> = {
  general: {
    label: "General",
    blurb: "Runs, notifications and how cards open.",
  },
  appearance: { label: "Appearance", blurb: "Theme and density." },
  models: { label: "Models", blurb: "Which model each kind of Pi run uses." },
  updates: {
    label: "Updates",
    blurb: "The running version and anything waiting to install.",
  },
  server: {
    label: "Server",
    blurb: "The Topiary server this desktop app is connected to.",
  },
};

/** The desktop app marks the page; the browser has no server to switch. */
const inDesktopApp = () => "desktop" in document.documentElement.dataset;

/** A full page: a category sidebar on the left, the open category on the right. Preferences live in Topiary's local database. */
export function SettingsPage({
  section,
  onSection,
  settings,
  busy,
  error,
  saveSettings,
  setError,
  modelFields,
}: {
  section: SettingsSection;
  onSection: (next: SettingsSection) => void;
  settings: TopiarySettings | null;
  busy: boolean;
  error: string;
  saveSettings: (patch: Partial<TopiarySettings>) => void;
  setError: (message: string) => void;
  modelFields: ReactNode;
}) {
  return (
    <main className="page-fade min-w-0 flex-1">
      <header className="border-b border-border px-6 py-6 lg:px-10">
        <h1 className="text-[27px] font-semibold tracking-[-.05em]">
          Settings
        </h1>
      </header>
      <div className="flex flex-col gap-6 px-6 py-6 md:flex-row lg:px-10">
        <nav
          aria-label="Settings categories"
          className="flex shrink-0 gap-1 md:w-48 md:flex-col"
        >
          {settingsSections
            .filter((item) => item !== "server" || inDesktopApp())
            .map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => onSection(item)}
                aria-current={item === section ? "page" : undefined}
                className={`rounded-lg px-3 py-2 text-left text-sm ${item === section ? "bg-accent/50 font-medium" : "hover:bg-accent/30"}`}
              >
                {titles[item].label}
              </button>
            ))}
        </nav>
        <section
          className="max-w-2xl min-w-0 flex-1"
          aria-labelledby="settings-heading"
        >
          <h2 id="settings-heading" className="text-lg font-semibold">
            {titles[section].label}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {titles[section].blurb}
          </p>
          <div className="mt-6">
            {section === "general" && (
              <>
                <label className="flex items-start gap-3 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1 accent-primary"
                    checked={settings?.confirmRunStart ?? false}
                    disabled={!settings || busy}
                    onChange={(event) =>
                      saveSettings({ confirmRunStart: event.target.checked })
                    }
                  />
                  <span>
                    Confirm before starting a run
                    <span className="mt-1 block text-xs text-muted-foreground">
                      When this is off, Start Pi run starts the run immediately.
                      Runs may use paid model tokens.
                    </span>
                  </span>
                </label>
                <PushNotificationsField onError={setError} />
                <WebhookField
                  key={`${settings?.webhookUrl} ${settings?.webhookFormat}`}
                  url={settings?.webhookUrl ?? ""}
                  format={settings?.webhookFormat ?? "json"}
                  disabled={!settings || busy}
                  onSave={saveSettings}
                />
                {settings?.telemetryAvailable && (
                  <label className="mt-6 flex items-start gap-3 border-t border-border pt-5 text-sm">
                    <input
                      type="checkbox"
                      className="mt-1 accent-primary"
                      checked={settings.telemetryEnabled ?? false}
                      disabled={busy}
                      onChange={(event) =>
                        saveSettings({ telemetryEnabled: event.target.checked })
                      }
                    />
                    <span>
                      Send anonymous usage counts
                      <span className="mt-1 block text-xs text-muted-foreground">
                        Topiary sends counts of runs, merges, pull requests and
                        errors to the endpoint set on this server. Each count
                        includes the Topiary version, your operating system and
                        a random install ID. Topiary does not send code,
                        prompts, card text, paths or hostnames. Every field is
                        listed in docs/telemetry.md.
                      </span>
                    </span>
                  </label>
                )}
                <fieldset
                  className="mt-6 border-t border-border pt-5 text-sm"
                  disabled={!settings || busy}
                >
                  <legend className="float-left mb-3 w-full font-medium">
                    Machine
                  </legend>
                  <label className="mt-3 flex items-center gap-2">
                    Agents at once, all boards
                    <select
                      aria-label="Agents at once, all boards"
                      value={settings?.maxActiveAgents ?? 0}
                      onChange={(event) =>
                        saveSettings({
                          maxActiveAgents: Number(event.target.value),
                        })
                      }
                      className="rounded-md border border-border bg-background px-2 py-1"
                    >
                      <option value={0}>
                        Automatic
                        {settings?.maxActiveAgents === 0 &&
                        settings.activeAgentsLimit
                          ? ` (${settings.activeAgentsLimit})`
                          : ""}
                      </option>
                      {Array.from({ length: 16 }, (_, index) => index + 1).map(
                        (count) => (
                          <option key={count} value={count}>
                            {count}
                          </option>
                        ),
                      )}
                    </select>
                  </label>
                  <p className="mt-2 text-xs text-muted-foreground">
                    Card runs and agent reviews on all boards count toward this
                    limit, because each one ends with the repository&apos;s
                    tests. Automatic work waits for a free slot. A run you start
                    yourself always starts.
                    {typeof settings?.activeAgents === "number" &&
                      ` ${settings.activeAgents} running now.`}
                  </p>
                </fieldset>
                <fieldset
                  className="mt-6 border-t border-border pt-5 text-sm"
                  disabled={!settings || busy}
                >
                  <legend className="float-left mb-3 w-full font-medium">
                    Cards
                  </legend>
                  <label className="mt-3 flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={settings?.showCardModels ?? false}
                      onChange={(event) =>
                        saveSettings({ showCardModels: event.target.checked })
                      }
                      className="accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    />
                    Show the run and review model on each card
                  </label>
                </fieldset>
                <fieldset
                  className="mt-6 border-t border-border pt-5 text-sm"
                  disabled={!settings || busy}
                >
                  <legend className="float-left mb-3 w-full font-medium">
                    Card details layout
                  </legend>
                  <div className="mt-3 flex gap-5">
                    {(["dialog", "side"] as const).map((layout) => (
                      <label
                        key={layout}
                        className="flex cursor-pointer items-center gap-2"
                      >
                        <input
                          type="radio"
                          name="card-details-layout"
                          checked={settings?.cardDetailsLayout === layout}
                          onChange={() =>
                            saveSettings({ cardDetailsLayout: layout })
                          }
                          className="accent-primary"
                        />
                        {layout === "dialog" ? "Popup" : "Side panel"}
                      </label>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    The side panel stays wide for review. On small screens it
                    opens full-screen.
                  </p>
                </fieldset>
                <p className="mt-6 border-t border-border pt-5 text-xs text-muted-foreground">
                  Each repository has its own auto pickup setting. To change it,
                  click the edit button next to the repository.
                </p>
              </>
            )}
            {section === "appearance" && (
              <>
                <fieldset className="text-sm" disabled={!settings || busy}>
                  <legend className="float-left mb-3 w-full pt-5 font-medium">
                    Theme
                  </legend>
                  {(() => {
                    const { family, mode } = themeParts(
                      settings?.theme ?? "default",
                    );
                    return (
                      <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-3">
                        <select
                          aria-label="Theme"
                          value={family.id}
                          onChange={(event) => {
                            const next = themeFamilies.find(
                              (item) => item.id === event.target.value,
                            )!;
                            const theme = next[mode] ?? next.dark ?? next.light;
                            if (theme) saveSettings({ theme });
                          }}
                          className="rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
                        >
                          {themeFamilies.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.label}
                            </option>
                          ))}
                        </select>
                        <div
                          className="flex gap-5"
                          role="group"
                          aria-label="Mode"
                        >
                          {themeModes.map((item) => {
                            const theme = family[item];
                            return (
                              <label
                                key={item}
                                title={
                                  theme
                                    ? undefined
                                    : `${family.label} has no ${item === "system" ? "light and dark pair" : item + " variant"}`
                                }
                                className="flex cursor-pointer items-center gap-2 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50"
                              >
                                <input
                                  type="radio"
                                  name="theme-mode"
                                  disabled={!theme}
                                  checked={mode === item}
                                  onChange={() =>
                                    theme && saveSettings({ theme })
                                  }
                                  className="accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                                />
                                {item[0].toUpperCase() + item.slice(1)}
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}
                </fieldset>
                <fieldset
                  className="mt-6 border-t border-border pt-5 text-sm"
                  disabled={!settings || busy}
                >
                  <legend className="float-left mb-3 w-full font-medium">
                    Density
                  </legend>
                  <div className="mt-3 flex gap-5">
                    {(["compact", "default", "cozy"] as const).map(
                      (density) => (
                        <label
                          key={density}
                          className="flex cursor-pointer items-center gap-2"
                        >
                          <input
                            type="radio"
                            name="density"
                            checked={
                              (settings?.density ?? "default") === density
                            }
                            onChange={() => saveSettings({ density })}
                            className="accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                          />
                          {density === "compact"
                            ? "Compact"
                            : density === "cozy"
                              ? "Cozy"
                              : "Default"}
                        </label>
                      ),
                    )}
                  </div>
                </fieldset>
              </>
            )}
            {section === "models" && (
              <div className="text-sm">
                <div className="font-medium">Pi models</div>
                <p className="mt-2 text-xs text-muted-foreground">
                  Model and thinking level for each kind of Pi run. Blank fields
                  use Pi's own default. A repository can override these in its
                  edit dialog.
                </p>
                {modelFields}
              </div>
            )}
            {section === "updates" && <UpdatesPanel />}
            {section === "server" && (
              <div className="text-sm">
                {inDesktopApp() ? (
                  <>
                    <div className="font-medium">Connected to</div>
                    <p className="mt-1 font-mono text-xs text-muted-foreground">
                      {location.origin}
                    </p>
                    {/* The desktop app intercepts this link and opens its native connection window. */}
                    <a
                      href="/__desktop/connection"
                      className="mt-4 inline-block rounded-md border border-border px-3 py-1.5 hover:bg-accent/30"
                    >
                      Change server…
                    </a>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Only the desktop app connects to a server.
                  </p>
                )}
              </div>
            )}
          </div>
          {error && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {error}
            </p>
          )}
          <VersionFooter />
        </section>
      </div>
    </main>
  );
}

/** The running version at the bottom of every Settings category, read once from the server's status. */
function VersionFooter() {
  const [info, setInfo] = useState<{
    version?: string;
    commit?: string | null;
  } | null>(null);
  useEffect(() => {
    api<{ version?: string; commit?: string | null }>("/status").then(
      setInfo,
      () => setInfo(null),
    );
  }, []);
  if (!info?.version) return null;
  return (
    <p
      data-testid="settings-footer-version"
      className="mt-8 border-t border-border pt-4 text-xs text-muted-foreground"
    >
      Topiary {info.version}
      {info.commit && <span className="ml-2 font-mono">{info.commit}</span>}
    </p>
  );
}

/** URL and format save together, once focus leaves the field or the format changes, so picking a format right after typing a URL is one save. */
function WebhookField({
  url,
  format,
  disabled,
  onSave,
}: {
  url: string;
  format: "json" | "discord";
  disabled: boolean;
  onSave: (update: {
    webhookUrl: string;
    webhookFormat: "json" | "discord";
  }) => void;
}) {
  const [draft, setDraft] = useState(url);
  const save = (webhookFormat: "json" | "discord") => {
    if (draft.trim() !== url || webhookFormat !== format)
      onSave({ webhookUrl: draft.trim(), webhookFormat });
  };
  return (
    <div
      className="mt-6 border-t border-border pt-5 text-sm"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) save(format);
      }}
      // Pressing a label or the help text would blur the URL box before the label moves focus to its control, saving
      // the URL alone. Keep focus where it is; the label still moves it on click.
      onMouseDown={(event) => {
        if (
          !(event.target instanceof HTMLInputElement) &&
          !(event.target instanceof HTMLSelectElement)
        )
          event.preventDefault();
      }}
    >
      <label className="block">
        <span className="font-medium">Webhook</span>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="mt-3 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          placeholder="https://example.com/hooks/topiary"
          value={draft}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <label className="mt-3 flex items-center gap-3">
        <span>Format</span>
        <select
          aria-label="Webhook format"
          value={format}
          disabled={disabled}
          onChange={(event) => save(event.target.value as "json" | "discord")}
          className="rounded-md border border-border bg-background px-2 py-1"
        >
          <option value="json">JSON</option>
          <option value="discord">Discord</option>
        </select>
      </label>
      <span className="mt-1 block text-xs text-muted-foreground">
        Topiary posts to this URL when a run is ready for review or fails.
        Choose Discord for a Discord channel webhook. When this is empty and the
        server sets TOPIARY_DISCORD_WEBHOOK_URL or ALICE_DISCORD_WEBHOOK_URL,
        Topiary posts there in Discord format until the next release; otherwise
        it does not post.
      </span>
    </div>
  );
}

/** Web Push for this browser: a notification when a card becomes your turn or fails, and a daily stale-Review digest, with or without a Topiary tab open. */
function PushNotificationsField({
  onError,
}: {
  onError: (message: string) => void;
}) {
  const supported = pushSupported();
  const [enabled, setEnabled] = useState<boolean | null>(
    supported ? null : false,
  );
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!supported) return;
    void currentSubscription()
      .then((subscription) => setEnabled(!!subscription))
      .catch(() => setEnabled(false));
  }, [supported]);
  const toggle = async (on: boolean) => {
    setBusy(true);
    try {
      if (on) await enablePush();
      else await disablePush();
      setEnabled(on);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <label className="mt-6 flex items-start gap-3 border-t border-border pt-5 text-sm">
      <input
        type="checkbox"
        className="mt-1 accent-primary"
        data-testid="push-notifications"
        checked={enabled ?? false}
        disabled={!supported || enabled === null || busy}
        onChange={(event) => void toggle(event.target.checked)}
      />
      <span>
        Notify this browser when a card needs you
        <span className="mt-1 block text-xs text-muted-foreground">
          {supported
            ? "Topiary notifies you when a card is your turn in Review or fails, even with no Topiary tab open. Once a day, it also lists cards that stay in Review too long. Click a notification to open its card, or Today for the daily list. Turn this on in each browser."
            : "Notifications need Topiary on HTTPS or localhost. See \u201cHTTPS on a tailnet\u201d in docs/reference.md."}
        </span>
      </span>
    </label>
  );
}
