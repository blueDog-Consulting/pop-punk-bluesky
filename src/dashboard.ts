import {
  isFiltered,
  isRunFiltered,
  postFilterToQuery,
  runFilterToQuery,
  type PostFilter,
  type PostRow,
  type RunFilter,
  type RunRow,
  type Summary,
} from "./analytics";
import { bskyUrl } from "./bluesky";
import type { CorpusSize } from "./state";
import { SETTING_KEYS, SPEC, type SettingKey, type Settings } from "./settings";

/**
 * The only part of this file that differs between the pop-punk and grunge bots, so
 * a layout or accessibility fix can be copied across whole.
 *
 * Each accent needs 4.5:1: `text` against the page and panel in that color scheme,
 * and `fill` under the white label of a primary button.
 */
const BOT = {
  name: "pop-punk-bluesky",
  accent: { fill: "#c4005c", textLight: "#b80056", textDark: "#ff7ab2" },
} as const;

// Server-rendered dashboard. Inline CSS/JS keeps it a single Worker response with
// no build step and no external requests.

const ESC: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Escape text for safe interpolation into HTML. Single pass — this runs hundreds
 * of times per render, so five chained replaces meant five scans and five
 * allocations per value.
 */
export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
}

export function timeAgo(unixSeconds: number | null | undefined, now: number): string {
  if (!unixSeconds) return "—";
  const d = Math.max(0, now - unixSeconds);
  if (d < 60) return `${d}s ago`;
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86_400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86_400)}d ago`;
}

const fmtScore = (n: number | null) => (n == null ? "—" : n.toFixed(3));

export interface Page {
  /** 1-based current page. */
  current: number;
  size: number;
  /** Total rows matching the active filter. */
  total: number;
}

export interface DashboardData {
  summary: Summary;
  posts: PostRow[];
  runs: RunRow[];
  runFilter: RunFilter;
  /** Kinds present in the data, so the filter can't offer one with no rows. */
  runKinds: string[];
  settings: Settings;
  overridden: SettingKey[];
  bands: Array<{ band: string; posts: number; up: number; down: number }>;
  /** The same validated filter used for the queries — no second string-typed copy. */
  filter: PostFilter;
  page: Page;
  now: number;
  /** Corpus size — a property of the lyric store, not of post/run analytics. */
  corpus: CorpusSize;
  /** Only what the view renders, so the template can't reach for bindings. */
  dryRun: boolean;
  textModel: string;
}

// ---- small building blocks ---------------------------------------------------

/** A labelled <select> built from data, so option values aren't spelled twice. */
function select(
  id: string,
  name: string,
  label: string,
  current: string,
  opts: Array<[string, string]>,
): string {
  const options = opts
    .map(
      ([value, text]) =>
        `<option value="${esc(value)}"${value === current ? " selected" : ""}>${esc(text)}</option>`,
    )
    .join("");
  return `<div class="field"><label for="${esc(id)}">${esc(label)}</label>
    <select id="${esc(id)}" name="${esc(name)}">${options}</select></div>`;
}

/**
 * Hidden inputs carrying one section's filter through the other's submit.
 * Both filters share one query string, so a GET form would otherwise drop
 * whichever set of params it doesn't render.
 */
function preserved(q: URLSearchParams): string {
  return [...q]
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
}

const dashboardHref = (q: URLSearchParams): string =>
  q.toString() ? `/dashboard?${q}` : "/dashboard";

/** One overview figure. `value` and `note` are HTML; callers escape their own data. */
function stat(label: string, value: string, note = ""): string {
  return `<div class="stat"><dt>${esc(label)}</dt><dd class="n">${value}</dd>${
    note ? `<dd class="sub">${note}</dd>` : ""
  }</div>`;
}

/** Relative time for reading, with the exact moment kept machine-readable. */
function when(unixSeconds: number | null, now: number): string {
  if (!unixSeconds) return "—";
  const iso = new Date(unixSeconds * 1000).toISOString();
  return `<time datetime="${iso}">${esc(timeAgo(unixSeconds, now))}</time>`;
}

/** Tuning input, with label/hint/bounds all taken from the settings SPEC. */
function field(key: SettingKey, value: number, modified: boolean): string {
  const { label, hint, min, max } = SPEC[key];
  // Always in the markup: saving toggles `hidden` without a reload.
  return `<div class="field">
    <label for="${key}">${esc(label)} <span class="mod"${modified ? "" : " hidden"}>(modified)</span></label>
    <div class="sub" id="${key}-hint">${min}–${max} · ${esc(hint)}</div>
    <input id="${key}" name="${key}" type="number" min="${min}" max="${max}" value="${value}" aria-describedby="${key}-hint">
  </div>`;
}

/** Build a /dashboard query string preserving filters while changing the page. */
export function pageHref(filter: PostFilter, page: number, runFilter: RunFilter = {}): string {
  const q = postFilterToQuery(filter);
  for (const [k, v] of runFilterToQuery(runFilter)) q.set(k, v);
  if (page > 1) q.set("page", String(page));
  return dashboardHref(q);
}

/** "26–50 of 120", or nothing when there are no rows to count. */
function rangeText({ current, size, total }: Page): string {
  if (total === 0) return "";
  const from = (current - 1) * size + 1;
  const to = Math.min(current * size, total);
  return `${from.toLocaleString()}–${to.toLocaleString()} of ${total.toLocaleString()}`;
}

function pager(d: DashboardData): string {
  const { current, size, total } = d.page;
  if (total === 0) return "";
  const pages = Math.max(1, Math.ceil(total / size));

  // `#posts` lands the reader back on the list instead of the top of the page.
  const link = (page: number, label: string, disabled: boolean) =>
    disabled
      ? `<span class="pg disabled">${label}</span>`
      : `<a class="pg" href="${esc(pageHref(d.filter, page, d.runFilter))}#posts">${label}</a>`;

  return `<nav class="pager" aria-label="Pages of posts">
    ${link(1, "« First", current <= 1)}
    ${link(current - 1, "‹ Prev", current <= 1)}
    <span class="sub">Page ${current} / ${pages}</span>
    ${link(current + 1, "Next ›", current >= pages)}
    ${link(pages, "Last »", current >= pages)}
  </nav>`;
}

/** Run stats arrive as a JSON object; show "scanned 3 · answered 2" rather than raw JSON. */
export function formatStats(stats: string | null): string {
  if (!stats) return "";
  try {
    const parsed: unknown = JSON.parse(stats);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return stats;
    return Object.entries(parsed)
      .map(([k, v]) => {
        const name = k.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
        return `${name} ${v !== null && typeof v === "object" ? JSON.stringify(v) : String(v)}`;
      })
      .join(" · ");
  } catch {
    return stats;
  }
}

function runItem(r: RunRow, now: number): string {
  const status =
    r.ok == null
      ? '<span class="pill">Running</span>'
      : r.ok
        ? '<span class="pill ok">✓ OK</span>'
        : '<span class="pill fail">✕ Failed</span>';
  // Duration derived from the two timestamps rather than stored a third time.
  const took = r.finished_at == null ? "" : ` · took ${r.finished_at - r.started_at}s`;
  const detail = r.error ?? formatStats(r.stats);
  return `<li class="run">
    <div class="row"><strong>${esc(r.kind)}</strong> ${status}
      <span class="sub">${when(r.started_at, now)}${took} · ${esc(r.trigger)}</span></div>
    ${detail ? `<div class="sub${r.error ? " down" : ""}">${esc(detail)}</div>` : ""}
  </li>`;
}

function voteButton(p: PostRow, vote: 1 | -1, label: string, about: string): string {
  return `<button type="button" class="vote-btn" data-vote="${vote}" aria-pressed="${
    p.vote === vote
  }">${label}<span class="vh"> ${esc(about)}</span></button>`;
}

function postItem(p: PostRow, now: number): string {
  const url = bskyUrl(p.uri);
  const replyUrl = bskyUrl(p.reply_to_uri);
  const noun = p.kind === "reply" ? "reply" : "post";
  const title =
    p.kind === "reply" ? `Reply to @${p.reply_to_handle ?? "unknown"}` : "Original post";
  // Every card has the same controls, so their names say which post they act on.
  const about = `${noun} ${p.id}`;
  const newTab = '<span class="vh"> (opens in a new tab)</span>';

  return `<li><article class="post" aria-labelledby="post-${p.id}">
    <div class="row">
      <h3 id="post-${p.id}">${esc(title)}</h3>
      ${p.dry_run ? '<span class="pill">dry run</span>' : ""}
      <span class="sub push">${when(p.created_at, now)}</span>
    </div>
    ${
      p.reply_to_handle
        ? `<blockquote class="context"><span class="vh">They wrote: </span>${esc((p.reply_to_text ?? "").slice(0, 160))}</blockquote>`
        : ""
    }
    <p class="quote">${esc(p.text)}</p>
    ${p.pick_reason ? `<p class="sub">Why this line: ${esc(p.pick_reason)}</p>` : ""}
    <div class="row">
      <div class="vote row" role="group" aria-label="Rate ${esc(about)}" data-id="${p.id}">
        ${voteButton(p, 1, "👍 Upvote", about)}
        ${voteButton(p, -1, "👎 Downvote", about)}
      </div>
      ${url ? `<a class="action" href="${esc(url)}" target="_blank" rel="noopener">Open ${noun}<span class="vh"> ${p.id}</span> ↗${newTab}</a>` : ""}
      ${replyUrl ? `<a class="action" href="${esc(replyUrl)}" target="_blank" rel="noopener">View thread<span class="vh"> for ${esc(about)}</span> ↗${newTab}</a>` : ""}
    </div>
    <details>
      <summary>Match details<span class="vh"> for ${esc(about)}</span></summary>
      <dl class="facts">
        <dt>Band</dt><dd>${esc(p.band_name ?? "—")}</dd>
        <dt>Song</dt><dd>${esc(p.song_title ?? "—")}</dd>
        <dt>Vector score</dt><dd>${fmtScore(p.vector_score)}</dd>
        <dt>Rerank score</dt><dd>${fmtScore(p.rerank_score)}</dd>
        <dt>Model</dt><dd>${esc(p.text_model ?? "—")}</dd>
        <dt>Posted</dt><dd>${esc(new Date(p.created_at * 1000).toISOString().slice(0, 16).replace("T", " "))} UTC</dd>
      </dl>
    </details>
  </article></li>`;
}

// ---- page --------------------------------------------------------------------

/**
 * The page's stylesheet and its browser script, hoisted out of `renderDashboard`.
 * Neither changes when the page structure does, and inline they buried the actual
 * section layout.
 *
 * Sizes are in rem so browser and OS text-size settings apply. `--control` is the
 * border of anything interactive and needs 3:1 against its background; `--line` is
 * decorative and doesn't.
 */
const STYLES = `<style>
  :root {
    color-scheme: light dark;
    --bg:#f6f7f9; --panel:#fff; --line:#dfe3ea; --control:#7b8595; --fg:#161a20; --muted:#525c6b;
    --chip:#eaeef4; --accent:${BOT.accent.textLight}; --fill:${BOT.accent.fill};
    --up:#0b6b38; --up-bg:#dcf5e6; --down:#b3211f; --down-bg:#fde7e6;
    --warn:#7a4500; --warn-bg:#fff0d6;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg:#0f1115; --panel:#171a21; --line:#2b313d; --control:#717c8f; --fg:#e6e8ee; --muted:#a7b0be;
      --chip:#222734; --accent:${BOT.accent.textDark};
      --up:#5be39a; --up-bg:#12351f; --down:#ff8f8f; --down-bg:#431a1c;
      --warn:#ffc673; --warn-bg:#3d2800;
    }
  }
  * { box-sizing:border-box; }
  html { scroll-padding-top:4.5rem; }
  @media (prefers-reduced-motion: no-preference) { html { scroll-behavior:smooth; } }
  body { margin:0; background:var(--bg); color:var(--fg); overflow-wrap:break-word;
    font:1rem/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
  a { color:var(--accent); }
  h1, h2, h3, p, dl, dd, ol, ul, blockquote { margin:0; padding:0; }
  h1 { font-size:1.25rem; }
  h2 { font-size:1.125rem; }
  h3 { font-size:1rem; }
  code { overflow-wrap:anywhere; }
  [hidden] { display:none !important; }
  :focus-visible { outline:3px solid var(--accent); outline-offset:2px; }
  /* Visually hidden, but still read out. */
  .vh { position:absolute; width:1px; height:1px; margin:-1px; overflow:hidden;
    clip-path:inset(50%); white-space:nowrap; }
  .skip { position:absolute; left:1rem; top:-10rem; z-index:3; padding:.6rem 1rem;
    background:var(--panel); border-radius:.5rem; }
  .skip:focus { top:.5rem; }
  .wrap { max-width:84rem; margin:0 auto; padding-inline:clamp(1rem,3vw,1.75rem); }
  .row { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem .75rem; }
  .push { margin-left:auto; }
  .sub { color:var(--muted); font-size:.875rem; }
  .down { color:var(--down); }

  .masthead { padding-block:1.25rem .75rem; }
  .sections { background:var(--bg); border-bottom:1px solid var(--line); }
  /* Pulled out by the links' own padding, so their text lines up with the page. */
  .sections ul { list-style:none; display:flex; flex-wrap:wrap; gap:.25rem; padding-block:.4rem;
    padding-inline:calc(clamp(1rem,3vw,1.75rem) - .75rem); }
  .sections a { display:block; padding:.5rem .75rem; border-radius:.5rem; color:var(--fg);
    text-decoration:none; font-weight:600; font-size:.9375rem; }
  .sections a:hover { background:var(--chip); text-decoration:underline; }
  /* Sticky only where it is one row: on a phone it would cover the content. */
  @media (min-width:48rem) { .sections { position:sticky; top:0; z-index:2; } }

  main { padding-block:1.5rem 3rem; display:grid; gap:1.5rem; }
  .columns { display:grid; gap:1.5rem; align-items:start; }
  .side { display:grid; gap:1.5rem; }
  main > *, .columns > *, .side > *, .panel > *, .post > *, .posts > * { min-width:0; }
  @media (min-width:64rem) { .columns { grid-template-columns:minmax(0,1fr) 25rem; } }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:.75rem;
    padding:clamp(1rem,2.5vw,1.25rem); display:grid; gap:1rem; }

  .stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,9.5rem),1fr)); gap:.75rem;
    margin-top:.75rem; }
  .stat { background:var(--panel); border:1px solid var(--line); border-radius:.75rem; padding:.85rem 1rem; }
  .stat dt { font-size:.875rem; color:var(--muted); }
  .stat .n { font-size:1.5rem; font-weight:650; line-height:1.3; }
  @media (min-width:64rem) { .stats { grid-template-columns:repeat(4,1fr); } }
  .notice { margin-top:.75rem; padding:.75rem 1rem; border-radius:.75rem; border:1px solid currentColor;
    background:var(--warn-bg); color:var(--warn); }
  .notice.bad { background:var(--down-bg); color:var(--down); }
  .notice a { color:inherit; font-weight:600; }
  .notice a, .stat a { display:inline-block; padding-block:.25rem; }

  .pill { display:inline-block; font-size:.8125rem; font-weight:600; padding:.1rem .5rem;
    border-radius:.375rem; background:var(--chip); color:var(--fg); }
  .pill.ok, .pill.live { background:var(--up-bg); color:var(--up); }
  .pill.fail { background:var(--down-bg); color:var(--down); }
  .pill.dry { background:var(--warn-bg); color:var(--warn); }

  .filters { display:flex; flex-wrap:wrap; gap:.75rem; align-items:end; }
  .filters .field { flex:1 1 8rem; }
  .filters .field.wide { flex:3 1 14rem; }
  .field { display:grid; grid-template-columns:minmax(0,1fr); gap:.25rem; min-width:0; }
  .field label { font-size:.875rem; font-weight:600; }
  input:not([type=checkbox]), select { width:100%; min-height:2.75rem; background:var(--bg); color:var(--fg);
    border:1px solid var(--control); border-radius:.5rem; padding:.5rem .65rem; font:inherit; }
  input[type=checkbox] { width:1.25rem; height:1.25rem; margin:.15rem 0 0; flex:none; accent-color:var(--fill); }
  .check { display:flex; gap:.6rem; padding-block:.25rem; }
  .fields { display:grid; grid-template-columns:minmax(0,1fr); gap:1rem; }
  .field .sub { overflow-wrap:anywhere; }
  .mod { color:var(--accent); }
  button { min-height:2.75rem; padding:.5rem 1rem; border-radius:.5rem; cursor:pointer;
    font:inherit; font-weight:600; background:var(--chip); color:var(--fg); border:1px solid var(--control); }
  button:hover { border-color:var(--fg); }
  button.primary { background:var(--fill); color:#fff; border-color:transparent; }
  button.primary:hover { text-decoration:underline; }
  button[aria-disabled=true] { cursor:progress; }

  .posts, .runs { list-style:none; display:grid; }
  .posts > li, .run { border-top:1px solid var(--line); }
  .post { padding-block:1.1rem; display:grid; gap:.6rem; }
  .posts > li:last-child .post, .run:last-child { padding-bottom:0; }
  .quote { white-space:pre-wrap; font-size:1.0625rem; }
  .context { border-left:3px solid var(--control); padding-left:.75rem; color:var(--muted); white-space:pre-wrap; }
  .action { display:inline-flex; align-items:center; gap:.3em; min-height:2.75rem; font-size:.9375rem; }
  .vote-btn[aria-pressed=true][data-vote="1"] { background:var(--up-bg); color:var(--up); border:2px solid currentColor; }
  .vote-btn[aria-pressed=true][data-vote="-1"] { background:var(--down-bg); color:var(--down); border:2px solid currentColor; }
  /* A tick as well as a color. Its alt text is empty: aria-pressed already says it. */
  .vote-btn[aria-pressed=true]::before { content:"✓ "; content:"✓ " / ""; }
  summary { cursor:pointer; padding-block:.35rem; font-size:.9375rem; }
  .facts { display:grid; grid-template-columns:auto 1fr; gap:.25rem 1rem; font-size:.9375rem; padding-block:.35rem; }
  .facts dt { color:var(--muted); }
  .facts dd { overflow-wrap:anywhere; }
  .run { padding-block:.7rem; display:grid; gap:.15rem; overflow-wrap:anywhere; }
  .empty { color:var(--muted); text-align:center; padding:1.75rem 0; }

  table { width:100%; border-collapse:collapse; font-size:.9375rem; }
  th, td { text-align:left; padding:.55rem .25rem; border-bottom:1px solid var(--line); }
  thead th { color:var(--muted); font-size:.875rem; }
  tbody th { font-weight:500; overflow-wrap:anywhere; }
  .num { text-align:right; font-variant-numeric:tabular-nums; }

  .pager { display:flex; flex-wrap:wrap; gap:.5rem; align-items:center; justify-content:center; }
  .pg { display:inline-flex; align-items:center; min-height:2.75rem; padding:.4rem .8rem; border-radius:.5rem;
    border:1px solid var(--control); background:var(--chip); color:var(--fg); text-decoration:none; }
  .pg:hover { border-color:var(--fg); }
  .pg.disabled { background:none; border:1px dashed var(--line); color:var(--muted); }

  #reply-out:empty { display:none; }
  #reply-out { display:grid; gap:.5rem; }
  #reply-out .box { background:var(--bg); border:1px solid var(--line); border-radius:.5rem;
    padding:.75rem; white-space:pre-wrap; }
  #toast { position:fixed; bottom:1.25rem; left:50%; transform:translateX(-50%); z-index:4;
    width:max-content; max-width:calc(100vw - 2rem); display:flex; align-items:center; gap:.75rem;
    background:var(--panel); border:2px solid var(--control); border-radius:.6rem; padding:.6rem 1rem;
    opacity:0; pointer-events:none; }
  #toast.show { opacity:1; pointer-events:auto; }
</style>`;

/** A template literal because it interpolates the server's ESC table; see below. */
const SCRIPT = `<script>
// The escape table is emitted from the server's ESC rather than re-declared, so
// adding an entity there covers the browser too. This escaper guards the reply-to
// panel, which renders attacker-controlled post text.
const ESC = ${JSON.stringify(ESC)};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const $ = (id) => document.getElementById(id);

// Two live regions: results wait for a pause in speech, failures interrupt. A
// failure also stays up until dismissed, since it usually needs acting on.
let toastTimer;
const toast = (msg, failed = false) => {
  clearTimeout(toastTimer);
  $('toast').classList.add('show');
  $('toast-ok').textContent = failed ? '' : msg;
  $('toast-error').textContent = failed ? msg : '';
  $('toast-close').hidden = !failed;
  if (!failed) toastTimer = setTimeout(hideToast, 5000);
};
const hideToast = () => {
  $('toast').classList.remove('show');
  $('toast-ok').textContent = $('toast-error').textContent = '';
  $('toast-close').hidden = true;
};
let failedControl;
$('toast-close').addEventListener('click', () => { hideToast(); failedControl?.focus(); });

const post = async (path, body) => {
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    // An expired Cloudflare Access session redirects to another origin, which
    // fetch reports as a bare network error.
    throw new Error('could not reach the bot. If you have been signed in a while, reload the page to sign in again.');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || 'HTTP ' + res.status);
  return json;
};

// aria-disabled rather than disabled: a disabled button drops keyboard focus.
const busy = async (btn, label, work) => {
  if (btn.getAttribute('aria-disabled') === 'true') return;
  const was = btn.innerHTML;
  btn.setAttribute('aria-disabled', 'true');
  if (label) btn.textContent = label;
  try { await work(); }
  finally { btn.removeAttribute('aria-disabled'); if (label) btn.innerHTML = was; }
};

document.querySelectorAll('.vote-btn').forEach((btn) => {
  btn.addEventListener('click', () => busy(btn, '', async () => {
    const row = btn.closest('.vote');
    // Clicking an active vote clears it.
    const want = btn.getAttribute('aria-pressed') === 'true' ? 0 : Number(btn.dataset.vote);
    try {
      await post('/api/vote', { id: Number(row.dataset.id), vote: want });
      row.querySelectorAll('button').forEach((b) =>
        b.setAttribute('aria-pressed', String(Number(b.dataset.vote) === want)));
      toast(want === 0 ? 'Vote cleared' : want === 1 ? 'Upvote saved' : 'Downvote saved. This line won\\'t be reused.');
    } catch (e) { failedControl = btn; toast('Vote not saved: ' + e.message, true); }
  }));
});

$('reply-to').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const out = $('reply-out');
  busy(form.querySelector('button'), 'Working…', async () => {
    out.innerHTML = '';
    try {
      const j = await post('/api/reply-to', { url: form.url.value.trim(), force: $('reply-force').checked });
      if (!j.ok) throw new Error(j.error);

      if (!j.replied) {
        const why = { empty: 'the post had no usable text',
                      unsafe: 'the post tripped the safety filter',
                      'no-match': 'no lyric line matched (is the corpus embedded?)',
                      'already-answered': 'the bot has already replied to this post' }[j.reason] || j.reason;
        // "already answered" is the one refusal with a deliberate override, so say so
        // here rather than leaving the reader to find the checkbox above.
        const again = j.reason === 'already-answered'
          ? ' Tick <em>Reply again</em> to post a second reply anyway.'
          : '';
        out.innerHTML = '<p><strong>No reply sent:</strong> ' + esc(why) + '.' + again + '</p>' +
          '<div class="box sub">@' + esc(j.target.author) + ': ' + esc(j.target.text) + '</div>';
      } else {
        out.innerHTML = '<p><strong>' + (j.dryRun ? 'Composed (dry run, not published)' : 'Reply published') +
          '</strong> · ' + esc(j.band) + ', “' + esc(j.song) + '”</p>' +
          '<div class="box">' + esc(j.snippet) + '</div>' +
          '<p class="sub">In reply to @' + esc(j.target.author) + ': ' + esc(j.target.text) + '</p>' +
          (j.url ? '<p><a href="' + esc(j.url) +
            '" target="_blank" rel="noopener">Open reply ↗<span class="vh"> (opens in a new tab)</span></a></p>' : '');
      }
    } catch (e) {
      out.innerHTML = '<p><strong class="down">Failed:</strong> ' + esc(e.message) + '</p>';
    }
  });
});

$('settings').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector('button');
  busy(btn, 'Saving…', async () => {
    // Only what was edited. Sending every field would store them all as overrides,
    // so later changes to the deployed defaults would silently stop applying.
    const inputs = [...ev.target.querySelectorAll('input')];
    const changed = inputs.filter((i) => i.value !== i.defaultValue);
    if (changed.length === 0) return toast('Nothing to save: no values were changed.');
    try {
      const j = await post('/api/settings', Object.fromEntries(changed.map((i) => [i.name, i.value])));
      // Show what the server settled on: a cleared field comes back as its default.
      for (const i of inputs) {
        i.value = i.defaultValue = j.settings[i.name];
        i.closest('.field').querySelector('.mod').hidden = !j.overridden.includes(i.name);
      }
      toast('Tuning saved: ' + changed.map((i) => i.name + ' is now ' + i.value).join(', '));
    } catch (e) { failedControl = btn; toast('Tuning not saved: ' + e.message, true); }
  });
});
</script>`;

/**
 * Share of replies where the model actually chose, rather than the reranker's top
 * line being used because nothing usable came back.
 *
 * Worth a tile because a fallback reply reads perfectly fine — you cannot tell from
 * the post that the pick stage did nothing, so without this the LLM could be dead
 * and the only symptom would be slightly worse replies.
 */
function pickHealth(s: Summary): string {
  if (s.replies === 0) return "—";
  return `${Math.round(((s.replies - s.fallbackPicks) / s.replies) * 100)}%`;
}

/**
 * How much of the corpus can produce a passage rather than a lone line.
 *
 * A line harvested before positions existed has `pos = NULL` and will always be
 * quoted alone, however the tuning is set — and there is no way to tell that from
 * the reply itself, which just looks like a short one. Shown as a warning below
 * 100% so the fix (`cf.sh backfill`) is discoverable from the symptom. Not
 * `seed --force` — that re-fetches an arbitrary MusicBrainz subset and may never
 * revisit the songs that need it, which is why the backfill exists.
 */
const passagePct = (c: CorpusSize): number | null =>
  c.lines === 0 ? null : Math.round((c.positioned / c.lines) * 100);

const SECTIONS = [
  ["overview", "Overview"],
  ["posts", "Posts & replies"],
  ["reply", "Reply to a post"],
  ["bands", "Bands"],
  ["tuning", "Tuning"],
  ["runs", "Recent runs"],
] as const;

function overview(d: DashboardData): string {
  const s = d.summary;
  const rated = s.upvotes + s.downvotes;
  const unrated = s.totalPosts - rated;
  const pct = passagePct(d.corpus);
  const failures = `${s.failures24h.toLocaleString()} run${s.failures24h === 1 ? "" : "s"} failed`;

  return `<section id="overview">
    <h2>Overview</h2>
    ${
      s.failures24h > 0
        ? `<p class="notice bad"><strong>${failures} in the last 24 hours.</strong>
           <a href="/dashboard?run=failed#runs">See failed runs</a></p>`
        : ""
    }
    ${
      pct !== null && pct < 100
        ? `<p class="notice"><strong>Only ${pct}% of lyric lines are passage-ready.</strong>
           The rest can only be quoted one line at a time. Fix: <code>./scripts/cf.sh backfill</code></p>`
        : ""
    }
    <dl class="stats">
      ${stat("Last post", when(s.lastPostAt, d.now))}
      ${stat("Posts", s.totalPosts.toLocaleString(), `${s.replies.toLocaleString()} replies, ${s.originals.toLocaleString()} original`)}
      ${stat("Waiting for a rating", unrated.toLocaleString(), unrated > 0 ? '<a href="/dashboard?vote=0#posts">Rate them</a>' : "All rated")}
      ${stat("Approval", rated === 0 ? "—" : `${Math.round((s.upvotes / rated) * 100)}%`, `${s.upvotes.toLocaleString()} up, ${s.downvotes.toLocaleString()} down`)}
      ${stat("Runs, last 24 hours", s.runs24h.toLocaleString(), s.failures24h > 0 ? `<span class="down">${failures}</span>` : "None failed")}
      ${stat("LLM picks", pickHealth(s), "of replies chosen by the model")}
      ${stat("Average rerank score", fmtScore(s.avgRerank))}
      ${stat("Lyric lines", d.corpus.lines.toLocaleString(), pct === null ? "Corpus is empty" : `${pct}% passage-ready`)}
    </dl>
    <details>
      <summary>What these numbers mean</summary>
      <dl class="facts">
        <dt>Approval</dt><dd>Upvotes as a share of everything you have rated.</dd>
        <dt>LLM picks</dt><dd>Replies where the model chose the line, rather than falling back to the
          reranker's top. Replies recorded before 2026-07 read low: a successful structured pick was
          mislabelled as a fallback, and the old rows cannot be told apart after the fact.</dd>
        <dt>Rerank score</dt><dd>How well the quoted line fits the post, from 0 to 1.</dd>
        <dt>Passage-ready</dt><dd>Lines with a stored position, so they can be quoted along with their neighbors.</dd>
      </dl>
    </details>
  </section>`;
}

function postsPanel(d: DashboardData): string {
  const filtered = isFiltered(d.filter);
  const voteParam = d.filter.vote === undefined ? "" : String(d.filter.vote);
  const runQuery = runFilterToQuery(d.runFilter);
  const range = rangeText(d.page);

  return `<section class="panel" id="posts">
    <div class="row">
      <h2>Posts &amp; replies</h2>
      ${range ? `<span class="sub push">${range}</span>` : ""}
    </div>
    <form class="filters" method="get" action="/dashboard#posts" role="search" aria-label="Posts and replies">
      ${preserved(runQuery)}
      <div class="field wide"><label for="q">Search text, band, song or handle</label>
        <input id="q" type="search" name="q" value="${esc(d.filter.search ?? "")}"></div>
      ${select("f-kind", "kind", "Kind", d.filter.kind ?? "", [
        ["", "All kinds"],
        ["reply", "Replies"],
        ["original", "Originals"],
      ])}
      ${select("f-vote", "vote", "Rating", voteParam, [
        ["", "Any rating"],
        ["0", "Unrated"],
        ["1", "👍 Upvoted"],
        ["-1", "👎 Downvoted"],
      ])}
      <button class="primary" type="submit">Filter posts</button>
      ${filtered ? `<a class="action" href="${esc(dashboardHref(runQuery))}#posts">Clear post filters</a>` : ""}
    </form>
    <p class="sub">A downvote also stops that lyric line being reused. Press an active vote again to clear it.</p>
    ${
      d.posts.length === 0
        ? `<p class="empty">${
            filtered
              ? "No posts match this filter."
              : "No posts yet. Run <code>/run/poll</code> or <code>/run/post</code> to generate some."
          }</p>`
        : `<ol class="posts" role="list">${d.posts.map((p) => postItem(p, d.now)).join("")}</ol>`
    }
    ${pager(d)}
  </section>`;
}

function replyPanel(d: DashboardData): string {
  return `<section class="panel" id="reply">
    <h2>Reply to a post</h2>
    <p class="${d.dryRun ? "sub" : ""}" id="reply-mode">${
      d.dryRun
        ? "<strong>Dry run is on:</strong> this composes and records the reply without publishing it."
        : "<strong>The bot is live:</strong> this will publish a real reply to that post."
    }</p>
    <form class="fields" id="reply-to">
      <div class="field"><label for="reply-url">Link to the Bluesky post</label>
        <div class="sub" id="reply-hint">For example https://bsky.app/profile/name.bsky.social/post/3k2a…</div>
        <input id="reply-url" type="url" name="url" required aria-describedby="reply-hint"></div>
      <label class="check"><input type="checkbox" id="reply-force">
        <span>Reply again even if this post was already answered</span></label>
      <div><button class="primary" type="submit" aria-describedby="reply-mode">${
        d.dryRun ? "Compose reply (dry run)" : "Publish reply"
      }</button></div>
    </form>
    <div id="reply-out" aria-live="polite"></div>
  </section>`;
}

function bandsPanel(d: DashboardData): string {
  return `<section class="panel" id="bands">
    <h2>Bands by reception</h2>
    ${
      d.bands.length === 0
        ? '<p class="empty">Bands appear here once the bot has quoted some.</p>'
        : `<table>
      <caption class="vh">Bands ranked by net votes</caption>
      <thead><tr><th scope="col">Band</th><th scope="col" class="num">Posts</th>
        <th scope="col" class="num">Up</th><th scope="col" class="num">Down</th></tr></thead>
      <tbody>${d.bands
        .map(
          (b) =>
            `<tr><th scope="row">${esc(b.band)}</th><td class="num">${b.posts}</td>
             <td class="num">${b.up}</td><td class="num">${b.down}</td></tr>`,
        )
        .join("")}</tbody>
    </table>`
    }
  </section>`;
}

function tuningPanel(d: DashboardData): string {
  return `<section class="panel" id="tuning">
    <h2>Tuning</h2>
    <p class="sub">Changes apply without a redeploy. Clear a field to go back to the deployed default.
      A higher <strong>topN</strong> gives the model more room to pick for wit; a lower one favors
      literal relevance.</p>
    <form class="fields" id="settings">
      ${SETTING_KEYS.map((k) => field(k, d.settings[k], d.overridden.includes(k))).join("")}
      <div><button class="primary" type="submit">Save tuning</button></div>
    </form>
  </section>`;
}

function runsPanel(d: DashboardData): string {
  const postQuery = postFilterToQuery(d.filter);
  const filtered = isRunFiltered(d.runFilter);

  return `<section class="panel" id="runs">
    <h2>Recent runs</h2>
    <form class="filters" method="get" action="/dashboard#runs" aria-label="Filter recent runs">
      ${preserved(postQuery)}
      ${select("f-run-kind", "runKind", "Job", d.runFilter.kind ?? "", [
        ["", "All jobs"],
        ...d.runKinds.map((k) => [k, k] as [string, string]),
      ])}
      ${select("f-run", "run", "Outcome", d.runFilter.ok === undefined ? "" : d.runFilter.ok ? "ok" : "failed", [
        ["", "Any outcome"],
        ["ok", "Succeeded"],
        ["failed", "Failed"],
      ])}
      <button class="primary" type="submit">Filter runs</button>
      ${filtered ? `<a class="action" href="${esc(dashboardHref(postQuery))}#runs">Clear run filters</a>` : ""}
    </form>
    ${
      d.runs.length === 0
        ? `<p class="empty">${filtered ? "No runs match this filter." : "No runs recorded yet."}</p>`
        : `<ol class="runs" role="list">${d.runs.map((r) => runItem(r, d.now)).join("")}</ol>`
    }
  </section>`;
}

export function renderDashboard(d: DashboardData): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${BOT.name} · dashboard</title>
${STYLES}
</head><body>
<a class="skip" href="#content">Skip to content</a>
<header class="wrap masthead row">
  <h1><span aria-hidden="true">🎸 </span>${BOT.name}</h1>
  <span class="pill ${d.dryRun ? "dry" : "live"}">${d.dryRun ? "DRY RUN" : "LIVE"}</span>
  <span class="sub push">Model: ${esc(d.textModel)}</span>
</header>
<nav class="sections" aria-label="Sections"><ul class="wrap">
  ${SECTIONS.map(([id, label]) => `<li><a href="#${id}">${esc(label)}</a></li>`).join("")}
</ul></nav>
<main class="wrap" id="content" tabindex="-1">
  ${overview(d)}
  <div class="columns">
    ${postsPanel(d)}
    <div class="side">
      ${replyPanel(d)}
      ${bandsPanel(d)}
      ${tuningPanel(d)}
      ${runsPanel(d)}
    </div>
  </div>
</main>
<div id="toast"><span id="toast-ok" role="status"></span><span id="toast-error" role="alert"></span>
  <button type="button" id="toast-close" hidden>Dismiss</button></div>
${SCRIPT}
</body></html>`;
}
