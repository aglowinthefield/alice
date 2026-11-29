// Who may use this server. TOPIARY_TOKEN is one shared secret for one person's clients, not accounts for a team.
// CLIs and apps send it as `Authorization: Bearer <token>`; a browser signs in once and keeps it in a cookie, because
// EventSource and <img> requests cannot carry a header.
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const tokenCookie = "topiary_token";
/** Characters that need no escaping in a Bearer header (RFC 6750 token68) or a cookie value (RFC 6265 cookie-octet). */
export const tokenFormat = /^[A-Za-z0-9._~+/=-]{16,256}$/;

/** Whether only this machine can reach `host`: localhost, 127.0.0.0/8 or ::1. */
export function isLoopback(host: string) {
  const name = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return name === "localhost" || name === "::1" || /^127(\.\d{1,3}){3}$/.test(name);
}

/** Why the server must not start with these settings, or null when it may. */
export function startRefusal(env: NodeJS.ProcessEnv): string | null {
  const host = env.TOPIARY_HOST || "127.0.0.1", token = env.TOPIARY_TOKEN ?? "";
  if (token && !tokenFormat.test(token)) return "TOPIARY_TOKEN must be 16 to 256 characters, each a letter, a digit or one of . _ ~ + / = -. Generate one with: openssl rand -hex 32";
  if (token || isLoopback(host) || env.TOPIARY_ALLOW_NO_TOKEN === "1") return null;
  return [
    `Topiary will not listen on ${host} without TOPIARY_TOKEN.`,
    "Anyone who can reach that address could create cards and start agents that run commands, commit and push as you.",
    "Set TOPIARY_TOKEN to a long random secret (openssl rand -hex 32) and give it to your browser, CLI and apps,",
    "or set TOPIARY_ALLOW_NO_TOKEN=1 if every device that can reach this address is yours.",
  ].join("\n");
}

const digest = (value: string) => createHash("sha256").update(value).digest();
/** Constant-time comparison, so response timing does not reveal how much of a guess was right. */
export const tokenMatches = (given: string | undefined, token: string) => given !== undefined && timingSafeEqual(digest(given), digest(token));

/** The token a request carries, from its Bearer header or the sign-in cookie. */
export function requestToken(req: IncomingMessage): string | undefined {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
  if (bearer) return bearer;
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === tokenCookie) return value.join("=");
  }
  return undefined;
}

/** Whether the browser reached Topiary over HTTPS: directly, or through a proxy such as `tailscale serve` that says so. */
export const httpsRequest = (req: IncomingMessage) =>
  "encrypted" in req.socket || req.headers["x-forwarded-proto"]?.toString().split(",")[0].trim().toLowerCase() === "https";

/**
 * Lax, not Strict, so following a link to the board from elsewhere stays signed in; mutations are still Origin-checked.
 * A cookie issued over HTTPS is Secure, so the browser never sends it over plain HTTP; one issued over HTTP is for a
 * server only reached that way.
 */
export const sessionCookie = (token: string, secure: boolean) => `${tokenCookie}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000${secure ? "; Secure" : ""}`;

/** Where to go after signing in: a path on this server, never another site. */
export const signInTarget = (value: unknown) => typeof value === "string" && /^\/(?![/\\])/.test(value) ? value : "/";

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/**
 * Self-contained, because the UI's own files are behind the token too, and script-free: the form posts the token in
 * the request body, never the URL, and the server redirects to `next`, the page that asked for it.
 */
export const signInPage = (next: string, error?: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Topiary</title>
<style>
:root { color-scheme: light dark; --paper: #F8F8F7; --raised: #FFFFFF; --ink: #151417; --muted: #5D5966; --hairline: #C4C1C9; --pen: #3049B8; --danger: #9D3038; }
@media (prefers-color-scheme: dark) { :root { --paper: #121214; --raised: #1B1B1F; --ink: #EEEDF0; --muted: #A6A3B0; --hairline: #3E3D44; --pen: #8C9BEA; --danger: #CDACAC; } }
body { margin: 0; background: var(--paper); color: var(--ink); font: 14px/1.45 Inter, ui-sans-serif, system-ui, sans-serif; }
main { max-width: 380px; margin: 18vh auto 0; padding: 0 24px; }
h1 { font-size: 22px; font-weight: 600; margin: 0 0 6px; }
p { color: var(--muted); margin: 0 0 20px; }
label { display: block; font-weight: 500; margin-bottom: 6px; }
input { box-sizing: border-box; width: 100%; padding: 8px 10px; font: inherit; color: inherit; background: var(--raised); border: 1px solid var(--hairline); border-radius: 6px; }
input:focus-visible, button:focus-visible { outline: 2px solid var(--pen); outline-offset: 2px; }
button { margin-top: 14px; padding: 7px 16px; font: inherit; font-weight: 500; color: var(--paper); background: var(--ink); border: 0; border-radius: 999px; cursor: pointer; }
#error { color: var(--danger); margin: 12px 0 0; }
</style>
</head>
<body>
<main>
<h1>Sign in to Topiary</h1>
<p>This server needs its token: the TOPIARY_TOKEN value in the server's settings.</p>
<form method="post" action="/api/session">
<input type="hidden" name="next" value="${escapeHtml(signInTarget(next))}">
<label for="token">Token</label>
<input id="token" name="token" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Sign in</button>
${error ? `<p id="error" role="alert">${escapeHtml(error)}</p>\n` : ""}</form>
</main>
</body>
</html>
`;
