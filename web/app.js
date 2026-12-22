import { GOOGLE_SIGN_IN, SUPABASE_ANON_KEY, SUPABASE_URL } from "./config.js";
import { ScreenAwake, VoiceControl, voiceSupported } from "./voice.js";
import { bookmarkletCode, decodeImport } from "./bookmarklet.js";
import { recipeFromNode } from "./recipe-parser.js";

// supabase-js is served from this site (web/vendor), not a third-party CDN.
const { createClient } = window.supabase;

const configured = !SUPABASE_URL.includes("YOUR-PROJECT") && !SUPABASE_ANON_KEY.startsWith("YOUR-");
const supabase = configured
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: "pkce" },
  })
  : null;

const app = document.getElementById("app");
const nav = document.getElementById("nav");
const toastEl = document.getElementById("toast");

const state = {
  session: null,
  user: null,
  profile: null,
  groups: [],
  draft: null, // recipe waiting to be saved after an import
  filter: localStorage.getItem("filter") || "all",
  search: "",
};

let cleanupView = () => {};

// ------------------------------------------------------------------ helpers

// Small DOM builder. Text is always set with textContent, never as HTML,
// because recipe text comes from other websites.
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (value === true) el.setAttribute(key, "");
    else el.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function render(...nodes) {
  cleanupView();
  cleanupView = () => {};
  app.replaceChildren(...nodes);
  window.scrollTo(0, 0);
}

function toast(message, ms = 3500) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (toastEl.hidden = true), ms);
}

function safeUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : "";
  } catch {
    return "";
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function linesToArray(text) {
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

function isHeading(line) {
  return /^#\s+/.test(line);
}

function headingText(line) {
  return line.replace(/^#\s+/, "");
}

function errorMessage(err) {
  if (!err) return "Something went wrong.";
  return err.message || String(err);
}

function groupName(id) {
  const g = state.groups.find((x) => x.id === id);
  return g ? g.name : "a group";
}

function navigate(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

// ------------------------------------------------------------------- photos

const PHOTO_BUCKET = "recipe-photos";
const PHOTO_URL_TTL = 7 * 86400; // seconds a signed photo link stays valid
const PHOTO_CACHE_KEY = "photoUrls";

// Shrink a phone photo to at most 1200px on its long side as a JPEG, so
// each upload is roughly 100-250 KB instead of several MB.
async function shrinkPhoto(file, maxSide = 1200, quality = 0.8) {
  let source;
  try {
    source = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    source = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("That file doesn't look like a photo."));
      img.src = URL.createObjectURL(file);
    });
  }
  const w = source.width || source.naturalWidth;
  const hgt = source.height || source.naturalHeight;
  const scale = Math.min(1, maxSide / Math.max(w, hgt));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(hgt * scale);
  canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
  if (source.close) source.close();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
  if (!blob) throw new Error("Couldn't read that photo.");
  return blob;
}

async function uploadPhoto(file) {
  const blob = await shrinkPhoto(file);
  const path = `${state.user.id}/${crypto.randomUUID()}.jpg`;
  const { error } = await supabase.storage.from(PHOTO_BUCKET)
    .upload(path, blob, { contentType: "image/jpeg", cacheControl: "31536000", upsert: false });
  if (error) throw error;
  return path;
}

function isOwnPhoto(path) {
  return Boolean(path) && path.startsWith(`${state.user.id}/`);
}

async function deleteOwnPhoto(path) {
  if (!isOwnPhoto(path)) return;
  await supabase.storage.from(PHOTO_BUCKET).remove([path]);
  const cache = readPhotoCache();
  delete cache[path];
  writePhotoCache(cache);
}

function readPhotoCache() {
  try {
    return JSON.parse(localStorage.getItem(PHOTO_CACHE_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function writePhotoCache(cache) {
  try {
    localStorage.setItem(PHOTO_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // storage full or blocked; links just won't be reused
  }
}

// Private photos are shown through signed links. Links are reused until a
// day before they expire, so the browser can cache the images.
async function photoUrls(paths) {
  const wanted = [...new Set(paths.filter(Boolean))];
  const cache = readPhotoCache();
  const now = Date.now();
  for (const key of Object.keys(cache)) if (cache[key].exp < now) delete cache[key];
  const missing = wanted.filter((p) => !cache[p] || cache[p].exp - now < 86400000);
  if (missing.length) {
    const { data } = await supabase.storage.from(PHOTO_BUCKET).createSignedUrls(missing, PHOTO_URL_TTL);
    for (const item of data || []) {
      if (item.signedUrl && !item.error) cache[item.path] = { url: item.signedUrl, exp: now + PHOTO_URL_TTL * 1000 };
    }
    writePhotoCache(cache);
  }
  const out = {};
  for (const p of wanted) if (cache[p]) out[p] = cache[p].url;
  return out;
}

function recipeImage(r, urls) {
  return (r.image_path && urls[r.image_path]) || safeUrl(r.image_url);
}

// --------------------------------------------------------------- data layer

async function loadProfileAndGroups() {
  const [{ data: profile }, { data: groups, error }] = await Promise.all([
    supabase.from("profiles").select("*").eq("id", state.user.id).maybeSingle(),
    supabase.from("groups").select("*").order("created_at"),
  ]);
  if (error) throw error;
  state.profile = profile;
  state.groups = groups || [];
}

async function loadRecipes() {
  const { data, error } = await supabase
    .from("recipes")
    .select("id,title,image_url,image_path,source_url,owner_id,group_id,total_time,ingredients,created_at")
    .order("created_at", { ascending: false });
  if (error) throw error;
  // Alphabetical by title, ignoring case and accents; untitled recipes go last.
  return (data || []).sort((a, b) => {
    const ta = (a.title || "").trim();
    const tb = (b.title || "").trim();
    if (!ta || !tb) return ta ? -1 : tb ? 1 : 0;
    return ta.localeCompare(tb, undefined, { sensitivity: "base", numeric: true });
  });
}

async function loadNames(ids) {
  const unique = [...new Set(ids)].filter(Boolean);
  if (!unique.length) return {};
  const { data } = await supabase.from("profiles").select("id,display_name").in("id", unique);
  return Object.fromEntries((data || []).map((p) => [p.id, p.display_name || "Someone"]));
}

async function joinPendingInvite() {
  const code = localStorage.getItem("pendingInvite");
  if (!code) return false;
  localStorage.removeItem("pendingInvite");
  const { error } = await supabase.rpc("join_group", { code });
  if (error) {
    toast(errorMessage(error));
    return false;
  }
  await loadProfileAndGroups();
  toast(isApproved()
    ? "You joined the group. Its recipes are now in your library."
    : "You're in the group. You'll see its recipes once your account is approved.", 6000);
  return true;
}

// -------------------------------------------------------------- sign in view

function viewNotConfigured() {
  render(
    h("section", { class: "card" },
      h("h1", {}, "Almost ready"),
      h("p", {}, "This copy of Recipe Box isn't connected to a database yet. Fill in web/config.js with your Supabase project's URL and key (see the README)."),
    ),
  );
}

function viewSignIn(message) {
  nav.hidden = true;
  let email = "";
  const status = h("p", { class: "muted", role: "status" });
  const codeForm = h("form", { class: "stack", hidden: true },
    h("label", {}, "Enter the 6-digit code from the email",
      h("input", { name: "code", inputmode: "numeric", autocomplete: "one-time-code", maxlength: 10, required: true }),
    ),
    h("button", { class: "btn btn-primary", type: "submit" }, "Sign in"),
  );

  const emailForm = h("form", { class: "stack" },
    h("label", {}, "Email",
      h("input", { name: "email", type: "email", autocomplete: "email", required: true, placeholder: "you@example.com" }),
    ),
    h("button", { class: "btn btn-primary", type: "submit" }, "Email me a sign-in link"),
  );

  emailForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    email = emailForm.email.value.trim();
    const button = emailForm.querySelector("button");
    button.disabled = true;
    status.textContent = "Sending…";
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: location.origin + location.pathname },
    });
    button.disabled = false;
    if (error) {
      status.textContent = errorMessage(error);
      return;
    }
    status.textContent = `Check ${email}. Tap the link in the email, or type the code below if the email has one.`;
    codeForm.hidden = false;
  });

  codeForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = codeForm.querySelector("button");
    button.disabled = true;
    const { error } = await supabase.auth.verifyOtp({ email, token: codeForm.code.value.trim(), type: "email" });
    button.disabled = false;
    if (error) status.textContent = errorMessage(error);
  });

  const passwordForm = h("form", { class: "stack", hidden: true },
    h("label", {}, "Email",
      h("input", { name: "email", type: "email", autocomplete: "email", required: true, placeholder: "you@example.com" }),
    ),
    h("label", {}, "Password",
      h("input", { name: "password", type: "password", autocomplete: "current-password", required: true }),
    ),
    h("button", { class: "btn btn-primary", type: "submit" }, "Sign in"),
  );
  passwordForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = passwordForm.querySelector("button");
    button.disabled = true;
    status.textContent = "Signing in…";
    const { error } = await supabase.auth.signInWithPassword({
      email: passwordForm.email.value.trim(),
      password: passwordForm.password.value,
    });
    button.disabled = false;
    status.textContent = error ? "That email and password didn't match. You can also use the email link." : "";
  });

  const switchLink = h("button", { class: "link-button", type: "button" }, "Sign in with a password instead");
  switchLink.addEventListener("click", () => {
    const usePassword = passwordForm.hidden;
    passwordForm.hidden = !usePassword;
    emailForm.hidden = usePassword;
    codeForm.hidden = true;
    status.textContent = "";
    switchLink.textContent = usePassword ? "Email me a sign-in link instead" : "Sign in with a password instead";
  });
  const passwordHint = h("p", { class: "muted small" },
    "Passwords are optional. Sign in with the email link once, then set one on the Friends page.");

  const google = GOOGLE_SIGN_IN
    ? h("button", {
      class: "btn btn-google",
      type: "button",
      onclick: () =>
        supabase.auth.signInWithOAuth({
          provider: "google",
          options: { redirectTo: location.origin + location.pathname },
        }),
    }, "Continue with Google")
    : null;

  render(
    h("section", { class: "card narrow" },
      h("h1", {}, "Recipe Box"),
      h("p", { class: "muted" }, message || "Save recipes from any website, share them with friends, and cook hands-free."),
      google,
      google ? h("div", { class: "divider" }, "or") : null,
      emailForm,
      codeForm,
      passwordForm,
      status,
      switchLink,
      passwordHint,
    ),
  );
}

// ------------------------------------------------------------ approval

function isApproved() {
  return Boolean(state.profile && state.profile.approved);
}

function isAdmin() {
  return Boolean(state.profile && state.profile.approved && state.profile.is_admin);
}

function viewPending() {
  nav.hidden = true;
  render(
    h("section", { class: "card narrow" },
      h("h1", {}, "Waiting for approval"),
      h("p", {}, "Thanks for signing up! The owner of this Recipe Box needs to approve your account before you can see or add recipes."),
      h("p", { class: "muted small" }, `Signed in as ${state.user.email || "you"}.`),
      h("div", { class: "actions" },
        h("button", {
          class: "btn btn-primary",
          type: "button",
          onclick: async () => {
            await loadProfileAndGroups();
            if (isApproved()) {
              toast("You're approved. Welcome!");
              navigate("#/");
            } else {
              toast("Not approved yet.");
            }
          },
        }, "Check again"),
        h("button", { class: "btn btn-ghost", type: "button", onclick: () => supabase.auth.signOut() }, "Sign out"),
      ),
    ),
  );
}

async function updatePendingBadge() {
  const link = nav.querySelector('a[href="#/groups"]');
  if (!link) return;
  if (!isAdmin()) {
    link.textContent = "Friends";
    return;
  }
  const { data } = await supabase.rpc("list_pending_users");
  const n = (data || []).length;
  link.textContent = n ? `Friends (${n} waiting)` : "Friends";
}

function pendingCard(pending) {
  if (!pending.length) return null;
  return h("section", { class: "card notice-card" },
    h("h2", {}, `Waiting for your approval (${pending.length})`),
    h("p", { class: "muted small" }, "Approve people you know. Turning someone away deletes their sign-up."),
    h("ul", { class: "pending-list" },
      pending.map((p) =>
        h("li", {},
          h("div", {},
            h("strong", {}, p.display_name || "New person"),
            h("div", { class: "muted small" }, p.email || ""),
          ),
          h("div", { class: "actions" },
            h("button", {
              class: "btn btn-primary btn-small",
              type: "button",
              onclick: async () => {
                const { error } = await supabase.rpc("approve_user", { uid: p.id });
                if (error) toast(errorMessage(error));
                else {
                  toast(`${p.display_name || "They"} can use Recipe Box now.`);
                  viewGroups();
                }
              },
            }, "Approve"),
            h("button", {
              class: "btn btn-ghost btn-small danger",
              type: "button",
              onclick: async (e) => {
                const btn = e.currentTarget;
                if (btn.dataset.confirm !== "1") {
                  btn.dataset.confirm = "1";
                  btn.textContent = "Tap again to turn away";
                  setTimeout(() => {
                    btn.dataset.confirm = "";
                    btn.textContent = "Turn away";
                  }, 4000);
                  return;
                }
                const { error } = await supabase.rpc("reject_user", { uid: p.id });
                if (error) toast(errorMessage(error));
                else {
                  toast("Sign-up removed.");
                  viewGroups();
                }
              },
            }, "Turn away"),
          ),
        )
      ),
    ),
  );
}

// ---------------------------------------------------------------- library

async function viewLibrary() {
  render(h("p", { class: "muted center" }, "Loading recipes…"));
  let recipes;
  try {
    recipes = await loadRecipes();
  } catch (err) {
    render(h("p", { class: "error" }, errorMessage(err)));
    return;
  }
  const [names, urls] = await Promise.all([
    loadNames(recipes.map((r) => r.owner_id)),
    photoUrls(recipes.map((r) => r.image_path)),
  ]);

  if (state.filter !== "all" && state.filter !== "mine" && !state.groups.some((g) => g.id === state.filter)) {
    state.filter = "all";
  }

  const list = h("div", { class: "grid" });
  const searchInput = h("input", {
    type: "search",
    placeholder: "Search recipes or ingredients",
    value: state.search,
    "aria-label": "Search recipes",
  });

  const chips = h("div", { class: "chips", role: "tablist" });
  const filters = [
    { id: "all", label: "All" },
    { id: "mine", label: "Mine" },
    ...state.groups.map((g) => ({ id: g.id, label: g.name })),
  ];

  function drawChips() {
    chips.replaceChildren(
      ...filters.map((f) =>
        h("button", {
          class: `chip${state.filter === f.id ? " active" : ""}`,
          type: "button",
          role: "tab",
          "aria-selected": state.filter === f.id ? "true" : "false",
          onclick: () => {
            state.filter = f.id;
            localStorage.setItem("filter", f.id);
            drawChips();
            drawList();
          },
        }, f.label)
      ),
    );
  }

  function drawList() {
    const q = state.search.trim().toLowerCase();
    const shown = recipes.filter((r) => {
      if (state.filter === "mine" && r.owner_id !== state.user.id) return false;
      if (state.filter !== "all" && state.filter !== "mine" && r.group_id !== state.filter) return false;
      if (!q) return true;
      return r.title.toLowerCase().includes(q) ||
        (r.ingredients || []).some((i) => String(i).toLowerCase().includes(q));
    });
    if (!shown.length) {
      list.replaceChildren(
        h("div", { class: "empty" },
          recipes.length
            ? h("p", {}, "No recipes match.")
            : [
              h("p", {}, "No recipes yet."),
              h("a", { href: "#/add", class: "btn btn-primary" }, "Add your first recipe"),
            ],
        ),
      );
      return;
    }
    list.replaceChildren(
      ...shown.map((r) => {
        const mine = r.owner_id === state.user.id;
        const img = recipeImage(r, urls);
        return h("a", { href: `#/r/${r.id}`, class: "recipe-card" },
          img
            ? h("img", { src: img, alt: "", loading: "lazy", referrerpolicy: "no-referrer", onerror: (e) => e.target.remove() })
            : h("div", { class: "placeholder", "aria-hidden": "true" }, "🍲"),
          h("div", { class: "recipe-card-body" },
            h("h3", {}, r.title),
            h("p", { class: "muted small" },
              [mine ? "You" : names[r.owner_id] || "Someone", r.total_time, hostOf(r.source_url)].filter(Boolean)
                .join(" · "),
            ),
          ),
        );
      }),
    );
  }

  searchInput.addEventListener("input", () => {
    state.search = searchInput.value;
    drawList();
  });

  drawChips();
  drawList();

  const nudge = state.groups.length === 0
    ? h("div", { class: "notice" },
      "Want friends to see your recipes? ",
      h("a", { href: "#/groups" }, "Create a group and invite them"),
      ".")
    : null;

  render(
    h("section", {},
      nudge,
      h("div", { class: "toolbar" }, searchInput),
      chips,
      list,
    ),
  );
}

// -------------------------------------------------------------- add / import

function blankRecipe() {
  return {
    title: "", description: "", image_url: "", image_path: null, source_url: "", servings: "", prep_time: "",
    cook_time: "", total_time: "", ingredients: [], instructions: [], notes: "",
    group_id: state.groups.length === 1 ? state.groups[0].id : null,
  };
}

function viewAdd(prefillUrl = "") {
  const status = h("p", { class: "muted", role: "status" });
  const form = h("form", { class: "stack" },
    h("label", {}, "Recipe link",
      h("input", {
        name: "url",
        type: "url",
        inputmode: "url",
        required: true,
        placeholder: "https://…",
        value: prefillUrl,
      }),
    ),
    h("button", { class: "btn btn-primary", type: "submit" }, "Import recipe"),
  );

  async function doImport() {
    const url = form.url.value.trim();
    if (!url) return;
    const button = form.querySelector("button");
    button.disabled = true;
    status.textContent = "Reading the recipe…";
    const { data, error } = await supabase.functions.invoke("import-recipe", { body: { url } });
    button.disabled = false;
    if (error) {
      let msg = errorMessage(error);
      try {
        const body = await error.context.json();
        if (body && body.error) msg = body.error;
      } catch {
        // keep generic message
      }
      status.textContent = msg;
      document.getElementById("bookmark")?.scrollIntoView({ behavior: "smooth" });
      return;
    }
    state.draft = { ...blankRecipe(), ...data.recipe, warnings: data.warnings || [] };
    navigate("#/new");
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    doImport();
  });

  render(
    h("section", { class: "card narrow" },
      h("h1", {}, "Add a recipe"),
      h("p", { class: "muted" }, "Paste a link from a recipe website. Tip: in Chrome you can also tap Share and pick Recipe Box once the app is installed."),
      form,
      status,
      h("div", { class: "divider" }, "or"),
      h("button", {
        class: "btn btn-ghost",
        type: "button",
        onclick: () => {
          state.draft = blankRecipe();
          navigate("#/new");
        },
      }, "Type or paste it in yourself"),
    ),
    bookmarkCard(),
  );

  if (prefillUrl) doImport();
}

function appUrl() {
  return location.origin + location.pathname;
}

function bookmarkCard() {
  const code = bookmarkletCode(appUrl());
  return h("section", { class: "card narrow", id: "bookmark" },
    h("h2", {}, "Save from any recipe page"),
    h("p", {}, "Some big recipe sites don't allow automatic imports. For those, add a \"Save to Recipe Box\" bookmark once. Then open any recipe and tap the bookmark to save it."),
    h("details", {},
      h("summary", {}, "Set it up on Android (Chrome)"),
      h("ol", { class: "small" },
        h("li", {}, "Tap the button below to copy the bookmark code."),
        h("li", {}, "In Chrome, tap ⋮ then the ☆ star to bookmark this page, then tap Edit."),
        h("li", {}, "Change the name to Save to Recipe Box. Delete the address and paste the code you copied. Save."),
        h("li", {}, "To use it: on a recipe page, tap the address bar, type Save to Recipe Box, and tap the bookmark in the suggestions."),
      ),
    ),
    h("details", {},
      h("summary", {}, "Set it up on a laptop"),
      h("p", { class: "small" }, "Show the bookmarks bar (Ctrl+Shift+B), then drag this button onto it:"),
      h("a", { class: "btn btn-ghost btn-small", href: code, onclick: (e) => e.preventDefault() }, "Save to Recipe Box"),
    ),
    h("button", {
      class: "btn btn-primary btn-small",
      type: "button",
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(code);
          toast("Bookmark code copied.");
        } catch {
          toast("Couldn't copy. Long-press the laptop button's link instead.");
        }
      },
    }, "Copy bookmark code"),
  );
}

async function startImportFromBookmark(encoded) {
  let data;
  try {
    data = decodeImport(encoded);
  } catch {
    toast("That recipe couldn't be read.");
    navigate("#/add");
    return;
  }
  const result = recipeFromNode(data.node, data.url);
  state.draft = { ...blankRecipe(), ...result.recipe, warnings: result.warnings };
  if (!result.recipe.instructions.length) {
    location.replace("#/new");
    return;
  }
  render(h("p", { class: "muted center" }, "Tidying up the steps…"));
  // Same cleanup the importer does for links. Keeps the page's steps if it fails.
  const { data: cleaned, error } = await supabase.functions.invoke("import-recipe", {
    body: { instructions: result.recipe.instructions },
  });
  if (!error && cleaned && Array.isArray(cleaned.instructions) && state.draft) {
    state.draft.instructions = cleaned.instructions;
  }
  location.replace("#/new");
}

// ------------------------------------------------------------------ editor

function viewEditor(recipe, { isNew }) {
  const warnings = recipe.warnings || [];
  const field = (label, name, attrs = {}) =>
    h("label", {}, label, h("input", { name, value: recipe[name] || "", ...attrs }));
  const area = (label, name, value, rows, hint) =>
    h("label", {}, label, hint ? h("span", { class: "hint" }, hint) : null,
      h("textarea", { name, rows }, value));

  const shareSelect = h("select", { name: "group_id" },
    h("option", { value: "" }, "Only me"),
    ...state.groups.map((g) =>
      h("option", { value: g.id, selected: recipe.group_id === g.id }, `Share with ${g.name}`)
    ),
  );

  // Photo: an uploaded file (image_path) wins over a pasted link (image_url).
  const originalPath = recipe.image_path || null;
  let photoPath = originalPath;
  const uploadedThisVisit = new Set();
  const preview = h("img", { class: "photo-preview", alt: "", hidden: true, onerror: (e) => { e.target.hidden = true; } });
  const photoStatus = h("span", { class: "muted small", role: "status" });
  const fileInput = h("input", { type: "file", accept: "image/*", hidden: true });
  const uploadBtn = h("button", { class: "btn btn-ghost btn-small", type: "button", onclick: () => fileInput.click() });
  const removeBtn = h("button", { class: "btn btn-ghost btn-small danger", type: "button" }, "Remove photo");
  const showPhoto = async () => {
    uploadBtn.textContent = photoPath ? "Change photo" : "Upload photo";
    removeBtn.hidden = !photoPath;
    if (!photoPath) {
      preview.hidden = true;
      preview.removeAttribute("src");
      return;
    }
    const urls = await photoUrls([photoPath]);
    if (urls[photoPath]) {
      preview.src = urls[photoPath];
      preview.hidden = false;
    }
  };
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = "";
    if (!file) return;
    uploadBtn.disabled = true;
    photoStatus.textContent = "Uploading…";
    try {
      const path = await uploadPhoto(file);
      uploadedThisVisit.add(path);
      if (photoPath && uploadedThisVisit.has(photoPath)) deleteOwnPhoto(photoPath);
      photoPath = path;
      photoStatus.textContent = "";
      await showPhoto();
    } catch (err) {
      photoStatus.textContent = errorMessage(err);
    }
    uploadBtn.disabled = false;
  });
  removeBtn.addEventListener("click", () => {
    if (photoPath && uploadedThisVisit.has(photoPath)) deleteOwnPhoto(photoPath);
    photoPath = null;
    showPhoto();
  });
  const discardUnsaved = () => {
    for (const p of uploadedThisVisit) if (p !== originalPath) deleteOwnPhoto(p);
  };
  const photoBlock = h("div", { class: "photo-field" },
    h("span", { class: "label" }, "Photo"),
    preview,
    h("div", { class: "actions" }, uploadBtn, removeBtn, photoStatus),
    fileInput,
  );
  showPhoto();

  const form = h("form", { class: "stack editor" },
    warnings.length ? h("div", { class: "notice" }, ...warnings.map((w) => h("p", {}, w))) : null,
    field("Title", "title", { required: true, maxlength: 300 }),
    h("div", { class: "row" },
      field("Servings", "servings"),
      field("Prep time", "prep_time"),
      field("Cook time", "cook_time"),
      field("Total time", "total_time"),
    ),
    area("Ingredients", "ingredients", (recipe.ingredients || []).join("\n"), 10,
      "One per line. Start a line with # for a heading, like \"# Sauce\"."),
    area("Instructions", "instructions", (recipe.instructions || []).join("\n"), 12,
      "One step per line. Start a line with # for a heading."),
    area("Description", "description", recipe.description || "", 3),
    area("Notes", "notes", recipe.notes || "", 3),
    photoBlock,
    field("Or a photo link from the web", "image_url", { type: "url", inputmode: "url" }),
    field("Original recipe link", "source_url", { type: "url", inputmode: "url" }),
    h("label", {}, "Who can see it", shareSelect),
    h("div", { class: "actions" },
      h("button", { class: "btn btn-primary", type: "submit" }, isNew ? "Save recipe" : "Save changes"),
      h("button", { class: "btn btn-ghost", type: "button", onclick: () => { discardUnsaved(); history.back(); } }, "Cancel"),
    ),
  );

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    const row = {
      title: form.title.value.trim(),
      servings: form.servings.value.trim(),
      prep_time: form.prep_time.value.trim(),
      cook_time: form.cook_time.value.trim(),
      total_time: form.total_time.value.trim(),
      ingredients: linesToArray(form.ingredients.value),
      instructions: linesToArray(form.instructions.value),
      description: form.description.value.trim(),
      notes: form.notes.value.trim(),
      image_url: form.image_url.value.trim(),
      image_path: photoPath,
      source_url: form.source_url.value.trim(),
      group_id: form.group_id.value || null,
    };
    let result;
    if (isNew) {
      result = await supabase.from("recipes")
        .insert({ ...row, copied_from: recipe.copied_from || null })
        .select("id").single();
    } else {
      result = await supabase.from("recipes").update(row).eq("id", recipe.id).select("id").single();
    }
    button.disabled = false;
    if (result.error) {
      toast(errorMessage(result.error));
      return;
    }
    // The old photo is no longer used by this recipe; delete it if it's ours
    // and it isn't the one a copy points at.
    if (originalPath && originalPath !== photoPath && !isNew) deleteOwnPhoto(originalPath);
    uploadedThisVisit.clear();
    state.draft = null;
    toast("Saved.");
    location.replace(`#/r/${result.data.id}`);
  });

  render(
    h("section", { class: "card" },
      h("h1", {}, isNew ? (recipe.copied_from ? "Your copy" : "New recipe") : "Edit recipe"),
      form,
    ),
  );
  if (isNew && !recipe.title) form.title.focus();
}

async function viewEdit(id) {
  const { data, error } = await supabase.from("recipes").select("*").eq("id", id).maybeSingle();
  if (error || !data) {
    render(h("p", { class: "error" }, error ? errorMessage(error) : "Recipe not found."));
    return;
  }
  if (data.owner_id !== state.user.id) {
    navigate(`#/r/${id}`);
    return;
  }
  viewEditor(data, { isNew: false });
}

// ------------------------------------------------------------- cooking view

async function viewRecipe(id) {
  render(h("p", { class: "muted center" }, "Loading…"));
  const { data: r, error } = await supabase.from("recipes").select("*").eq("id", id).maybeSingle();
  if (error || !r) {
    render(h("p", { class: "error" }, error ? errorMessage(error) : "Recipe not found, or it's no longer shared with you."));
    return;
  }
  const mine = r.owner_id === state.user.id;
  const names = await loadNames([r.owner_id]);

  // Ingredient check marks are remembered on this device for a day.
  const checkKey = `checked:${r.id}`;
  let checked = {};
  try {
    const saved = JSON.parse(localStorage.getItem(checkKey) || "null");
    if (saved && Date.now() - saved.at < 86400000) checked = saved.items;
  } catch {
    // ignore
  }
  const saveChecks = () => localStorage.setItem(checkKey, JSON.stringify({ at: Date.now(), items: checked }));

  const ingredientList = h("ul", { class: "ingredients" },
    (r.ingredients || []).map((line, i) =>
      isHeading(line)
        ? h("li", { class: "subhead" }, headingText(line))
        : h("li", {},
          h("label", {},
            h("input", {
              type: "checkbox",
              checked: Boolean(checked[i]),
              onchange: (e) => {
                checked[i] = e.target.checked;
                saveChecks();
              },
            }),
            h("span", {}, line),
          ),
        )
    ),
  );

  const stepEls = [];
  let stepNumber = 0;
  const stepList = h("ol", { class: "steps" },
    (r.instructions || []).map((line) => {
      if (isHeading(line)) return h("li", { class: "subhead" }, headingText(line));
      stepNumber += 1;
      const el = h("li", { class: "step", tabindex: 0, dataset: { n: stepNumber } },
        h("span", { class: "step-num", "aria-hidden": "true" }, stepNumber),
        h("span", {}, line),
      );
      const index = stepEls.length;
      el.addEventListener("click", () => setStep(index, false));
      stepEls.push(el);
      return el;
    }),
  );

  let current = -1;
  function setStep(index, scroll = true) {
    if (!stepEls.length) return;
    current = Math.max(0, Math.min(stepEls.length - 1, index));
    stepEls.forEach((el, i) => el.classList.toggle("current", i === current));
    if (scroll) stepEls[current].scrollIntoView({ behavior: "smooth", block: "center" });
  }

  const ingredientsSection = h("section", { class: "block", id: "ingredients" },
    h("h2", {}, "Ingredients"), ingredientList);
  const instructionsSection = h("section", { class: "block", id: "instructions" },
    h("h2", {}, "Instructions"), stepList);

  // Text size
  const sizes = [16, 18, 21, 24, 28];
  let sizeIndex = Number(localStorage.getItem("textSize") ?? 2);
  const body = h("div", { class: "recipe-body" });
  const applySize = () => {
    body.style.fontSize = `${sizes[sizeIndex]}px`;
    localStorage.setItem("textSize", String(sizeIndex));
  };

  // Voice
  const heard = h("span", { class: "heard" });
  const micLabel = h("span", {}, "Voice off");
  const micButton = h("button", { class: "btn mic", type: "button", "aria-pressed": "false" }, "🎤 ", micLabel);
  const awake = new ScreenAwake();
  awake.enable();

  const scrollAmount = (fraction) => Math.round(window.innerHeight * fraction);
  const voice = new VoiceControl({
    onCommand: (cmd) => {
      switch (cmd.type) {
        case "down": window.scrollBy({ top: scrollAmount(cmd.amount), behavior: "smooth" }); break;
        case "up": window.scrollBy({ top: -scrollAmount(cmd.amount), behavior: "smooth" }); break;
        case "top": window.scrollTo({ top: 0, behavior: "smooth" }); break;
        case "bottom": window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" }); break;
        case "next": setStep(current + 1); break;
        case "previous": setStep(current - 1); break;
        case "current": setStep(current < 0 ? 0 : current); break;
        case "step": setStep(cmd.n - 1); break;
        case "section":
          (cmd.target === "ingredients" ? ingredientsSection : instructionsSection)
            .scrollIntoView({ behavior: "smooth", block: "start" });
          break;
      }
    },
    onHeard: (text) => {
      heard.textContent = `“${text}”`;
    },
    onState: (s) => {
      const on = s === "listening" || s === "restarting";
      micButton.classList.toggle("on", on);
      micButton.setAttribute("aria-pressed", on ? "true" : "false");
      micLabel.textContent = on ? "Listening" : "Voice off";
      if (s === "denied") toast("Chrome blocked the microphone. Allow it in the site settings (lock icon in the address bar).", 6000);
      if (s === "unsupported") toast("Voice control needs Chrome.", 5000);
      if (s === "off") heard.textContent = "";
    },
  });
  micButton.addEventListener("click", () => (voice.active ? voice.stop() : voice.start()));

  const help = h("details", { class: "voice-help" },
    h("summary", {}, "What can I say?"),
    h("p", {}, "“Scroll down”, “scroll up”, “a little down”, “top”, “bottom”, “ingredients”, “instructions”, “next step”, “go back”, “step 4”, “repeat”, “stop listening”."),
  );

  const actions = h("div", { class: "actions" },
    mine
      ? [
        h("a", { class: "btn btn-ghost btn-small", href: `#/r/${r.id}/edit` }, "Edit"),
        h("button", {
          class: "btn btn-ghost btn-small danger",
          type: "button",
          onclick: async (e) => {
            const btn = e.currentTarget;
            if (btn.dataset.confirm !== "1") {
              btn.dataset.confirm = "1";
              btn.textContent = "Tap again to delete";
              setTimeout(() => {
                btn.dataset.confirm = "";
                btn.textContent = "Delete";
              }, 4000);
              return;
            }
            const { error: delError } = await supabase.from("recipes").delete().eq("id", r.id);
            if (delError) toast(errorMessage(delError));
            else {
              deleteOwnPhoto(r.image_path);
              toast("Deleted.");
              navigate("#/");
            }
          },
        }, "Delete"),
      ]
      : h("button", {
        class: "btn btn-primary btn-small",
        type: "button",
        onclick: () => {
          const { id: _id, owner_id: _o, created_at: _c, updated_at: _u, ...rest } = r;
          state.draft = { ...rest, group_id: null, copied_from: r.id };
          navigate("#/new");
        },
      }, "Copy to my recipes"),
    h("button", {
      class: "btn btn-ghost btn-small",
      type: "button",
      "aria-label": "Smaller text",
      onclick: () => {
        sizeIndex = Math.max(0, sizeIndex - 1);
        applySize();
      },
    }, "A−"),
    h("button", {
      class: "btn btn-ghost btn-small",
      type: "button",
      "aria-label": "Larger text",
      onclick: () => {
        sizeIndex = Math.min(sizes.length - 1, sizeIndex + 1);
        applySize();
      },
    }, "A+"),
  );

  const meta = [
    r.servings && `Serves: ${r.servings}`,
    r.prep_time && `Prep: ${r.prep_time}`,
    r.cook_time && `Cook: ${r.cook_time}`,
    r.total_time && `Total: ${r.total_time}`,
  ].filter(Boolean);

  const img = recipeImage(r, await photoUrls([r.image_path]));
  const source = safeUrl(r.source_url);
  body.append(...[
    img ? h("img", { class: "hero", src: img, alt: "", referrerpolicy: "no-referrer", onerror: (e) => e.target.remove() }) : null,
    h("h1", {}, r.title),
    h("p", { class: "muted small" },
      mine ? "Your recipe" : `Shared by ${names[r.owner_id] || "a friend"}`,
      r.group_id ? ` · shared with ${groupName(r.group_id)}` : mine ? " · only you can see it" : "",
      source ? [" · ", h("a", { href: source, target: "_blank", rel: "noopener noreferrer" }, `View on ${hostOf(source)}`)] : null,
    ),
    meta.length ? h("p", { class: "meta" }, meta.join("   ")) : null,
    r.description ? h("p", { class: "description" }, r.description) : null,
    ingredientsSection,
    instructionsSection,
    r.notes ? h("section", { class: "block" }, h("h2", {}, "Notes"), h("p", { class: "notes" }, r.notes)) : null,
  ].filter(Boolean));
  applySize();

  render(
    h("article", { class: "recipe" },
      actions,
      body,
      h("div", { class: "voicebar" },
        voiceSupported() ? micButton : h("span", { class: "muted small" }, "Voice control needs Chrome"),
        heard,
        help,
      ),
    ),
  );

  cleanupView = () => {
    voice.stop();
    awake.disable();
  };
}

// ---------------------------------------------------------------- friends

async function viewGroups() {
  render(h("p", { class: "muted center" }, "Loading…"));
  await loadProfileAndGroups();
  const { data: members } = await supabase.from("group_members").select("group_id,user_id,role");
  const names = await loadNames((members || []).map((m) => m.user_id));
  let pending = [];
  if (isAdmin()) {
    const { data } = await supabase.rpc("list_pending_users");
    pending = data || [];
  }
  updatePendingBadge();

  const nameForm = h("form", { class: "inline-form" },
    h("label", {}, "Your name (friends see this)",
      h("input", { name: "name", value: state.profile?.display_name || "", maxlength: 60, required: true })),
    h("button", { class: "btn btn-ghost btn-small", type: "submit" }, "Save"),
  );
  nameForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const { error } = await supabase.from("profiles").update({ display_name: nameForm.name.value.trim() })
      .eq("id", state.user.id);
    toast(error ? errorMessage(error) : "Name saved.");
  });

  const passwordForm = h("form", { class: "inline-form" },
    h("label", {}, "Password (optional, for signing in without the email link)",
      h("input", { name: "password", type: "password", autocomplete: "new-password", minlength: 8, maxlength: 72, required: true })),
    h("button", { class: "btn btn-ghost btn-small", type: "submit" }, "Set password"),
  );
  passwordForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const { error } = await supabase.auth.updateUser({ password: passwordForm.password.value });
    if (error) toast(errorMessage(error));
    else {
      passwordForm.reset();
      toast("Password set. You can now sign in with your email and password.");
    }
  });

  const createForm = h("form", { class: "inline-form" },
    h("label", {}, "New group name", h("input", { name: "name", placeholder: "Family, Cooking club…", maxlength: 80, required: true })),
    h("button", { class: "btn btn-primary btn-small", type: "submit" }, "Create group"),
  );
  createForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const { error } = await supabase.from("groups").insert({ name: createForm.name.value.trim() });
    if (error) toast(errorMessage(error));
    else viewGroups();
  });

  const inviteLink = (g) => `${location.origin}${location.pathname}#/join/${g.invite_code}`;

  const groupCards = state.groups.map((g) => {
    const owner = g.owner_id === state.user.id;
    const groupMembers = (members || []).filter((m) => m.group_id === g.id);
    const link = inviteLink(g);
    return h("section", { class: "card" },
      h("h2", {}, g.name),
      h("p", { class: "muted small" }, `${groupMembers.length} member${groupMembers.length === 1 ? "" : "s"}: `,
        groupMembers.map((m) => (m.user_id === state.user.id ? "you" : names[m.user_id] || "someone")).join(", ")),
      h("p", {}, "Send this link to friends. They sign in with their email and join right away."),
      h("div", { class: "invite" },
        h("input", { value: link, readonly: true, "aria-label": "Invite link", onfocus: (e) => e.target.select() }),
        h("button", {
          class: "btn btn-primary btn-small",
          type: "button",
          onclick: async () => {
            if (navigator.share) {
              try {
                await navigator.share({ title: `Join ${g.name} on Recipe Box`, text: `Join my recipe group "${g.name}":`, url: link });
                return;
              } catch {
                // fall through to copy
              }
            }
            await navigator.clipboard.writeText(link);
            toast("Invite link copied.");
          },
        }, navigator.share ? "Share link" : "Copy link"),
      ),
      h("div", { class: "actions" },
        owner
          ? h("button", {
            class: "btn btn-ghost btn-small",
            type: "button",
            onclick: async () => {
              const { error } = await supabase.rpc("reset_invite_code", { gid: g.id });
              if (error) toast(errorMessage(error));
              else {
                toast("New link made. The old one no longer works.");
                viewGroups();
              }
            },
          }, "Make a new link")
          : h("button", {
            class: "btn btn-ghost btn-small danger",
            type: "button",
            onclick: async () => {
              const { error } = await supabase.from("group_members").delete()
                .eq("group_id", g.id).eq("user_id", state.user.id);
              if (error) toast(errorMessage(error));
              else {
                toast(`You left ${g.name}.`);
                viewGroups();
              }
            },
          }, "Leave group"),
      ),
    );
  });

  render(
    h("div", { class: "stack" },
      h("section", { class: "card" },
        h("h1", {}, "Friends & groups"),
        h("p", { class: "muted" }, "Everyone in a group can see the recipes shared with it and copy them to their own collection. Only the person who added a recipe can change it."),
        nameForm,
        passwordForm,
      ),
      pendingCard(pending),
      ...groupCards,
      h("section", { class: "card" }, createForm),
    ),
  );
}

// ------------------------------------------------------------------ router

function route() {
  if (!configured) return viewNotConfigured();
  const hash = location.hash.replace(/^#/, "") || "/";

  const join = /^\/join\/([a-z0-9]+)$/i.exec(hash);
  if (join) {
    localStorage.setItem("pendingInvite", join[1]);
    if (!state.user) return viewSignIn("You've been invited to share recipes. Sign in to join.");
    joinPendingInvite().then(() => navigate("#/"));
    return;
  }

  if (state.user && !isApproved()) return viewPending();

  const imported = /^\/import\/(.+)$/s.exec(hash);
  if (imported) {
    if (!state.user) {
      localStorage.setItem("pendingImport", imported[1]);
      return viewSignIn("Sign in to save this recipe.");
    }
    nav.hidden = false;
    return startImportFromBookmark(imported[1]);
  }

  if (!state.user) return viewSignIn();
  nav.hidden = false;

  const pendingImport = localStorage.getItem("pendingImport");
  if (pendingImport) {
    localStorage.removeItem("pendingImport");
    return startImportFromBookmark(pendingImport);
  }

  let m;
  if (hash === "/") return viewLibrary();
  if (hash === "/add") return viewAdd(consumeSharedUrl());
  if (hash === "/new") return state.draft ? viewEditor(state.draft, { isNew: true }) : navigate("#/add");
  if (hash === "/groups") return viewGroups();
  if ((m = /^\/r\/([0-9a-f-]{36})\/edit$/.exec(hash))) return viewEdit(m[1]);
  if ((m = /^\/r\/([0-9a-f-]{36})$/.exec(hash))) return viewRecipe(m[1]);
  return viewLibrary();
}

// A link shared to the installed app from Chrome's Share menu arrives as
// ?url=...&text=... (see share_target in manifest.webmanifest).
function readSharedUrl() {
  const params = new URLSearchParams(location.search);
  const candidates = [params.get("url"), params.get("text"), params.get("title")].filter(Boolean);
  for (const c of candidates) {
    const match = /https?:\/\/[^\s]+/i.exec(c);
    if (match) return match[0];
  }
  return "";
}

let sharedUrl = readSharedUrl();
if (sharedUrl) {
  history.replaceState(null, "", location.pathname + "#/add");
}
function consumeSharedUrl() {
  const url = sharedUrl;
  sharedUrl = "";
  return url;
}

// ------------------------------------------------------------------- start

async function onSignedIn(session) {
  state.session = session;
  state.user = session.user;
  try {
    await loadProfileAndGroups();
  } catch (err) {
    toast(errorMessage(err));
  }
  if (await joinPendingInvite()) {
    if (location.hash.startsWith("#/join/")) location.replace("#/");
  }
  route();
  if (isApproved()) updatePendingBadge();
}

async function start() {
  if (!configured) {
    route();
    return;
  }

  document.getElementById("signout").addEventListener("click", async () => {
    await supabase.auth.signOut();
  });

  supabase.auth.onAuthStateChange((event, session) => {
    // Defer so we don't call Supabase inside its own callback.
    setTimeout(() => {
      if (event === "SIGNED_OUT" || !session) {
        state.session = state.user = state.profile = null;
        state.groups = [];
        route();
      } else if (event === "SIGNED_IN" && (!state.user || state.user.id !== session.user.id)) {
        onSignedIn(session);
      } else {
        state.session = session;
      }
    }, 0);
  });

  const { data } = await supabase.auth.getSession();
  if (data.session) await onSignedIn(data.session);
  else route();

  window.addEventListener("hashchange", route);
}

start();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
