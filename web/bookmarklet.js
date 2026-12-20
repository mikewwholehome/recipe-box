// The "Save to Recipe Box" bookmark. It runs on a recipe page the person
// has open, reads the page's schema.org Recipe data, and opens Recipe Box
// with it. Useful for sites that turn away the automatic importer.

// Runs on the recipe page. Kept self-contained: it is turned into a
// javascript: URL, so it cannot use anything outside itself.
function grabRecipe(appUrl) {
  const isRecipe = (d) =>
    [].concat(d["@type"] || []).some((t) => /(^|[/:])Recipe$/i.test(String(t)));
  const find = (d, depth) => {
    if (!d || typeof d !== "object" || depth > 12) return null;
    if (Array.isArray(d)) {
      for (const item of d) {
        const f = find(item, depth + 1);
        if (f) return f;
      }
      return null;
    }
    if (isRecipe(d)) return d;
    for (const key of ["@graph", "mainEntity", "mainEntityOfPage", "itemListElement", "item", "hasPart"]) {
      if (d[key]) {
        const f = find(d[key], depth + 1);
        if (f) return f;
      }
    }
    return null;
  };
  let node = null;
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data = null;
    try {
      data = JSON.parse(s.textContent);
    } catch (e) {
      try {
        data = JSON.parse(s.textContent.replace(/[\u0000-\u001f]+/g, " "));
      } catch (e2) {
        data = null;
      }
    }
    node = find(data, 0);
    if (node) break;
  }
  const keep = [
    "@type", "name", "headline", "description", "image", "recipeYield", "yield", "prepTime", "cookTime",
    "totalTime", "recipeIngredient", "ingredients", "recipeInstructions", "author",
  ];
  const slim = node ? Object.fromEntries(keep.filter((k) => node[k] !== undefined).map((k) => [k, node[k]])) : null;
  const meta = (p) => {
    const el = document.querySelector('meta[property="' + p + '"],meta[name="' + p + '"]');
    return el ? el.content : "";
  };
  const payload = {
    url: location.href,
    node: slim,
    meta: { title: document.title, ogTitle: meta("og:title"), ogImage: meta("og:image"), ogDescription: meta("og:description") },
  };
  location.href = appUrl + "#/import/" + encodeURIComponent(JSON.stringify(payload));
}

export function bookmarkletCode(appUrl) {
  const body = grabRecipe.toString().replace(/\n\s*/g, " ");
  return `javascript:(${body})(${JSON.stringify(appUrl)});void 0`;
}

// Undo what the bookmark put in the address bar.
export function decodeImport(encoded) {
  const data = JSON.parse(decodeURIComponent(encoded));
  if (!data || typeof data !== "object" || typeof data.url !== "string") throw new Error("Bad import data");
  return data;
}
