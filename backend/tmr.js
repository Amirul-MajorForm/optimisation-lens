const TMR_BASE = process.env.TMR_BASE_URL || 'https://api.twominutereports.com/v1';

export const TEAM_ID = process.env.TMR_TEAM_ID || '019d0ca3-ce95-7387-a650-5e055605107a';

import { currentClient, live } from './clients.js';

// The selected client's setup (see clients.js). These read as plain objects /
// arrays but always reflect the client of the current request.
export const MARKETS = live(() => currentClient().markets);
export const ACCOUNTS = live(() => currentClient().accounts);
export const AMAZON_ACCOUNTS = live(() => currentClient().amazon, true);
export const CPAS_ACCOUNTS = live(() => currentClient().cpas);
export const CPAS_MARKET = live(() => currentClient().cpasMarket);

// All accounts per platform across every market (for single bulk query),
// plus accounts not tied to one market (e.g. a client's second account)
const allAccountsCache = new Map();
export const ALL_ACCOUNTS = live(() => {
  const c = currentClient();
  if (!allAccountsCache.has(c.id)) {
    allAccountsCache.set(c.id, Object.fromEntries(['tiktok', 'meta', 'google'].map(platform => [platform,
      [...new Set([...Object.values(c.accounts[platform] || {}), ...(c.extraAccounts?.[platform] || [])])]])));
  }
  return allAccountsCache.get(c.id);
});

// Brand-account campaigns (any platform) containing "_Sales_" or "_Conversion_"
// belong under Commerce Lens. Case-insensitive; the underscores are required,
// so "_Conversions_" (plural) or a name ending in "_Sales" does not match.
// A row belongs to Commerce Lens if its name matches the rule above, or it is a
// TikTok GMV Max campaign (has GMV cost / orders / revenue), whatever its name,
// e.g. SG_PP-All_TikTok_In-Feed_Conversions_Revenue_EN Oct 2026.
// Works on raw TMR rows (ttads_gmv_cost) and normalised rows (gmv_cost).
export function isCommerceRow(row) {
  if (isCommerceCampaign(row?.campaign_name)) return true;
  return ['gmv_cost', 'gmv_orders', 'gmv_gross_revenue'].some(k => parseFloat(row?.[k] ?? row?.[`ttads_${k}`]) > 0);
}

// Also commerce by name: TikTok GMV Max ("GMV") and Google Shopping ("Shopping")
// campaigns, even in a period where they report no GMV / conversion data.
export function isCommerceCampaign(name) {
  return /_(sales|conversion)_|gmv|shopping/i.test(name || '');
}

export function getDateRange(days) {
  const now = new Date();
  const end   = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - days + 1));
  return { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
}

// All TMR requests (any user) go through one queue: at most TMR_LANES run at
// once, they start at least TMR_GAP_MS apart, and stay under TMR's run-query
// per-minute limit (avoids 429s).
//
// The queue is prioritised so what a user just clicked is never stuck behind
// background work:
//   PRIORITY.user       0  a chart the user just opened
//   PRIORITY.normal     1  tables, Commerce Lens, goals
//   PRIORITY.background 2  previous-period goal trend
export const PRIORITY = { user: 0, normal: 1, background: 2 };

const TMR_GAP_MS = 1500;
const TMR_MAX_PER_MIN = 14;
const pending = [];
let seq = 0;
let lastStart = 0;
const recentStarts = [];

export function queryTMR(apiKey, teamId, body, { priority = PRIORITY.normal } = {}) {
  return new Promise((resolve, reject) => {
    pending.push({ priority, seq: seq++, apiKey, teamId, body, resolve, reject });
    pump();
  });
}

// Per-minute request budget by priority: background work can never use up the
// whole TMR allowance, so there is always room for what a user just clicked.
const LIMIT_BY_PRIORITY = { 0: TMR_MAX_PER_MIN, 1: 12, 2: 9 };

// Up to TMR_LANES requests run at once, so one slow or hanging query (e.g. a
// platform timing out at TMR for 60s) can't hold up every other request. The
// per-minute budget and the gap between starts still apply across all lanes.
const TMR_LANES = Number(process.env.TMR_CONCURRENCY) || 2;
let running = 0;
let picking = false;
async function pump() {
  if (picking || running >= TMR_LANES || !pending.length) return;
  picking = true;
  let job = null;
  try {
    while (!job) {
      const gap = lastStart + TMR_GAP_MS - Date.now();
      if (gap > 0) await new Promise(r => setTimeout(r, gap));
      while (recentStarts.length && Date.now() - recentStarts[0] > 60000) recentStarts.shift();
      if (!pending.length) return;
      // Most urgent job that still fits its per-minute budget
      pending.sort((x, y) => x.priority - y.priority || x.seq - y.seq);
      const idx = pending.findIndex(j => recentStarts.length < (LIMIT_BY_PRIORITY[j.priority] ?? TMR_MAX_PER_MIN));
      if (idx >= 0) { job = pending.splice(idx, 1)[0]; break; }
      // Nothing fits: wait for a slot, re-checking often so a request that
      // arrives meanwhile (e.g. a chart the user just opened) is picked up at once
      const untilFree = recentStarts[0] + 60000 - Date.now() + 50;
      await new Promise(r => setTimeout(r, Math.max(50, Math.min(untilFree, 500))));
    }
    lastStart = Date.now();
    recentStarts.push(lastStart);
    running++;
    if (pending.length) console.log(`[TMR] queue: ${pending.length} waiting (running priority ${job.priority}, ${running} in flight, ${recentStarts.length} used this minute)`);
  } finally {
    picking = false;
  }
  runJob(job);
  pump(); // fill the other lane
}

async function runJob(job) {
  try { job.resolve(await queryTMRDirect(job.apiKey, job.teamId, job.body)); }
  catch (err) {
    // The ad platform's connection at TMR is briefly down ("try again shortly"):
    // retry once, 8s later, without holding a lane meanwhile
    if (err.status === 503 && !job.retried) {
      console.warn('[TMR] 503 provider unavailable, retrying once in 8s');
      setTimeout(() => { pending.push({ ...job, retried: true, seq: seq++ }); pump(); }, PROVIDER_RETRY_MS);
    } else job.reject(err);
  } finally {
    running--;
    pump();
  }
}

// TMR stops a query after ~60s (HTTP 504); give up slightly later so a stalled
// connection can never block the request queue (and the cache) indefinitely.
const TMR_TIMEOUT_MS = Number(process.env.TMR_TIMEOUT_MS) || 75000;
const PROVIDER_RETRY_MS = 8000;

async function queryTMRDirect(apiKey, teamId, body, attempt = 0) {
  const t0 = Date.now();
  const label = `${body.accounts?.[0]?.split('_')[0]} x${body.accounts?.length} ${body.dateRange?.startDate}..${body.dateRange?.endDate}`;
  let res;
  try {
    res = await fetch(`${TMR_BASE}/teams/${teamId}/data/run-query`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TMR_TIMEOUT_MS),
    });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      console.error(`[TMR] timeout after ${TMR_TIMEOUT_MS / 1000}s: ${label}`);
      const e = new Error(`Two Minute Reports did not respond within ${TMR_TIMEOUT_MS / 1000}s — try again or pick a shorter date range`);
      e.status = 504;
      throw e;
    }
    throw err;
  }
  console.log(`[TMR] ${res.status} in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${label}`);
  if (res.status === 429 && attempt < 3) {
    const wait = (attempt + 1) * 12000; // 12s, 24s, 36s
    console.warn(`[TMR] 429 rate limit, retrying in ${wait}ms (attempt ${attempt + 1})`);
    await new Promise(r => setTimeout(r, wait));
    return queryTMRDirect(apiKey, teamId, body, attempt + 1);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    console.error(`[TMR] ${res.status}:`, text.slice(0, 300));

    let msg = `TMR API ${res.status}`;
    try { const e = JSON.parse(text); msg = e.error?.message || e.message || msg; } catch {}
    const e = new Error(res.status === 504
      ? 'Two Minute Reports timed out on this query (504) — try a shorter date range'
      : res.status === 503
        ? "Two Minute Reports couldn't reach this ad platform just now (its connection was temporarily unavailable)"
        : msg);
    e.status = res.status;
    throw e;
  }
  return res.json();
}

// Detect market from the first known market code in the campaign name,
// e.g. "SG_TikTok_..." or "(cancelled)TH_PP-All_..." -> "sg" / "th".
// Falls back to SG when no known code is found.
export function detectMarket(campaignName) {
  const custom = currentClient().detectMarket;
  if (custom) return custom(campaignName);
  const re = /(?:^|[^A-Za-z])([A-Za-z]{2})_/g;
  let m;
  while ((m = re.exec(campaignName || '')) !== null) {
    const key = m[1].toLowerCase();
    if (MARKETS[key]) return key;
  }
  return 'sg';
}

export function splitByMarket(tmrResponse) {
  const buckets = Object.fromEntries(Object.keys(MARKETS).map(k => [k, []]));
  for (const row of (tmrResponse?.data || [])) {
    buckets[detectMarket(row.campaign_name)].push(row);
  }
  return buckets;
}

// Normalise one TMR row: strip connector prefixes, unify spend / orders /
// revenue across sources, and derive rate metrics.
export function normalizeRow(row) {
  // Strip connector prefixes from prefixed field ids (ttads_reach -> reach)
  const out = Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k.replace(/^(ttads|fads|gadw|amazonads)_/, ''), v])
  );
  if ('amount_spent' in out) { out.spend = out.amount_spent; delete out.amount_spent; }
  // TikTok GMV Max campaigns report spend only as gmv_cost
  if (!(parseFloat(out.spend) > 0) && parseFloat(out.gmv_cost) > 0) out.spend = out.gmv_cost;
  // Amazon names its spend "cost" (requested as a fallback to amount_spent)
  if (!(parseFloat(out.spend) > 0) && parseFloat(out.cost) > 0) out.spend = out.cost;
  // One orders / revenue field across sources (first one with data wins)
  const firstNum = keys => { for (const k of keys) { const n = parseFloat(out[k]); if (n > 0) return n; } return 0; };
  // signup_start: MoveRepeat's Meta "Sign up start" (from Meta Results, see server.js)
  out.orders  = firstNum(['signup_start', 'gmv_orders', 'collab_action_omni_purchase', 'all_purchases', 'conversions', 'metrics_conversions', 'total_purchases']);
  out.revenue = firstNum(['gmv_gross_revenue', 'collab_ads_value_omni_purchase', 'purchase_conversions_all', 'metrics_conversions_value', 'total_sales']);
  // One landing-page-view field across platforms (TikTok / Meta name it differently)
  if (out.landing_page_views == null) out.landing_page_views = out.total_landing_page_view ?? out.website_fb_landing_page_views;
  // Average watch time (seconds per video play): TikTok average_video_play,
  // Meta video_average_watch_time (Meta rounds it to whole seconds). Kept with
  // its play count so totals can be re-weighted: sum(avg x plays) / sum(plays).
  {
    const avg = parseFloat(out.average_video_play ?? out.video_average_watch_time);
    const plays = parseFloat(out.video_play_actions) || 0;
    out.avg_watch_time = isFinite(avg) && plays > 0 ? avg : null;
    out.watch_time_total = out.avg_watch_time != null ? avg * plays : 0;
    out.watch_plays = out.avg_watch_time != null ? plays : 0;
  }
  // Derive rate metrics per row (TMR doesn't return these at row level)
  const sp  = parseFloat(out.spend) || 0;
  const imp = parseFloat(out.impressions) || 0;
  const cl  = parseFloat(out.clicks) || 0;
  // null (shown as "—") when there is nothing to divide by, e.g. GMV Max
  // campaigns that report no impressions
  if (!out.ctr || out.ctr === 0) out.ctr = imp > 0 ? (cl / imp) * 100        : null;
  if (!out.cpm || out.cpm === 0) out.cpm = imp > 0 ? (sp / imp) * 1000       : null;
  if (!out.cpc || out.cpc === 0) out.cpc = cl  > 0 ?  sp / cl                : null;
  out.roas = sp > 0 && out.revenue > 0 ? out.revenue / sp : null;
  out.cpa  = out.orders > 0 && sp > 0 ? sp / out.orders : null;
  // Leads (Meta "Leads (all)"): MoveRepeat's lead campaigns
  out.leads = parseFloat(out.lead) || 0;
  out.cpl   = out.leads > 0 && sp > 0 ? sp / out.leads : null;
  return out;
}

export function parsePlatformResult(tmrResponse) {
  const rows = (tmrResponse?.data || []).map(normalizeRow);

  const campaigns = rows
    // Also keep campaigns with no spend this period but attributed revenue (late
    // conversions), so platform totals always equal the sum of the rows shown
    .filter(r => r.campaign_name && (parseFloat(r.spend || 0) > 0 || r.revenue > 0))
    .sort((a, b) => (parseFloat(b.spend) || 0) - (parseFloat(a.spend) || 0));

  // Compute totals from rows (additive metrics summed; rates derived)
  const sum = (key) => rows.reduce((s, r) => s + (parseFloat(r[key]) || 0), 0);
  const spendTotal = sum('spend');
  const impTotal   = sum('impressions');
  const clickTotal = sum('clicks');

  const total = {
    spend:              spendTotal,
    impressions:        impTotal,
    clicks:             clickTotal,
    video_play_actions: sum('video_play_actions'),
    reach:              sum('reach'),
    video_views:        sum('video_views'),
    landing_page_views: sum('landing_page_views'),
    video_watched_6s:   sum('video_watched_6s'),
    video_thruplay_watched_actions: sum('video_thruplay_watched_actions'),
    engaged_view_15s:   sum('engaged_view_15s'),
    avg_watch_time:     sum('watch_plays') > 0 ? sum('watch_time_total') / sum('watch_plays') : null,
    orders:             sum('orders'),
    leads:              sum('leads'),
    cpl:                sum('leads') > 0 ? spendTotal / sum('leads') : null,
    revenue:            sum('revenue'),
    roas: spendTotal > 0 && sum('revenue') > 0 ? sum('revenue') / spendTotal : null,
    cpa:  sum('orders') > 0 ? spendTotal / sum('orders') : null,
    ctr:  impTotal   > 0 ? (clickTotal / impTotal) * 100        : null,
    cpm:  impTotal   > 0 ? (spendTotal / impTotal) * 1000       : null,
    cpc:  clickTotal > 0 ?  spendTotal / clickTotal             : null,
  };

  return { campaigns, total };
}
