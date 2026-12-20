// Run with: node --test tests/*.test.mjs
import {
  formatDuration,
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

test("reads a Yoast-style @graph recipe", () => {
  const html = page({
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", name: "Blog" },
      { "@type": ["Article"], headline: "Post" },
      {
        "@type": "Recipe",
        name: "Mom&#39;s Chili &amp; Cornbread",
        image: ["https://ex.com/a.jpg", "https://ex.com/b.jpg"],
        recipeYield: ["6", "6 servings"],
        prepTime: "PT15M",
        cookTime: "PT1H",
        totalTime: "PT1H15M",
        author: { "@type": "Person", name: "Jane" },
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
  assert.equal(recipe.title, "Mom's Chili & Cornbread");
  assert.equal(recipe.image_url, "https://ex.com/a.jpg");
  assert.equal(recipe.servings, "6 servings");
  assert.equal(recipe.prep_time, "15 min");
  assert.equal(recipe.cook_time, "1 hr");
  assert.equal(recipe.total_time, "1 hr 15 min");
  assert.deepEqual(recipe.ingredients, ["1 ½ lb ground beef", "2 cans beans"]);
  assert.deepEqual(recipe.instructions, ["# Chili", "Brown the beef.", "Add beans & simmer.", "# Cornbread", "Bake."]);
  assert.equal(recipe.notes, "Recipe by Jane");
});

test("handles a plain-string instruction block and ImageObject", () => {
  const html = page([
    { "@type": "Organization", name: "X" },
    {
      "@type": "Recipe",
      name: "Toast",
      image: { "@type": "ImageObject", url: "/img/toast.jpg" },
      recipeYield: 2,
      recipeIngredient: "bread\nbutter",
      recipeInstructions: "1. Toast the bread.<br>2. Butter it.",
    },
  ]);
  const { recipe } = parseRecipeFromHtml(html, "https://ex.com/r/toast");
  assert.equal(recipe.image_url, "https://ex.com/img/toast.jpg");
  assert.equal(recipe.servings, "2");
  assert.deepEqual(recipe.ingredients, ["bread", "butter"]);
  assert.deepEqual(recipe.instructions, ["Toast the bread.", "Butter it."]);
});

test("tolerates raw newlines inside JSON strings", () => {
  const raw = '{"@type":"Recipe","name":"Soup","recipeIngredient":["water"],"recipeInstructions":"Boil\n\tit."}';
  const { found, recipe } = parseRecipeFromHtml(page(raw), "https://ex.com/");
  assert.equal(found, true);
  assert.equal(recipe.title, "Soup");
  assert.deepEqual(recipe.instructions, ["Boil it."]);
});

test("finds a recipe under mainEntity", () => {
  const html = page({ "@type": "WebPage", mainEntity: { "@type": "Recipe", name: "Nested", recipeIngredient: ["a"], recipeInstructions: ["b"] } });
  assert.equal(parseRecipeFromHtml(html, "https://ex.com/").recipe.title, "Nested");
});

test("falls back to Open Graph tags when there is no recipe data", () => {
  const html = page({ "@type": "WebSite", name: "x" },
    '<meta property="og:title" content="Grandma Pie"><meta property="og:image" content="https://ex.com/pie.jpg">');
  const { found, recipe, warnings } = parseRecipeFromHtml(html, "https://ex.com/pie");
  assert.equal(found, false);
  assert.equal(recipe.title, "Grandma Pie");
  assert.equal(recipe.image_url, "https://ex.com/pie.jpg");
  assert.equal(warnings.length, 1);
});

test("formats ISO durations", () => {
  assert.equal(formatDuration("PT90M"), "1 hr 30 min");
  assert.equal(formatDuration("P1DT2H"), "1 day 2 hr");
  assert.equal(formatDuration("PT0M"), "");
  assert.equal(formatDuration("20 minutes"), "20 minutes");
});

test("strips step numbers from HowToStep names", () => {
  assert.deepEqual(normalizeInstructions([{ "@type": "HowToStep", name: "Step 1. Mix" }]), ["Mix"]);
});

test("blocks private network hosts", () => {
  for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "192.168.0.5", "169.254.169.254", "[::1]", "172.20.0.1"]) {
    assert.equal(isBlockedHost(h), true, h);
  }
  for (const h of ["www.allrecipes.com", "8.8.8.8", "172.32.0.1"]) {
    assert.equal(isBlockedHost(h), false, h);
  }
});

test("builds a recipe from a node sent by the bookmark", () => {
  const { found, recipe } = recipeFromNode(
    { "@type": "Recipe", name: "Pie", recipeIngredient: ["flour"], recipeInstructions: [{ text: "Bake." }] },
    "https://ex.com/pie",
    { ogImage: "/pie.jpg" },
  );
  assert.equal(found, true);
  assert.equal(recipe.image_url, "https://ex.com/pie.jpg");
  assert.deepEqual(recipe.instructions, ["Bake."]);
  assert.equal(recipeFromNode(null, "https://ex.com/", { ogTitle: "X" }).recipe.title, "X");
});

test("the Edge Function's parser copy matches the website's", () => {
  const a = readFileSync(new URL("../web/recipe-parser.js", import.meta.url), "utf8");
  const b = readFileSync(new URL("../supabase/functions/import-recipe/recipe-parser.js", import.meta.url), "utf8");
  assert.equal(a, b, "run scripts/sync-parser.sh");
});
