// Supabase Edge Function: import-recipe
//
// POST { "url": "https://..." }     ->  { recipe: {...}, warnings: [...] }
// POST { "instructions": [...] }     ->  { instructions: [...], cleaned }
//
// Fetches a recipe page and reads the schema.org Recipe data that most
// recipe sites embed for Google (JSON-LD). Only the ingredients and
// instructions are returned. When the ANTHROPIC_API_KEY secret is set, the
// steps are rewritten into plain directions (see clean-steps.ts).
//
// The parsing itself lives in recipe-parser.js (a copy of
// web/recipe-parser.js). This file is plain JavaScript-compatible
// TypeScript so it can be unit-tested with Node as well as run by Deno.

import { parseRecipeFromHtml } from "./recipe-parser.js";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_STEPS = 200;
const MAX_STEP_CHARS = 20000;
const FETCH_TIMEOUT_MS = 15000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// ----------------------------------------------------------------- fetching

// Refuse addresses that point inside a private network.
export function isBlockedHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
      a >= 224;
  }
  if (host.includes(":")) {
    return host === "::1" || host === "::" || host.startsWith("fc") || host.startsWith("fd") ||
      host.startsWith("fe80") || host.startsWith("::ffff:");
  }
  return false;
}

async function readLimited(response) {
  const reader = response.body && response.body.getReader();
  if (!reader) return await response.text();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(Math.min(total, MAX_BYTES));
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk.subarray(0, all.length - offset), offset);
    offset += chunk.length;
    if (offset >= all.length) break;
  }
  return new TextDecoder("utf-8").decode(all);
}

async function fetchPage(url) {
  let current = url;
  // Follow redirects by hand so every hop is checked against the block list.
  for (let hop = 0; hop < 6; hop++) {
    const parsed = new URL(current);
    if (!/^https?:$/.test(parsed.protocol) || isBlockedHost(parsed.hostname)) {
      throw new UserError("That link can't be opened.");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let response;
    try {
      response = await fetch(current, {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36",
          "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
    } catch (err) {
      throw new UserError(
        err && err.name === "AbortError" ? "The recipe site took too long to answer." : "Couldn't reach that site.",
      );
    } finally {
      clearTimeout(timer);
    }
    if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
      current = new URL(response.headers.get("location"), current).toString();
      continue;
    }
    if (!response.ok) {
      throw new UserError(
        response.status === 403 || response.status === 429
          ? "That site doesn't allow automatic imports. Open the recipe and use the Save to Recipe Box bookmark instead."
          : `The site answered with an error (${response.status}).`,
      );
    }
    return { html: await readLimited(response), finalUrl: current };
  }
  throw new UserError("That link redirects too many times.");
}

class UserError extends Error {}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function cleanupEnabled() {
  return typeof Deno !== "undefined" && Boolean(Deno.env.get("ANTHROPIC_API_KEY"));
}

// Rewrite steps with Claude when it's set up. Any failure keeps the
// original steps, so an import never fails because of the cleanup.
async function maybeCleanSteps(steps) {
  if (!cleanupEnabled() || !steps.length) return { steps, cleaned: false };
  try {
    const { cleanSteps } = await import("./clean-steps.ts");
    const cleaned = await cleanSteps(steps);
    return { steps: cleaned, cleaned: cleaned !== steps };
  } catch (err) {
    console.error("Step cleanup failed", err);
    return { steps, cleaned: false };
  }
}

export function validSteps(value) {
  if (!Array.isArray(value) || value.length > MAX_STEPS) return null;
  if (!value.every((s) => typeof s === "string")) return null;
  const steps = value.map((s) => s.trim()).filter(Boolean);
  return steps.join("\n").length <= MAX_STEP_CHARS ? steps : null;
}

// Supabase has already checked the token's signature (verify_jwt). The
// public anon key is also a valid token, so make sure a person is signed in
// and approved; this keeps strangers from spending the Claude credits.
export function isSignedInUser(req) {
  const auth = req.headers.get("authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const part = token.split(".")[1];
  if (!part) return false;
  try {
    const payload = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    return payload.role === "authenticated" && typeof payload.sub === "string";
  } catch {
    return false;
  }
}

// Ask the database whether this person's account has been approved.
// Fails closed: any error means "not approved".
async function isApprovedUser(req) {
  const base = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_ANON_KEY") || req.headers.get("apikey");
  if (!base || !key) return false;
  try {
    const res = await fetch(`${base}/rest/v1/rpc/is_approved`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: req.headers.get("authorization") || "",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    return res.ok && (await res.json()) === true;
  } catch {
    return false;
  }
}

export async function handleRequest(req) {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  if (!isSignedInUser(req)) return json({ error: "Sign in first" }, 401);
  if (!(await isApprovedUser(req))) return json({ error: "Your account is waiting for approval." }, 403);

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Bad request" }, 400);
  }

  // Steps that the bookmark already read from the page.
  if (body && body.instructions !== undefined) {
    const steps = validSteps(body.instructions);
    if (!steps) return json({ error: "Too many or invalid steps" }, 400);
    const result = await maybeCleanSteps(steps);
    return json({ instructions: result.steps, cleaned: result.cleaned });
  }

  let url;
  try {
    url = new URL(String((body && body.url) || "").trim()).toString();
  } catch {
    return json({ error: "Paste a full link that starts with https://" }, 400);
  }

  try {
    const { html, finalUrl } = await fetchPage(url);
    const result = parseRecipeFromHtml(html, finalUrl);
    const steps = validSteps(result.recipe.instructions);
    if (steps) {
      const cleaned = await maybeCleanSteps(steps);
      result.recipe.instructions = cleaned.steps;
    }
    return json({ recipe: result.recipe, found: result.found, warnings: result.warnings });
  } catch (err) {
    if (err instanceof UserError) return json({ error: err.message }, 422);
    console.error(err);
    return json({ error: "Something went wrong reading that page." }, 500);
  }
}

// Supabase checks the caller's sign-in token before this runs (verify_jwt).
if (typeof Deno !== "undefined" && typeof Deno.serve === "function") {
  Deno.serve(handleRequest);
}
