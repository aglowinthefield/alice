import type { Card, MergeConflict } from "./model.js";
import type { ModelList, ResolvedCreate, StagedUpload } from "../shared/api.js";

/**
 * A key for one card the web app creates. Sending it again after a lost reply returns the card the first request made.
 * getRandomValues, unlike randomUUID, also works when the board is opened over plain http on another machine.
 */
export const newIdempotencyKey = () =>
  `ui:${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...options,
    headers: options?.body ? { "Content-Type": "application/json" } : undefined,
  });
  const data = await response.json();
  if (!response.ok) {
    const failure = new Error(
      data.error ?? `Request failed (${response.status})`,
    ) as Error & { conflict?: MergeConflict };
    if (data.code === "merge_conflict" && Array.isArray(data.files))
      failure.conflict = data as MergeConflict;
    throw failure;
  }
  return data as T;
}
// Shared by every model picker; listing spawns Pi, so only ask once a model field is used. A failure is retried next time.
let modelList: Promise<ModelList> | undefined;
export function listModels(): Promise<ModelList> {
  const request = (modelList ??= api<ModelList>("/models").catch((err) => ({
    models: [],
    error: String(err),
  })));
  void request.then((result) => {
    if (result.error && modelList === request) modelList = undefined;
  });
  return request;
}
/** "5m", "3h", "2d": the footer only needs a rough age; the exact time is in the tooltip. */
export const ago = (value: string) => {
  const minutes = Math.max(0, (Date.now() - new Date(value).getTime()) / 60000);
  if (minutes < 60) return `${Math.floor(minutes)}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
};
export const date = (value: string) =>
  new Date(value).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

/** What a new card's create sends besides its key. `files` are uploaded to the board first and compared by identity. */
export type DraftFields = {
  title: string;
  body: string;
  priority?: number;
  triage: boolean;
  files?: File[];
};

/** A create's card. `earlier` says a try from before the draft's edits made it, so the edited draft was not sent. */
export type Created = { card: Card; earlier?: true };

const sameDraft = (a: DraftFields, b: DraftFields) =>
  a.title === b.title &&
  a.body === b.body &&
  a.priority === b.priority &&
  a.triage === b.triage &&
  (a.files ?? []).length === (b.files ?? []).length &&
  (a.files ?? []).every((file, index) => file === b.files![index]);

/**
 * Creates one card however often it is tried. A try repeats an unconfirmed earlier try's key only when it sends the
 * same fields to the same board, so a retry after a lost reply gets back the card the first try made instead of a
 * second card (and, with pickup on, a second paid run). When the draft was edited in between, the earlier try is
 * settled first, before any file goes up: the server returns the card it made, or closes its key so a request still
 * on its way makes none. If it made a card, `create` returns that card as `earlier` and sends nothing, so the caller
 * can name it and keep the edited draft; otherwise the edited draft goes out under a new key. Once settling starts,
 * later tries settle again until a reply arrives, even with the original fields back, since the key may be closed.
 * Each file uploads once per board, and again after an earlier card took the uploads.
 */
export class CardDraft {
  private unconfirmed: {
    key: string;
    board: string;
    fields: DraftFields;
    settling?: true;
  } | null = null;
  private staged = new Map<string, WeakMap<File, string>>();
  constructor(
    private stage?: (
      board: string,
      file: File,
      signal?: AbortSignal,
    ) => Promise<Pick<StagedUpload, "id">>,
  ) {}

  async create(
    board: string,
    fields: DraftFields,
    signal?: AbortSignal,
  ): Promise<Created> {
    const sent = this.unconfirmed;
    if (
      sent &&
      (sent.settling || sent.board !== board || !sameDraft(sent.fields, fields))
    ) {
      // Set before the request: if its reply is lost, the server may have closed the key already.
      sent.settling = true;
      const { card } = await api<ResolvedCreate>(
        `/boards/${sent.board}/resolve-create`,
        {
          method: "POST",
          signal,
          body: JSON.stringify({ idempotencyKey: sent.key }),
        },
      );
      this.unconfirmed = null;
      if (card) {
        this.staged.clear();
        return { card, earlier: true };
      }
    }
    const key = this.unconfirmed?.key ?? newIdempotencyKey();
    const { files, ...rest } = fields;
    const staged = this.staged.get(board) ?? new WeakMap<File, string>();
    this.staged.set(board, staged);
    const uploads: string[] = [];
    for (const file of files ?? []) {
      if (!staged.has(file))
        staged.set(file, (await this.stage!(board, file, signal)).id);
      uploads.push(staged.get(file)!);
    }
    this.unconfirmed = { key, board, fields };
    const card = await api<Card>(`/boards/${board}/cards`, {
      method: "POST",
      signal,
      body: JSON.stringify({
        ...rest,
        ...(files && { uploads }),
        origin: "ui",
        idempotencyKey: key,
      }),
    });
    this.unconfirmed = null;
    return { card };
  }
}
