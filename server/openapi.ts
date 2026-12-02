// Writes docs/openapi.json, the API contract for other clients and for a backend in another language, from
// server/contract.ts. `npm run openapi` regenerates it; the build runs this with --check, which fails when the
// checked-in file differs from what the contract produces.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { api, pathId, type Endpoint, type Media } from "./contract.js";
import { MAX_ATTACHMENT_BYTES } from "./attachments.js";
import { maxBodyText } from "./router.js";
import { mediaType } from "./schemas.js";
import { apiError } from "../shared/api.js";

type JsonSchema = Record<string, unknown>;
const root = join(import.meta.dirname, "..");
const target = join(root, "docs", "openapi.json");
const components: Record<string, JsonSchema> = {};

/**
 * One schema as JSON Schema. Schemas named with `.meta({ id })` (Card, Run, Board and so on) move to
 * components.schemas, and every use refers to them there. Requests are described as the client sends them, responses
 * as the server sends them.
 */
function jsonSchema(schema: z.ZodType, io: "input" | "output"): JsonSchema {
  // A body checked as a whole before its fields (board settings) is described by the object it must then match.
  const def = schema._zod.def;
  if (
    io === "input" &&
    def.type === "pipe" &&
    (def as z.core.$ZodPipeDef).in._zod.def.type === "unknown"
  )
    return jsonSchema((def as z.core.$ZodPipeDef).out as z.ZodType, io);
  const {
    $schema: _,
    $defs,
    ...converted
  } = z.toJSONSchema(schema, {
    io,
    unrepresentable: "any",
    override,
  }) as JsonSchema & {
    $defs?: Record<string, JsonSchema>;
  };
  for (const [name, definition] of Object.entries($defs ?? {})) {
    const named = refs(definition);
    if (
      components[name] &&
      JSON.stringify(components[name]) !== JSON.stringify(named)
    )
      throw new Error(`Schema ${name} converts two ways`);
    components[name] = named;
  }
  return refs(converted);
}
/** Zod's names for startsWith, endsWith and includes are no JSON Schema formats; the pattern it writes beside them carries the rule. */
function override({ jsonSchema }: { jsonSchema: JsonSchema }) {
  if (
    ["starts_with", "ends_with", "includes"].includes(
      jsonSchema.format as string,
    )
  )
    delete jsonSchema.format;
}
const refs = (value: JsonSchema): JsonSchema =>
  JSON.parse(
    JSON.stringify(value).replaceAll('"#/$defs/', '"#/components/schemas/'),
  );

const described: Record<number, string> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
};
const isMedia = (value: z.ZodType | Media): value is Media => "media" in value;
function response(status: number, value: z.ZodType | Media) {
  if (!isMedia(value))
    return {
      description: described[status],
      content: { "application/json": { schema: jsonSchema(value, "output") } },
    };
  // OpenAPI 3.1 has no schema for a stream's items, so each event's data is described beside it. Text is a string;
  // other bytes take no schema, as OpenAPI 3.1 describes binary content.
  const content = (media: string) =>
    value.events
      ? {
          schema: {
            type: "string",
            description:
              "Server-sent events. Each `data:` line holds one JSON object matching x-event-data.",
          },
          "x-event-data": jsonSchema(value.events, "output"),
        }
      : media.startsWith("text/")
        ? { schema: { type: "string" } }
        : {};
  return {
    description: value.description ?? described[status],
    content: Object.fromEntries(
      value.media.map((media) => [media, content(media)]),
    ),
  };
}

function operation(key: string, endpoint: Endpoint) {
  const path = key.slice(key.indexOf(" ") + 1);
  const parameters: JsonSchema[] = [...path.matchAll(/:(\w+)/g)].map(
    ([, name]) => ({
      name,
      in: "path",
      required: true,
      schema: jsonSchema(endpoint.params?.[name] ?? pathId, "input"),
    }),
  );
  for (const [name, schema] of Object.entries(endpoint.query ?? {})) {
    const { description, ...shape } = jsonSchema(schema, "input");
    parameters.push({
      name,
      in: "query",
      required: !schema.safeParse(undefined).success,
      ...(description ? { description } : {}),
      schema: shape,
    });
  }
  const requestBody = endpoint.upload
    ? {
        required: true,
        description: `The file's bytes, at most ${MAX_ATTACHMENT_BYTES / 1024 ** 3} GiB, sent with the file's own media type as Content-Type (image/png, application/pdf and so on). The server drops any parameters after a semicolon, lower-cases the rest and needs it to match ${mediaType.source}. Without one the file is stored as application/octet-stream.`,
        content: { "*/*": {} },
      }
    : endpoint.body && {
        required: (endpoint.bodyWhen ?? "always") === "always",
        content: {
          "application/json": {
            schema: jsonSchema(endpoint.request ?? endpoint.body, "input"),
          },
        },
      };
  const responses = Object.fromEntries(
    Object.entries(endpoint.responses).map(([status, value]) => [
      status,
      response(Number(status), value),
    ]),
  );
  return {
    ...(parameters.length ? { parameters } : {}),
    ...(requestBody ? { requestBody } : {}),
    responses: {
      ...responses,
      default: {
        description: "Error",
        content: {
          "application/json": { schema: jsonSchema(apiError, "output") },
        },
      },
    },
  };
}

const paths: Record<string, Record<string, unknown>> = {};
for (const [key, endpoint] of Object.entries(api) as [string, Endpoint][]) {
  const [method, path] = key.split(" ");
  (paths[path.replace(/:(\w+)/g, "{$1}")] ??= {})[method.toLowerCase()] =
    operation(key, endpoint);
}
const version = (
  JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    version: string;
  }
).version;
const document = {
  openapi: "3.1.0",
  info: {
    title: "Topiary API",
    version,
    description: `The HTTP API of a Topiary server. Generated from server/contract.ts by npm run openapi; do not edit. String lengths count Unicode code points, as JSON Schema does, except where a field says it counts UTF-16 code units. A JSON request body is at most ${maxBodyText.toLocaleString("en-US")} UTF-16 code units of text. The server decodes each incoming chunk separately: a UTF-8 character split across chunks can become replacement characters and put the body over the limit.`,
  },
  servers: [{ url: "http://127.0.0.1:4317" }],
  paths,
  components: {
    schemas: Object.fromEntries(
      Object.entries(components).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    ),
  },
};
const text = `${JSON.stringify(document, null, 2)}\n`;

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(target, "utf8").replaceAll("\r\n", "\n");
  } catch {
    /* missing reads as stale */
  }
  if (current !== text) {
    console.error(
      "docs/openapi.json is out of date with server/contract.ts. Run npm run openapi and commit the result.",
    );
    process.exit(1);
  }
} else writeFileSync(target, text);
