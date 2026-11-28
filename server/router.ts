import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

/**
 * A response with this status and `{ error: message }`. A request that failed a schema also carries Zod's issues,
 * which the response lists.
 */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly issues?: z.core.$ZodIssue[]) { super(message); }
}

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
/**
 * When a route reads its body: `always` needs JSON; `ifPresent` reads an empty request as {} (for actions whose
 * fields are all optional); `ifJson` reads {} unless the Content-Type is JSON, whatever was sent.
 */
export type BodyWhen = "always" | "ifPresent" | "ifJson";
/** The `:name` segments of a path pattern. */
type ParamNames<P extends string> = P extends `${string}:${infer Name}/${infer Rest}` ? Name | ParamNames<`/${Rest}`> : P extends `${string}:${infer Name}` ? Name : never;
type ParamShape<P extends string> = Partial<Record<ParamNames<P>, z.ZodType<unknown, string>>>;
type Params<P extends string, S> = { [K in ParamNames<P>]: K extends keyof S ? S[K] extends z.ZodType ? z.output<S[K]> : string : string };

export interface Context<P, B, C extends Record<string, z.ZodType>> {
  req: IncomingMessage;
  res: ServerResponse;
  params: P;
  query: URLSearchParams;
  /** Reads the JSON body and checks it against the route's schema. Handlers call it after their lookups, so a missing board still answers 404. */
  body(): Promise<B>;
  /** Checks a value against one of the route's deferred schemas, for a rule that applies only after a lookup. */
  check<K extends keyof C>(name: K, value: unknown): z.output<C[K]>;
}

export interface Route {
  method: Method;
  path: string;
  params: z.ZodObject;
  /** The request body, when the route reads one. */
  body?: z.ZodType;
  bodyWhen: BodyWhen;
  /** Schemas a handler applies after its lookups: a GitHub board's pull request fields, say, or a new card's dependencies. */
  checks: Record<string, z.ZodType>;
  /** While this returns a message, the route answers 404 with it and its handler never runs. */
  disabled?: () => string | undefined;
  pattern: RegExp;
  names: string[];
  handle(context: Context<Record<string, unknown>, unknown, Record<string, z.ZodType>>): unknown;
}

/** A path segment named by `:name` is an ID unless the route's params schema says otherwise. */
const id = z.string().regex(/^[\w-]+$/);

/**
 * Declares one API route: its method, its path (`:name` marks a parameter), the schemas for its parameters, body and
 * deferred checks, and its handler. A parameter that fails its schema means the path does not match, as with a regex route.
 */
export function route<P extends string, S extends ParamShape<P> = {}, B extends z.ZodType = z.ZodNever, C extends Record<string, z.ZodType> = {}>(
  method: Method, path: P,
  schema: { params?: S; body?: B; bodyWhen?: BodyWhen; checks?: C; disabled?: () => string | undefined },
  handle: (context: Context<Params<P, S>, z.output<B>, C>) => unknown,
): Route {
  if (!/^\/[\w/:-]*$/.test(path)) throw new Error(`Route path has characters a pattern cannot hold: ${path}`);
  const names: string[] = [];
  const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, name: string) => { names.push(name); return "([^/]+)"; })}$`);
  const shape = Object.fromEntries(names.map(name => [name, (schema.params as Record<string, z.ZodType> | undefined)?.[name] ?? id]));
  return { method, path, params: z.object(shape), body: schema.body, bodyWhen: schema.bodyWhen ?? "always", checks: schema.checks ?? {}, disabled: schema.disabled, pattern, names, handle: handle as Route["handle"] };
}

/** Checks the table once at startup: two routes with one method and path would leave the second unreachable. */
export function routeTable(routes: Route[]): Route[] {
  const seen = new Set<string>();
  for (const item of routes) {
    const key = `${item.method} ${item.path.replace(/:\w+/g, ":")}`;
    if (seen.has(key)) throw new Error(`Route declared twice: ${item.method} ${item.path}`);
    seen.add(key);
  }
  return routes;
}

/** The first route whose method, path and parameter schema all match, with its parsed parameters. */
export function matchRoute(routes: Route[], method: string | undefined, path: string): { route: Route; params: Record<string, unknown> } | undefined {
  for (const item of routes) {
    if (item.method !== method) continue;
    const match = item.pattern.exec(path);
    if (!match) continue;
    const parsed = item.params.safeParse(Object.fromEntries(item.names.map((name, index) => [name, match[index + 1]])));
    if (parsed.success) return { route: item, params: parsed.data };
  }
  return undefined;
}

/** Checks request input against a schema; a failure answers 400 with the first issue's message and every issue. */
function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid request", parsed.error.issues);
  return parsed.data;
}

/** Runs a matched route, or answers its 404 while it is disabled. */
export function runRoute(matched: { route: Route; params: Record<string, unknown> }, req: IncomingMessage, res: ServerResponse): unknown {
  const { route: item, params } = matched;
  const off = item.disabled?.();
  if (off) throw new HttpError(404, off);
  const body = async () => {
    if (!item.body) throw new Error(`${item.method} ${item.path} declares no body`);
    return parse(item.body, await readBody(req, item.bodyWhen));
  };
  const check = (name: string, value: unknown) => {
    if (!item.checks[name]) throw new Error(`${item.method} ${item.path} declares no check named ${name}`);
    return parse(item.checks[name], value);
  };
  return item.handle({ req, res, params, query: new URL(req.url ?? "/", "http://localhost").searchParams, body, check });
}

async function readBody(req: IncomingMessage, when: BodyWhen): Promise<unknown> {
  const isJson = !!req.headers["content-type"]?.startsWith("application/json");
  if (when === "ifJson" && !isJson) return {};
  if (when === "always" && !isJson) throw new Error("Expected JSON");
  let text = "";
  for await (const chunk of req) { text += chunk; if (text.length > 32_000) throw new Error("Request too large"); }
  if (when === "ifPresent") {
    if (!text.trim()) return {};
    if (!isJson) throw new Error("Expected JSON");
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
    return value;
  }
  // An empty JSON body reads as {}; anything else, whitespace included, must parse.
  return JSON.parse(text || "{}");
}
