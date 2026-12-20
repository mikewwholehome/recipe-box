// Supabase Edge Function: import-recipe
//
// POST { "url": "https://..." }  ->  { recipe: {...}, warnings: [...] }
//
// Fetches a recipe page and reads the schema.org Recipe data that most
// recipe sites embed for Google (JSON-LD). Falls back to the page's title
// and image when there is none, so the person can fill in the rest.
//
// This file is plain JavaScript-compatible TypeScript so the parser can be
// unit-tested with Node as well as run by Deno on Supabase.

const MAX_BYTES = 4 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// ------------------------------------------------------------------ parsing

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–",
  mdash: "—", hellip: "…", deg: "°", frac12: "½", frac14: "¼", frac34: "¾",
  frac13: "⅓", frac23: "⅔", frac18: "⅛", rsquo: "’", lsquo: "‘", rdquo: "”",
  ldquo: "“", times: "×", eacute: "é", egrave: "è", ntilde: "ñ", reg: "®",
  trade: "™", copy: "©", frasl: "⁄", middot: "·", bull: "•",
};

export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, code) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X"
        ? parseInt(code.slice(2), 16)
        : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    }
    const named = NAMED_ENTITIES[code.toLowerCase()];
    return named === undefined ? match : named;
  });
}

// Turn possibly-HTML text into clean plain text.
export function cleanText(value) {
  if (value === null || value === undefined) return "";
  let text = String(value);
  text = text.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|li|div)>/gi, "\n");
  text = text.replace(/<[^>]*>/g, "");
  // Some sites double-encode (&amp;frac12;), so decode twice.
  text = decodeEntities(decodeEntities(text));
  text = text.replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n");
  return text.trim();
}

function oneLine(value) {
  return cleanText(value).replace(/\s*\n\s*/g, " ");
}

function asArray(value) {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function hasType(node, type) {
  if (!node || typeof node !== "object") return false;
  return asArray(node["@type"]).some(
    (t) => typeof t === "string" && t.replace(/^.*[/:]/, "").toLowerCase() === type.toLowerCase(),
  );
}

// Pull every JSON-LD block out of the page.
export function extractJsonLd(html) {
  const blocks = [];
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    let raw = m[1].trim();
    raw = raw.replace(/^<!--/, "").replace(/-->$/, "").replace(/^\s*\/\/\s*<!\[CDATA\[/, "")
      .replace(/\/\/\s*\]\]>\s*$/, "").trim();
    if (!raw) continue;
    try {
      blocks.push(JSON.parse(raw));
    } catch {
      // Some sites put raw newlines/tabs inside strings, which JSON forbids.
      try {
        blocks.push(JSON.parse(raw.replace(/[\u0000-\u001f]+/g, " ")));
      } catch {
        // Unreadable block; skip it.
      }
    }
  }
  return blocks;
}

// Depth-first search for the first node typed Recipe.
export function findRecipeNode(data, depth = 0) {
  if (!data || typeof data !== "object" || depth > 12) return null;
  if (Array.isArray(data)) {
    for (const item of data) {
      const found = findRecipeNode(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (hasType(data, "Recipe")) return data;
  for (const key of ["@graph", "mainEntity", "mainEntityOfPage", "itemListElement", "item", "hasPart"]) {
    if (data[key]) {
      const found = findRecipeNode(data[key], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

// "PT1H15M" -> "1 hr 15 min"
export function formatDuration(value) {
  if (!value) return "";
  const text = String(value).trim();
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i
    .exec(text);
  if (!m) return oneLine(text);
  let minutes = (parseFloat(m[1] || "0") * 24 * 60) + (parseFloat(m[2] || "0") * 60) +
    parseFloat(m[3] || "0") + (parseFloat(m[4] || "0") / 60);
  minutes = Math.round(minutes);
  if (minutes <= 0) return "";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  const parts = [];
  if (days) parts.push(`${days} day${days > 1 ? "s" : ""}`);
  if (hours) parts.push(`${hours} hr`);
  if (mins) parts.push(`${mins} min`);
  return parts.join(" ");
}

function pickImage(value) {
  for (const item of asArray(value)) {
    if (typeof item === "string" && item.trim()) return item.trim();
    if (item && typeof item === "object") {
      const url = item.url || item.contentUrl || item["@id"];
      if (typeof url === "string" && url.trim() && !url.startsWith("#")) return url.trim();
    }
  }
  return "";
}

function pickYield(value) {
  const items = asArray(value).map((v) => oneLine(v)).filter(Boolean);
  if (!items.length) return "";
  // Prefer the most descriptive one ("4 servings" over "4").
  const descriptive = items.find((v) => /[a-z]/i.test(v));
  return descriptive || items[0];
}

function pickAuthor(value) {
  for (const item of asArray(value)) {
    if (typeof item === "string") return oneLine(item);
    if (item && typeof item === "object" && item.name) return oneLine(item.name);
  }
  return "";
}

// Lines that are just a list label rather than a real step.
function splitTextBlock(text) {
  return cleanText(text)
    .split(/\n+/)
    .map((line) => line.replace(/^\s*(?:step\s*)?\d+[.)]\s+/i, "").trim())
    .filter(Boolean);
}

// recipeInstructions can be a string, a list of strings, HowToStep objects,
// or HowToSection objects that contain steps. Sections become "# Heading".
export function normalizeInstructions(value, depth = 0) {
  const out = [];
  if (depth > 6) return out;
  for (const item of asArray(value)) {
    if (item === null || item === undefined) continue;
    if (typeof item === "string") {
      out.push(...splitTextBlock(item));
    } else if (typeof item === "object") {
      if (hasType(item, "HowToSection") || (item.itemListElement && !item.text)) {
        const name = oneLine(item.name);
        if (name) out.push(`# ${name}`);
        out.push(...normalizeInstructions(item.itemListElement, depth + 1));
      } else {
        const text = item.text || item.name || item.description || "";
        out.push(...splitTextBlock(text));
      }
    }
  }
  return out;
}

export function normalizeIngredients(value) {
  return asArray(value)
    .flatMap((item) => (typeof item === "string" ? item.split(/\n+/) : [item && item.name ? item.name : ""]))
    .map((item) => oneLine(item))
    .filter(Boolean);
}

function metaContent(html, key) {
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*content=["']([^"']*)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${key}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m) return oneLine(m[1]);
  }
  return "";
}

function resolveUrl(maybeRelative, base) {
  if (!maybeRelative) return "";
  try {
    return new URL(maybeRelative, base).toString();
  } catch {
    return "";
  }
}

// Main entry point: page HTML in, recipe object out.
export function parseRecipeFromHtml(html, sourceUrl) {
  const warnings = [];
  let node = null;
  for (const block of extractJsonLd(html)) {
    node = findRecipeNode(block);
    if (node) break;
  }

  if (!node) {
    const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    warnings.push(
      "This page doesn't include standard recipe data, so only the title and photo were filled in. " +
        "Paste the ingredients and steps in yourself.",
    );
    return {
      found: false,
      warnings,
      recipe: {
        title: metaContent(html, "og:title") || (titleTag ? oneLine(titleTag[1]) : ""),
        description: metaContent(html, "og:description") || metaContent(html, "description"),
        image_url: resolveUrl(metaContent(html, "og:image"), sourceUrl),
        source_url: sourceUrl,
        servings: "",
        prep_time: "",
        cook_time: "",
        total_time: "",
        ingredients: [],
        instructions: [],
        notes: "",
      },
    };
  }

  const ingredients = normalizeIngredients(node.recipeIngredient || node.ingredients);
  const instructions = normalizeInstructions(node.recipeInstructions);
  if (!ingredients.length) warnings.push("No ingredients were found on the page.");
  if (!instructions.length) warnings.push("No instructions were found on the page.");

  const author = pickAuthor(node.author);
  return {
    found: true,
    warnings,
    recipe: {
      title: oneLine(node.name || node.headline) || metaContent(html, "og:title"),
      description: cleanText(node.description),
      image_url: resolveUrl(pickImage(node.image) || metaContent(html, "og:image"), sourceUrl),
      source_url: sourceUrl,
      servings: pickYield(node.recipeYield || node.yield),
      prep_time: formatDuration(node.prepTime),
      cook_time: formatDuration(node.cookTime),
      total_time: formatDuration(node.totalTime),
      ingredients,
      instructions,
      notes: author ? `Recipe by ${author}` : "",
    },
  };
}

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
          ? "That site blocked the import. You can still add the recipe by hand."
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

export async function handleRequest(req) {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  let url;
  try {
    const body = await req.json();
    url = new URL(String(body.url || "").trim()).toString();
  } catch {
    return json({ error: "Paste a full link that starts with https://" }, 400);
  }

  try {
    const { html, finalUrl } = await fetchPage(url);
    const result = parseRecipeFromHtml(html, finalUrl);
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
