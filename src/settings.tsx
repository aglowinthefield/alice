import { useEffect, useState, type ReactNode } from "react";
import { Button } from "./components/ui/button";
import { Switch } from "./components/ui/checkbox";
import { Input, Select } from "./components/ui/input";
import { SidebarItem } from "./components/ui/navigation";
import { api } from "./api.js";
import type { TopiarySettings } from "./model.js";
import type { ServerStatus } from "../shared/api.js";

type VersionInfo = Partial<Pick<ServerStatus, "version" | "commit">>;
import { PageHeader } from "./page-header.js";
import { settingsSections, type SettingsSection } from "./route.js";
import { themeFamilies, themeModes, themeParts } from "./themes.js";
import { UpdatesPanel } from "./update-notice.js";
import {
  currentSubscription,
  disablePush,
  enablePush,
  pushSupported,
} from "./web-push.js";

const titles: Record<SettingsSection, string> = {
  general: "General",
  appearance: "Appearance",
  models: "Models",
  updates: "Updates",
  server: "Server",
};

/** The desktop app marks the page; the browser has no server to switch. */
const inDesktopApp = () => "desktop" in document.documentElement.dataset;

/** Native radios: the house has no radio part, so they take the ink colour and the pen focus ring. */
const radio = "size-4 accent-ink";

/** A group of settings under a small-print head ruled across, as Today heads its sections. */
function Group({
  title,
  disabled,
  children,
}: {
  title: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <fieldset disabled={disabled} className="mt-9 min-w-0 first:mt-0">
      <legend className="small-print float-left mb-1 flex w-full items-center gap-3 text-ink-muted">
        {title}
        <i aria-hidden="true" className="flex-1 border-t border-ink" />
      </legend>
      {children}
    </fieldset>
  );
}

/** One setting on a hairline row: its label and what it does on the left, its control on the right. */
function Row({
  label,
  help,
  children,
}: {
  label: ReactNode;
  help?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="flex items-start justify-between gap-6 border-b border-hairline py-3">
      <span className="min-w-0">
        <span className="block text-sm text-ink">{label}</span>
        {help && (
          <span className="mt-1 block text-xs leading-relaxed text-ink-muted">
            {help}
          </span>
        )}
      </span>
      <span className="flex shrink-0 items-center pt-0.5">{children}</span>
    </label>
  );
}

/** A full page: categories on the left, the open category on the right. Preferences live in Topiary's local database. */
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
  const locked = !settings || busy;
  return (
    <main className="page-fade min-w-0 flex-1">
      <PageHeader title="Settings" />
      <div className="flex flex-col gap-8 px-6 pb-10 md:flex-row lg:px-10">
        <nav
          aria-label="Settings categories"
          className="flex shrink-0 flex-wrap gap-x-5 gap-y-1 md:w-44 md:flex-col md:gap-1"
        >
          {settingsSections
            .filter((item) => item !== "server" || inDesktopApp())
            .map((item) => (
              <SidebarItem key={item} asChild active={item === section}>
                <button type="button" onClick={() => onSection(item)}>
                  {titles[item]}
                </button>
              </SidebarItem>
            ))}
        </nav>
        <section
          aria-label={titles[section]}
          className="max-w-2xl min-w-0 flex-1"
        >
          {section === "general" && (
            <>
              <Group title="Runs" disabled={locked}>
                <Row
                  label="Confirm before starting a run"
                  help="When this is off, Start Pi run starts the run immediately. Runs may use paid model tokens."
                >
                  <Switch
                    checked={settings?.confirmRunStart ?? false}
                    onCheckedChange={(confirmRunStart) =>
                      saveSettings({ confirmRunStart })
                    }
                  />
                </Row>
                <Row
                  label="Agents at once, all boards"
                  help={
                    <>
                      Card runs and agent reviews on all boards count toward
                      this limit, because each one ends with the
                      repository&apos;s tests. Automatic work waits for a free
                      slot. A run you start yourself always starts. Automatic
                      allows a quarter of this machine&apos;s CPU cores, at
                      least 2.
                      {typeof settings?.activeAgents === "number" &&
                        ` ${settings.activeAgents} running now.`}
                    </>
                  }
                >
                  <Select
                    aria-label="Agents at once, all boards"
                    value={settings?.maxActiveAgents ?? 0}
                    onChange={(event) =>
                      saveSettings({
                        maxActiveAgents: Number(event.target.value),
                      })
                    }
                    className="w-40"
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
                  </Select>
                </Row>
              </Group>
              <Group title="Notifications">
                <PushNotificationsField onError={setError} />
                <WebhookField
                  key={`${settings?.webhookUrl} ${settings?.webhookFormat}`}
                  url={settings?.webhookUrl ?? ""}
                  format={settings?.webhookFormat ?? "json"}
                  disabled={locked}
                  onSave={saveSettings}
                />
              </Group>
              <Group title="Cards" disabled={locked}>
                <Row label="Show the run and review model on each card">
                  <Switch
                    checked={settings?.showCardModels ?? false}
                    onCheckedChange={(showCardModels) =>
                      saveSettings({ showCardModels })
                    }
                  />
                </Row>
                <div
                  role="radiogroup"
                  aria-label="Card details layout"
                  className="border-b border-hairline py-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                    <span className="text-sm text-ink">
                      Card details layout
                    </span>
                    <span className="flex gap-5 text-sm">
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
                            className={radio}
                          />
                          {layout === "dialog" ? "Popup" : "Side panel"}
                        </label>
                      ))}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-ink-muted">
                    The side panel stays wide for review. On small screens it
                    opens full-screen.
                  </p>
                </div>
                <p className="py-3 text-xs text-ink-muted">
                  Auto pickup, which starts Ready cards for you, and the daily
                  cost budget are set per repository. To change them, open a
                  board and click the pencil next to its name.
                </p>
              </Group>
              {settings?.telemetryAvailable && (
                <Group title="Telemetry" disabled={busy}>
                  <Row
                    label="Send anonymous usage counts"
                    help="Topiary sends counts of runs, merges, pull requests and errors to the endpoint set on this server. Each count includes the Topiary version, your operating system and a random install ID. Topiary does not send code, prompts, card text, paths or hostnames. Every field is listed in docs/telemetry.md."
                  >
                    <Switch
                      checked={settings.telemetryEnabled ?? false}
                      onCheckedChange={(telemetryEnabled) =>
                        saveSettings({ telemetryEnabled })
                      }
                    />
                  </Row>
                </Group>
              )}
            </>
          )}
          {section === "appearance" && (
            <>
              <Group title="Theme" disabled={locked}>
                {(() => {
                  const { family, mode } = themeParts(
                    settings?.theme ?? "default",
                  );
                  return (
                    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-b border-hairline py-3">
                      <Select
                        aria-label="Theme"
                        value={family.id}
                        onChange={(event) => {
                          const next = themeFamilies.find(
                            (item) => item.id === event.target.value,
                          )!;
                          const theme = next[mode] ?? next.dark ?? next.light;
                          if (theme) saveSettings({ theme });
                        }}
                        className="w-48"
                      >
                        {themeFamilies.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label}
                          </option>
                        ))}
                      </Select>
                      <div
                        className="flex gap-5 text-sm"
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
                              className="flex cursor-pointer items-center gap-2 has-[:disabled]:cursor-not-allowed has-[:disabled]:text-ink-muted"
                            >
                              <input
                                type="radio"
                                name="theme-mode"
                                disabled={!theme}
                                checked={mode === item}
                                onChange={() =>
                                  theme && saveSettings({ theme })
                                }
                                className={radio}
                              />
                              {item[0].toUpperCase() + item.slice(1)}
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
              </Group>
              <Group title="Density" disabled={locked}>
                <div className="flex gap-5 border-b border-hairline py-3 text-sm">
                  {(["compact", "default", "cozy"] as const).map((density) => (
                    <label
                      key={density}
                      className="flex cursor-pointer items-center gap-2"
                    >
                      <input
                        type="radio"
                        name="density"
                        checked={(settings?.density ?? "default") === density}
                        onChange={() => saveSettings({ density })}
                        className={radio}
                      />
                      {density === "compact"
                        ? "Compact"
                        : density === "cozy"
                          ? "Cozy"
                          : "Default"}
                    </label>
                  ))}
                </div>
              </Group>
            </>
          )}
          {section === "models" && (
            <Group title="Pi models">
              <p className="pt-3 text-xs text-ink-muted">
                Model and thinking level for each kind of Pi run. Blank fields
                use Pi's own default. A repository can override these in its
                edit dialog.
              </p>
              {modelFields}
            </Group>
          )}
          {section === "updates" && <UpdatesPanel />}
          {section === "server" && (
            <Group title="Connected to">
              {inDesktopApp() ? (
                <div className="flex flex-wrap items-center justify-between gap-4 border-b border-hairline py-3">
                  <span className="font-mono text-xs text-ink-muted">
                    {location.origin}
                  </span>
                  {/* The desktop app intercepts this link and opens its native connection window. */}
                  <Button asChild size="sm">
                    <a href="/__desktop/connection">Change server…</a>
                  </Button>
                </div>
              ) : (
                <p className="py-3 text-xs text-ink-muted">
                  Only the desktop app connects to a server.
                </p>
              )}
            </Group>
          )}
          {error && (
            <p role="alert" className="mt-3 text-sm text-status-danger">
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
  // Older servers answer without a version.
  const [info, setInfo] = useState<VersionInfo | null>(null);
  useEffect(() => {
    api<VersionInfo>("/status").then(setInfo, () => setInfo(null));
  }, []);
  if (!info?.version) return null;
  return (
    <p
      data-testid="settings-footer-version"
      className="small-print mt-10 text-ink-muted"
    >
      Topiary {info.version}
      {info.commit && <span className="ml-3">{info.commit}</span>}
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
      className="border-b border-hairline py-3"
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
        <span className="block text-sm text-ink">Webhook</span>
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="mt-2"
          placeholder="https://example.com/hooks/topiary"
          value={draft}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <label className="mt-3 flex items-center gap-3 text-sm text-ink">
        <span>Format</span>
        <Select
          aria-label="Webhook format"
          value={format}
          disabled={disabled}
          onChange={(event) => save(event.target.value as "json" | "discord")}
          className="w-40"
        >
          <option value="json">JSON</option>
          <option value="discord">Discord</option>
        </Select>
      </label>
      <span className="mt-2 block text-xs leading-relaxed text-ink-muted">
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
    <Row
      label="Notify this browser when a card needs you"
      help={
        supported
          ? "Topiary notifies you when a card is your turn in Review or fails, even with no Topiary tab open. Once a day, it also lists cards that stay in Review too long. Click a notification to open its card, or Today for the daily list. Turn this on in each browser."
          : "Notifications need Topiary on HTTPS or localhost. See \u201cHTTPS on a tailnet\u201d in docs/server.md."
      }
    >
      <Switch
        data-testid="push-notifications"
        checked={enabled ?? false}
        disabled={!supported || enabled === null || busy}
        onCheckedChange={(on) => void toggle(on)}
      />
    </Row>
  );
}
