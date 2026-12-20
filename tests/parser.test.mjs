// Run with: node --test tests/*.test.mjs
import {
  normalizeInstructions,
  parseRecipeFromHtml,
  recipeFromNode,
} from "../web/recipe-parser.js";
import { isBlockedHost } from "../supabase/functions/import-recipe/index.ts";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";

const page = (jsonld, extra = "") =>
  `<!doctype html><html><head><title>Page title</title>${extra}
   <script type="application/ld+json">${typeof jsonld === "string" ? jsonld : JSON.stringify(jsonld)}</script>
   </head><body></body></html>`;

test("reads a Yoast-style @graph recipe, keeping only ingredients and steps", () => {
  const html = page({
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", name: "Blog" },
      { "@type": ["Article"], headline: "Post" },
      {
        "@type": "Recipe",
        name: "Mom&#39;s Chili",
        description: "A family favorite",
        image: ["https://ex.com/a.jpg"],
        video: { "@type": "VideoObject", contentUrl: "https://ex.com/v.mp4" },
        recipeYield: ["6", "6 servings"],
        totalTime: "PT1H15M",
        recipeIngredient: ["1 &frac12; lb ground beef", "2 cans <b>beans</b>", ""],
        recipeInstructions: [
          {
            "@type": "HowToSection",
            name: "Chili",
            itemListElement: [
              { "@type": "HowToStep", text: "Brown the beef." },
              { "@type": "HowToStep", text: "Add beans &amp; simmer." },
            ],
          },
          { "@type": "HowToSection", name: "Cornbread", itemListElement: [{ "@type": "HowToStep", text: "Bake." }] },
        ],
      },
    ],
  });
  const { found, recipe, warnings } = parseRecipeFromHtml(html, "https://ex.com/chili");
  assert.equal(found, true);
  assert.deepEqual(warnings, []);
  assert.deepEqual(recipe.ingredients, ["1 ½ lb ground beef", "2 cans beans"]);
  assert.deepEqual(recipe.instructions, ["# Chili", "Brown the beef.", "Add beans & simmer.", "# Cornbread", "Bake."]);
  assert.equal(recipe.source_url, "https://ex.com/chili");
  for (const field of ["title", "description", "image_url", "servings", "total_time", "notes"]) {
    assert.equal(recipe[field], "", field);
  }
});

test("handles a plain-string instruction block", () => {
  const html = page([
    { "@type": "Organization", name: "X" },
    { "@type": "Recipe", name: "Toast", recipeIngredient: "bread\nbutter", recipeInstructions: "1. Toast the bread.<br>2. Butter it." },
  ]);
  const { recipe } = parseRecipeFromHtml(html, "https://ex.com/r/toast");
  assert.deepEqual(recipe.ingredients, ["bread", "butter"]);
  assert.deepEqual(recipe.instructions, ["Toast the bread.", "Butter it."]);
});

test("tolerates raw newlines inside JSON strings", () => {
  const raw = '{"@type":"Recipe","name":"Soup","recipeIngredient":["water"],"recipeInstructions":"Boil\n\tit."}';
  const { found, recipe } = parseRecipeFromHtml(page(raw), "https://ex.com/");
  assert.equal(found, true);
  assert.deepEqual(recipe.instructions, ["Boil it."]);
});

test("finds a recipe under mainEntity", () => {
  const html = page({ "@type": "WebPage", mainEntity: { "@type": "Recipe", recipeIngredient: ["a"], recipeInstructions: ["b"] } });
  assert.deepEqual(parseRecipeFromHtml(html, "https://ex.com/").recipe.ingredients, ["a"]);
});

test("warns when there is no recipe data and fills nothing in", () => {
  const html = page({ "@type": "WebSite", name: "x" }, '<meta property="og:title" content="Grandma Pie">');
  const { found, recipe, warnings } = parseRecipeFromHtml(html, "https://ex.com/pie");
  assert.equal(found, false);
  assert.equal(recipe.title, "");
  assert.deepEqual(recipe.ingredients, []);
  assert.equal(warnings.length, 1);
});

test("strips step numbers from HowToStep names", () => {
  assert.deepEqual(normalizeInstructions([{ "@type": "HowToStep", name: "Step 1. Mix" }]), ["Mix"]);
});

test("builds a recipe from what the bookmark sends", () => {
  const { found, recipe } = recipeFromNode(
    { recipeIngredient: ["flour"], recipeInstructions: [{ text: "Bake." }] },
    "https://ex.com/pie",
  );
  assert.equal(found, true);
  assert.deepEqual(recipe.ingredients, ["flour"]);
  assert.deepEqual(recipe.instructions, ["Bake."]);
  assert.equal(recipe.image_url, "");
});

test("blocks private network hosts", () => {
  for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "192.168.0.5", "169.254.169.254", "[::1]", "172.20.0.1"]) {
    assert.equal(isBlockedHost(h), true, h);
  }
  for (const h of ["www.allrecipes.com", "8.8.8.8", "172.32.0.1"]) {
    assert.equal(isBlockedHost(h), false, h);
  }
});

test("the Edge Function's parser copy matches the website's", () => {
  const a = readFileSync(new URL("../web/recipe-parser.js", import.meta.url), "utf8");
  const b = readFileSync(new URL("../supabase/functions/import-recipe/recipe-parser.js", import.meta.url), "utf8");
  assert.equal(a, b, "run scripts/sync-parser.sh");
});

test("accepts only reasonable step lists for cleanup", async () => {
  const { validSteps } = await import("../supabase/functions/import-recipe/index.ts");
  assert.deepEqual(validSteps([" Mix. ", "", "Bake."]), ["Mix.", "Bake."]);
  assert.equal(validSteps("Mix."), null);
  assert.equal(validSteps([1, 2]), null);
  assert.equal(validSteps(Array(201).fill("x")), null);
  assert.equal(validSteps(["x".repeat(20001)]), null);
});

test("only signed-in people may use the importer", async () => {
  const { isSignedInUser } = await import("../supabase/functions/import-recipe/index.ts");
  const tok = (payload) => "x." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".y";
  const req = (t) => new Request("https://x/", { method: "POST", headers: { authorization: `Bearer ${t}` } });
  assert.equal(isSignedInUser(req(tok({ role: "authenticated", sub: "u1" }))), true);
  assert.equal(isSignedInUser(req(tok({ role: "anon" }))), false);
  assert.equal(isSignedInUser(req("sb_publishable_abc")), false);
});
