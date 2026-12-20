// Reads schema.org Recipe data (the JSON-LD that recipe sites publish for
// search engines) and turns it into a Recipe Box recipe.
//
// This file is shared: the website uses it for the "Save to Recipe Box"
// bookmark, and a copy is deployed with the import-recipe Edge Function.
// Edit web/recipe-parser.js, then run scripts/sync-parser.sh.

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

// Build a recipe from a schema.org Recipe node. `meta` holds the page's
// Open Graph tags and title, used when the node lacks a field.
export function recipeFromNode(node, sourceUrl, meta = {}) {
  const warnings = [];
  if (!node || typeof node !== "object") {
    warnings.push(
      "This page doesn't include standard recipe data, so only the title and photo were filled in. " +
        "Paste the ingredients and steps in yourself.",
    );
    return {
      found: false,
      warnings,
      recipe: {
        title: oneLine(meta.ogTitle || meta.title || ""),
        description: oneLine(meta.ogDescription || ""),
        image_url: resolveUrl(meta.ogImage || "", sourceUrl),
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
      title: oneLine(node.name || node.headline) || oneLine(meta.ogTitle || meta.title || ""),
      description: cleanText(node.description),
      image_url: resolveUrl(pickImage(node.image) || meta.ogImage || "", sourceUrl),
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

// Page HTML in, recipe out.
export function parseRecipeFromHtml(html, sourceUrl) {
  let node = null;
  for (const block of extractJsonLd(html)) {
    node = findRecipeNode(block);
    if (node) break;
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return recipeFromNode(node, sourceUrl, {
    title: titleTag ? titleTag[1] : "",
    ogTitle: metaContent(html, "og:title"),
    ogImage: metaContent(html, "og:image"),
    ogDescription: metaContent(html, "og:description") || metaContent(html, "description"),
  });
}
