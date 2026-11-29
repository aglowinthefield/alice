import type { Board, Run, TopiarySettings } from "./board.js";

export type WebhookTarget = { url: string; format: TopiarySettings["webhookFormat"] };

/**
 * Any http(s) URL: the receiver decides what a run report is for. A username or password in the URL is refused, because
 * fetch rejects such URLs with an error that repeats them into the log.
 */
export const isWebhookUrl = (value: string): boolean => {
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password; } catch { return false; }
};
/** Never includes the URL, which is a secret. */
export const webhookUrlRule = "an http(s) URL without a username or password";

/** The environment variables the general webhook replaced. They apply in Discord format when Settings has none, for one release. */
export const legacyWebhookVariables = ["TOPIARY_DISCORD_WEBHOOK_URL", "ALICE_DISCORD_WEBHOOK_URL"] as const;

/** Settings first, then the legacy variables in order. */
export const webhookTarget = (settings: Pick<TopiarySettings, "webhookUrl" | "webhookFormat">, env: NodeJS.ProcessEnv = process.env): WebhookTarget | undefined => {
  if (settings.webhookUrl) return { url: settings.webhookUrl, format: settings.webhookFormat };
  const url = legacyWebhookVariables.map(name => env[name]).find(Boolean);
  return url ? { url, format: "discord" } : undefined;
};

type Message = {
  event: "run.finished" | "run.failed";
  title: string;
  detail: string;
  card: { id: string; title: string; repo: string };
  run: { id: string; attempt: number; status: Run["status"]; cost: number };
};

/** Posts a message when a run finishes: ready for review or failed. The target is read on every run, so a Settings change applies at once; without one it does nothing. */
export class Webhook {
  constructor(private readonly board: Board, private readonly target: () => WebhookTarget | undefined) {
    board.onRun((event, run) => event === "finished" ? this.finished(run) : undefined);
  }

  /** Interrupted runs (the server restarted mid-run) say nothing. A manual Stop finishes as failed and is posted. */
  async finished(run: Run): Promise<void> {
    const target = this.target();
    if (!target || (run.status !== "review" && run.status !== "failed")) return;
    if (!isWebhookUrl(target.url)) throw new Error(`The webhook URL must be ${webhookUrlRule}`);
    const card = this.board.getCard(run.cardId);
    const ok = run.status === "review";
    const message: Message = {
      event: ok ? "run.finished" : "run.failed",
      title: `${ok ? "Ready for review" : "Run failed"}: ${card?.title ?? run.cardId}`,
      detail: ok ? run.report ?? "" : run.error ?? "unknown error",
      card: { id: run.cardId, title: card?.title ?? "", repo: card?.repo ?? "" },
      run: { id: run.id, attempt: run.attempt, status: run.status, cost: Number(run.cost ?? 0) },
    };
    const body = target.format === "discord" ? discord(message) : message;
    const res = await fetch(target.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`Webhook returned ${res.status}`);
  }
}

/** Discord caps embed titles at 256 characters. Mentions are off so a report can't ping anyone. */
const discord = (message: Message) => ({
  embeds: [{
    title: message.title.slice(0, 256),
    description: message.detail.slice(0, 1000),
    color: message.event === "run.finished" ? 0x2ecc71 : 0xe74c3c,
    footer: { text: `attempt ${message.run.attempt} · $${message.run.cost.toFixed(2)}` },
  }],
  allowed_mentions: { parse: [] },
});
