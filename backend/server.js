import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync } from 'fs';
import { loadGoalSheet, scoreGoals, previousRange } from './goals.js';
import { normalizeRow } from './tmr.js';
import { groupSales } from './sales.js';
import { loadPacing, platformLink } from './pacing.js';
import { currentClient, runWithClient, CLIENTS, REAL_CLIENTS } from './clients.js';
import { demoQuery, DEMO_TRANSLATIONS } from './demo.js';
import { PRIORITY, CPAS_MARKET, detectMarket, TEAM_ID, MARKETS, ACCOUNTS, ALL_ACCOUNTS, CPAS_ACCOUNTS, AMAZON_ACCOUNTS, isCommerceCampaign, isCommerceRow, queryTMR, parsePlatformResult, splitByMarket, getDateRange } from './tmr.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;
const TMR_API_KEY = process.env.TMR_API_KEY;

// In-memory cache: key → { ts, data, promise }
const dashCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 min

function getCached(key) {
  const e = dashCache.get(key);
  if (!e) return null;
  if (Date.now() - e.ts > (e.ttl ?? CACHE_TTL)) { dashCache.delete(key); return null; }
  return e;
}

// Cache results for CACHE_TTL and share one in-flight fetch between callers
async function cached(key, fetchFn, ttl = CACHE_TTL) {
  key = `${currentClient().id}:${key}`; // clients never share cached data
  const hit = getCached(key);
  if (hit?.data)    return hit.data;
  if (hit?.promise) return hit.promise;
  const promise = fetchFn();
  dashCache.set(key, { ts: Date.now(), promise, data: null });
  try {
    const data = await promise;
    // Something did not load this time (data.notes): keep it a minute only, so a refresh retries
    const keep = Array.isArray(data?.notes) && data.notes.length ? Math.min(ttl, 60 * 1000) : ttl;
    dashCache.set(key, { ts: Date.now(), data, promise: null, ttl: keep });
    return data;
  } catch (err) {
    dashCache.delete(key);
    throw err;
  }
}

function resolveDateRange(query) {
  const { dateRange: drParam = '7', startDate, endDate } = query;
  // Custom ranges and calendar presets (MTD, QTD, this/last month) arrive as explicit dates
  const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  if (isDate(startDate) && isDate(endDate) && startDate <= endDate) return { startDate, endDate };
  const days = Math.min(Math.max(parseInt(drParam) || 7, 1), 365);
  return getDateRange(days);
}

// opts.dimensions defaults to per-campaign rows; opts.filters narrows the query
// The demo client's queries are answered in-process (demo.js): instant, no TMR
const queryOnce = (accounts, metrics, dateRange, { dimensions = ['campaign_name'], filters, priority } = {}) => currentClient().demo
  ? Promise.resolve(demoQuery({ accounts, metrics, dimensions, dateRange, filters }))
  : queryTMR(TMR_API_KEY, TEAM_ID, {
  accounts,
  dimensions,
  metrics,
  dateRange,
  ...(filters?.length ? { filters } : {}),
  // TMR only sorts by a field the query asks for: spend when it is requested,
  // else the first metric (e.g. the conversion-action and Results queries)
  sort: dimensions.includes('date')
    ? [{ fieldId: 'date', direction: 'asc' }]
    : [{ fieldId: metrics.includes('amount_spent') || !metrics.length ? 'amount_spent' : metrics[0], direction: 'desc' }],
}, { priority });

const DAY = 86400000;

// Give up waiting on a query after `ms` (reported as a partial error), so one
// slow source cannot hold a whole response past the hosting gateway's limit
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} took longer than ${Math.round(ms / 1000)}s`)), ms); }),
  ]);
}
const isoDay = t => new Date(t).toISOString().slice(0, 10);

// Sum rows that share the same dimension values (results of split queries). All
// metrics we request are additive except reach, which is slightly overstated
// when a single campaign's date range had to be split, and average watch time,
// which is re-weighted by video plays (never summed).
const ADSET_DIMS = ['fads_adset_name', 'ttads_adgroup_name', 'gadw_ad_group_name', 'adset_name', 'adgroup_name', 'ad_group_name',
  'gadw_ad_group_ad_ad_id', 'ad_group_ad_ad_id', 'gadw_ad_group_ad_ad_name', 'ad_group_ad_ad_name', 'gadw_ad_group_ad_ad_type', 'ad_group_ad_ad_type',
  'amazonads_targeting_expression',
  // Search Lens
  'gadw_search_term_view_search_term', 'gadw_segments_keyword_info_text', 'gadw_segments_keyword_info_match_type',
  'gadw_ad_group_criterion_keyword_text', 'gadw_ad_group_criterion_match_type', 'gadw_ad_group_criterion_quality_info_quality_score',
  'amazonads_search_term', 'gadw_segments_conversion_action_name', 'fads_result_values_performance_indicator'];
const DIMENSION_KEYS = ['campaign_name', 'date', 'year_month', 'ad_name', ...ADSET_DIMS];
const WEIGHTED_AVG = { fads_video_average_watch_time: 'fads_video_play_actions', ttads_average_video_play: 'ttads_video_play_actions',
  gadw_metrics_search_impression_share: 'impressions',
  // Search Lens headroom (campaign level): shares are re-weighted, never summed
  gadw_metrics_search_budget_lost_impression_share: 'impressions', gadw_metrics_search_rank_lost_impression_share: 'impressions',
  gadw_metrics_search_top_impression_share: 'impressions', gadw_metrics_search_absolute_top_impression_share: 'impressions',
  gadw_metrics_search_click_share: 'clicks' };
function mergeRows(...results) {
  const byName = new Map();
  for (const r of results.flatMap(x => x?.data || [])) {
    const key = DIMENSION_KEYS.map(k => r[k] ?? '').join('|');
    const prev = byName.get(key);
    if (!prev) { byName.set(key, { ...r }); continue; }
    // Weighted averages first, while both rows still hold their own play counts
    for (const [avg, w] of Object.entries(WEIGHTED_AVG)) {
      if (!(avg in r) && !(avg in prev)) continue;
      const a1 = parseFloat(prev[avg]), w1 = parseFloat(prev[w]) || 0;
      const a2 = parseFloat(r[avg]),    w2 = parseFloat(r[w]) || 0;
      const num = (isFinite(a1) ? a1 * w1 : 0) + (isFinite(a2) ? a2 * w2 : 0);
      const den = (isFinite(a1) ? w1 : 0) + (isFinite(a2) ? w2 : 0);
      prev[avg] = den > 0 ? num / den : null;
    }
    for (const [k, v] of Object.entries(r)) {
      if (k in WEIGHTED_AVG) continue;
      if (DIMENSION_KEYS.includes(k)) continue;
      const n = parseFloat(v);
      if (isFinite(n)) prev[k] = (parseFloat(prev[k]) || 0) + n;
    }
  }
  return { data: [...byName.values()] };
}

// Some metrics cannot be summed over a multi-day range (TikTok rejects "Reach"
// with "... was aggregated which can give out exaggerated results").
const NON_ADDITIVE = ['ttads_reach', 'fads_reach'];

// If TMR still returns 504 (~60s, and every failed attempt costs that minute),
// splitting is bounded:
//   1. several accounts -> one query per account
//   2. one account      -> its date range in two halves (once)
// Results are merged by campaign name.
// Ranges longer than this are queried in chunks up front: one month across all
// accounts takes ~10s, while 60-90 day ranges risk TMR's 60s limit (504).
const MAX_CHUNK_DAYS = 31;

function chunkRange({ startDate, endDate }) {
  const chunks = [];
  const end = Date.parse(endDate);
  for (let s = Date.parse(startDate); s <= end; s += MAX_CHUNK_DAYS * DAY) {
    chunks.push({ startDate: isoDay(s), endDate: isoDay(Math.min(end, s + (MAX_CHUNK_DAYS - 1) * DAY)) });
  }
  return chunks;
}

async function makeQuery(accounts, metrics, dateRange, opts = {}) {
  if (!accounts?.length) return { data: [] }; // e.g. a client with no TikTok / Amazon / CPAS
  const chunks = opts.chunk === false ? [dateRange] : chunkRange(dateRange);
  if (chunks.length === 1) return makeQuerySplit(accounts, metrics, dateRange, opts);
  const parts = [];
  for (const chunk of chunks) parts.push(await makeQuerySplit(accounts, metrics, chunk, opts));
  return mergeRows(...parts);
}

async function makeQuerySplit(accounts, metrics, dateRange, opts = {}) {
  const { split = true } = opts;
  try {
    return await queryOnce(accounts, metrics, dateRange, opts);
  } catch (err) {
    const dropped = metrics.filter(m => NON_ADDITIVE.includes(m));
    const unknown = [...String(err.message).matchAll(/Unknown field "([^"]+)"/gi)].map(m => m[1])
      .filter(f => metrics.includes(f) && !CORE_FIELDS.includes(f));
    const suggestion = String(err.message).match(/Unknown field "([^"]+)"[^"]*Did you mean "([^"]+)"/i);
    if (err.status === 400 && suggestion && !opts.suggested) {
      const [, bad, good] = suggestion;
      console.warn(`[TMR] field ${bad} -> ${good} (TMR suggestion), retrying`);
      const swap = list => list?.map(f => (f === bad ? good : f));
      const filters = opts.filters?.map(f => (f.fieldId === bad ? { ...f, fieldId: good } : f));
      return makeQuerySplit(accounts, swap(metrics), dateRange, { ...opts, dimensions: swap(opts.dimensions), filters, suggested: true });
    }
    if (err.status === 400 && unknown.length) {
      console.warn(`[TMR] dropping unknown field(s) ${unknown.join(', ')} and retrying`);
      return makeQuerySplit(accounts, metrics.filter(m => !unknown.includes(m)), dateRange, opts);
    }
    if (/aggregated/i.test(err.message) && dropped.length) {
      console.warn(`[TMR] ${dropped.join(', ')} cannot be aggregated for this range — retrying without it`);
      return makeQuerySplit(accounts, metrics.filter(m => !dropped.includes(m)), dateRange, opts);
    }
    if (err.status !== 504 || !split) throw err;

    if (accounts.length > 1) {
      console.warn(`[TMR] 504 — retrying ${accounts.length} accounts one at a time`);
      const parts = [];
      for (const acc of accounts) parts.push(await makeQuerySplit([acc], metrics, dateRange, opts));
      return mergeRows(...parts);
    }
    const s = Date.parse(dateRange.startDate), e = Date.parse(dateRange.endDate);
    const days = Math.round((e - s) / DAY) + 1;
    if (days < 2) throw err;
    const half = Math.floor(days / 2);
    console.warn(`[TMR] 504 — splitting ${days}-day range for ${accounts[0]} in two`);
    const first  = await makeQuerySplit(accounts, metrics, { startDate: dateRange.startDate, endDate: isoDay(s + (half - 1) * DAY) }, { ...opts, split: false });
    const second = await makeQuerySplit(accounts, metrics, { startDate: isoDay(s + half * DAY), endDate: dateRange.endDate }, { ...opts, split: false });
    return mergeRows(first, second);
  }
}

// TMR field ids: amount_spent, impressions and clicks are common fields shared by
// every connector; platform-specific fields must carry the connector prefix
// (e.g. ttads_video_play_actions). parsePlatformResult strips the prefix again.
// Landing page views feed the CPLV column for traffic campaigns
// Orders / revenue feed ROAS and CPA in Commerce Lens:
//   TikTok GMV Max: spend is only reported as gmv_cost (amount_spent is blank)
//   Meta brand:     purchases (all) / purchase value (all)
//   Google:         conversions / conversion value
//   Meta CPAS:      collaborative-ads purchases / purchase value (CPAS_METRICS)
// Average watch time is per video play on both platforms, so the plays are
// fetched alongside it to re-weight it when rows are combined
const META_METRICS   = ['amount_spent', 'impressions', 'clicks', 'fads_reach', 'fads_video_views', 'fads_website_fb_landing_page_views',
                        'fads_all_purchases', 'fads_purchase_conversions_all', 'fads_video_thruplay_watched_actions',
                        'fads_video_play_actions', 'fads_video_average_watch_time', 'fads_lead'];
// Views campaigns: Meta 3s views (video_views) + ThruPlays; TikTok 6s views + 15s focused views
const TIKTOK_METRICS = ['amount_spent', 'impressions', 'clicks', 'ttads_video_play_actions', 'ttads_reach', 'ttads_total_landing_page_view',
                        'ttads_gmv_cost', 'ttads_gmv_orders', 'ttads_gmv_gross_revenue', 'ttads_video_watched_6s', 'ttads_engaged_view_15s', 'ttads_average_video_play'];
const GOOGLE_METRICS = ['amount_spent', 'impressions', 'clicks', 'conversions', 'gadw_metrics_conversions_value'];
// Amazon Ads: ad orders / ad sales (Amazon's default attribution); cost is a
// fallback in case amount_spent is not mapped for Amazon
const AMAZON_METRICS = ['amount_spent', 'impressions', 'clicks', 'amazonads_cost', 'amazonads_total_purchases', 'amazonads_total_sales'];
const CPAS_METRICS   = ['amount_spent', 'impressions', 'clicks', 'fads_reach', 'fads_video_views',
                        'fads_collab_action_omni_purchase', 'fads_collab_ads_value_omni_purchase'];

// Fields every query needs; any other field TMR rejects as unknown is dropped
// and the query retried, so one bad optional field never breaks a whole tab.
const CORE_FIELDS = ['amount_spent', 'impressions', 'clicks'];

// Goal tracking needs heavier metrics (landing page views, 6-second views,
// ThruPlays). They are fetched separately, only for accounts that have goals,
// so the main Brand/Commerce queries stay fast.
const GOAL_METRICS = {
  tiktok: ['amount_spent', 'impressions', 'clicks', 'ttads_total_landing_page_view', 'ttads_video_watched_6s'],
  meta:   ['amount_spent', 'impressions', 'clicks', 'fads_website_fb_landing_page_views', 'fads_video_thruplay_watched_actions'],
  google: ['amount_spent', 'impressions', 'clicks'],
};

function requireKey(res) {
  if (TMR_API_KEY || currentClient().demo) return true;
  res.status(500).json({ error: 'TMR_API_KEY not set in .env — add TMR_API_KEY=your_key' });
  return false;
}

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json());
// Every API request runs for one client (?client=..., default OATSIDE)
app.use('/api', (req, _res, next) => runWithClient(String(req.query.client || ''), next));

app.get('/health', (_req, res) => res.json({ ok: true }));


// Some clients count only one Google conversion action (MoveRepeat: purchase
// success, not the purchase page view). Re-reads the Google rows' conversions
// and conversion value from a conversion-action breakdown with the same
// dimensions (one extra request), keeping only the matching action.
async function applyGoogleConversionAction(raw, range, opts = {}) {
  const rule = currentClient().googleConversionAction;
  if (!rule || !raw?.data?.length) return raw;
  const dims = opts.dimensions || ['campaign_name'];
  const actRaw = await makeQuery(ALL_ACCOUNTS.google, ['conversions', 'gadw_metrics_conversions_value'], range,
    { ...opts, dimensions: [...dims, 'gadw_segments_conversion_action_name'] });
  const key = r => dims.map(d => r[d] ?? r[d.replace(/^(ttads|fads|gadw|amazonads)_/, '')] ?? '').join('|');
  const by = new Map();
  for (const r of actRaw?.data || []) {
    if (!rule.test(String(r.gadw_segments_conversion_action_name ?? r.segments_conversion_action_name ?? ''))) continue;
    const a = by.get(key(r)) || { c: 0, v: 0 };
    a.c += parseFloat(r.conversions) || 0;
    a.v += parseFloat(r.gadw_metrics_conversions_value) || 0;
    by.set(key(r), a);
  }
  return { ...raw, data: raw.data.map(r => { const a = by.get(key(r)) || { c: 0, v: 0 }; return { ...r, conversions: a.c, gadw_metrics_conversions_value: a.v }; }) };
}

// Some clients count a Meta custom conversion that TMR cannot return by name
// (MoveRepeat: Yoga Movement "Sign up start"). Meta "Results" counts each ad
// set's optimisation event, so the rows get a `signup_start` count from Results
// where the result type is that conversion (one extra request). On any failure
// the rows are left as they were.
async function applyMetaResultsConversion(raw, range, opts = {}) {
  const rule = currentClient().metaResultsConversion;
  if (!rule || !(raw?.data || []).some(r => rule.campaign.test(r.campaign_name || ''))) return raw;
  const dims = opts.dimensions || ['campaign_name'];
  let resRaw;
  try {
    resRaw = await makeQuery(ALL_ACCOUNTS.meta, ['fads_results'], range, { ...opts, dimensions: [...dims, 'fads_result_values_performance_indicator'] });
  } catch (err) { console.warn('[meta results]', err.message); return raw; }
  const key = r => dims.map(d => r[d] ?? r[d.replace(/^(ttads|fads|gadw|amazonads)_/, '')] ?? '').join('|');
  const by = new Map();
  for (const r of resRaw?.data || []) {
    const indicator = String(r.fads_result_values_performance_indicator ?? r.result_values_performance_indicator ?? '');
    if (!rule.campaign.test(r.campaign_name || '') || !rule.indicator.test(indicator)) continue;
    by.set(key(r), (by.get(key(r)) || 0) + (parseFloat(r.fads_results ?? r.results) || 0));
  }
  return { ...raw, data: raw.data.map(r => (rule.campaign.test(r.campaign_name || '') ? { ...r, fads_signup_start: by.get(key(r)) || 0 } : r)) };
}

// Brand Lens: non-CPAS accounts. Campaigns containing "_Sales_" or "_Conversion_"
// are split out into `commerceCampaigns` so Commerce Lens can show them
// without another TMR request.
// Brand data for one date range (3 TMR requests, cached and shared by
// /api/dashboard and /api/goals).
const BRAND_PLATFORM_TIMEOUT = Number(process.env.BRAND_PLATFORM_TIMEOUT_MS) || 90 * 1000;
function fetchBrand(dateRangeObj, ttl = CACHE_TTL) {
  return cached(`brand_${dateRangeObj.startDate}_${dateRangeObj.endDate}`, async () => {
    // 3 requests total — one per platform, all markets combined (queued in tmr.js).
    // Each platform loads on its own with a time limit: if one fails (e.g. Meta's
    // connection at TMR is down) the others still show, with a note, instead of
    // the whole page waiting and then failing.
    const notes = [];
    // (each platform's answer is cached on its own, so one that arrives after the
    // time limit is still there, instantly, on the next refresh)
    const range = `${dateRangeObj.startDate}_${dateRangeObj.endDate}`;
    const load = (label, fn) => withTimeout(cached(`brandraw_${label}_${range}`, fn, ttl), BRAND_PLATFORM_TIMEOUT, label)
      .catch(err => { notes.push(`${label}: ${err.message}`); console.error('[brand]', label, err.message); return { data: [] }; });
    const [ttRaw, metaRaw, googleRaw] = await Promise.all([
      load('TikTok', () => makeQuery(ALL_ACCOUNTS.tiktok, TIKTOK_METRICS, dateRangeObj)),
      load('Meta', async () => applyMetaResultsConversion(await makeQuery(ALL_ACCOUNTS.meta, META_METRICS, dateRangeObj), dateRangeObj)),
      load('Google', async () => applyGoogleConversionAction(await makeQuery(ALL_ACCOUNTS.google, GOOGLE_METRICS, dateRangeObj), dateRangeObj)),
    ]);
    const failed = notes.length;
    const has = p => (ALL_ACCOUNTS[p] || []).length > 0;
    if (failed && failed >= ['tiktok', 'meta', 'google'].filter(has).length) {
      throw new Error(`Two Minute Reports did not return data for any platform. ${notes.join(' · ')}`);
    }

    // Split each platform's rows into per-market buckets
    const split = { tiktok: splitByMarket(ttRaw), meta: splitByMarket(metaRaw), google: splitByMarket(googleRaw) };

    const markets = Object.fromEntries(
      Object.entries(MARKETS).map(([code, cfg]) => {
        const brand = {}, commerceCampaigns = {};
        for (const platform of ['tiktok', 'meta', 'google']) {
          const rows = split[platform][code];
          const currency = cfg.currency[platform];
          brand[platform] = { ...parsePlatformResult({ data: rows.filter(r => !isCommerceRow(r)) }), currency };
          commerceCampaigns[platform] = { ...parsePlatformResult({ data: rows.filter(r =>  isCommerceRow(r)) }), currency };
        }
        return [code, { ...brand, commerceCampaigns, marketName: cfg.name }];
      })
    );

    return { markets, dateRange: dateRangeObj, notes };
  }, ttl);
}

app.get('/api/dashboard', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    res.json(await fetchBrand(resolveDateRange(req.query)));
  } catch (err) {
    console.error('[dashboard error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Goal tracking (Brand Lens): goals from the published MajorPace sheet, scored
// against the selected range. Goal metrics come from their own light query,
// limited to accounts that have goals (one request per platform with goals).
// With ?trend=1 the same query also runs for the equal-length previous period
// (cached for an hour since that data is historical).
const PREVIOUS_PERIOD_TTL = 60 * 60 * 1000;

function fetchGoalData(sheet, range, ttl = CACHE_TTL, priority = PRIORITY.normal) {
  // Which platform/market accounts have goals
  const wanted = {};
  for (const g of sheet.goals) {
    const account = ACCOUNTS[g.platform]?.[g.market];
    if (account) (wanted[g.platform] ||= new Set()).add(account);
  }
  const key = Object.entries(wanted).map(([p, s]) => `${p}:${[...s].sort().join('+')}`).sort().join('|');

  return cached(`goaldata_${range.startDate}_${range.endDate}_${key}`, async () => {
    const raw = {};
    for (const [platform, accounts] of Object.entries(wanted)) {
      raw[platform] = splitByMarket(await makeQuery([...accounts], GOAL_METRICS[platform], range, { priority }));
    }
    const markets = Object.fromEntries(Object.entries(MARKETS).map(([code, cfg]) => [code,
      Object.fromEntries(['tiktok', 'meta', 'google'].map(platform => [platform, {
        ...parsePlatformResult({ data: raw[platform]?.[code] || [] }),
        currency: cfg.currency[platform],
      }])),
    ]));
    return { markets, dateRange: range };
  }, ttl);
}

app.get('/api/goals', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const range = resolveDateRange(req.query);
    const prevRange = previousRange(range);
    const withTrend = req.query.trend === '1';

    const sheet = await cached('goal_sheet', loadGoalSheet);
    const current = await fetchGoalData(sheet, range);

    let previous = null, previousError = null;
    if (withTrend) {
      // Previous period is only for the trend; goals still show if it fails
      try { previous = await fetchGoalData(sheet, prevRange, PREVIOUS_PERIOD_TTL, PRIORITY.background); }
      catch (err) { previousError = err.message; console.error('[goals previous period]', err.message); }
    }

    res.json({
      markets: scoreGoals(sheet, current, previous, range),
      dateRange: range,
      previousRange: prevRange,
      trendLoaded: withTrend && !previousError,
      previousError,
      hiddenRows: sheet.hiddenRows || [],
    });
  } catch (err) {
    console.error('[goals error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Campaign trend (on demand): daily data for ONE campaign, only when a user
// opens a chart. Kept fast by:
//   - querying the campaign's own account first (from its market prefix, e.g.
//     SG_Meta_... -> the SG Meta account), other accounts only if it is not there
//   - spend / impressions / clicks for CPM and CTR; landing page views (heavy on
//     Meta) only when the CPLV tab asks for them (?lpv=1)
const TREND_BASE = ['amount_spent', 'impressions', 'clicks'];
const TREND_EXTRA = { tiktok: ['ttads_gmv_cost'] }; // GMV Max spend
const TREND_LPV = { tiktok: 'ttads_total_landing_page_view', meta: 'fads_website_fb_landing_page_views' };
const TREND_METRICS = { tiktok: true, meta: true, google: true };
// Orders / revenue for the ROAS tab, per source (CPAS = Meta in Commerce Lens' CPAS sections)
const TREND_REVENUE = {
  cpas:   ['fads_collab_action_omni_purchase', 'fads_collab_ads_value_omni_purchase'],
  tiktok: ['ttads_gmv_orders', 'ttads_gmv_gross_revenue'],
  meta:   ['fads_all_purchases', 'fads_purchase_conversions_all'],
  google: ['conversions', 'gadw_metrics_conversions_value'],
};

// TMR may return dates as 2026-10-01, 20261001 or a full timestamp
function normalizeDate(v) {
  const s = String(v ?? '');
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return s.slice(0, 10);
}

// Drill-down (on demand): one campaign's ad sets, or one ad set's ads.
// Same metrics as the campaign tables; one TMR request per click, cached.
// Accounts: the campaign's own market account first, then the others (like
// the trend chart), because some campaigns run from another market's account.
// Amazon breaks a campaign down by targeting group (close match, loose match,
// substitutes, complements for auto campaigns). Amazon reports targeting and
// advertised products separately, so there is no ASIN level under it.
const ADSET_DIM = { meta: 'fads_adset_name', tiktok: 'ttads_adgroup_name', google: 'gadw_ad_group_name', amazon: 'amazonads_targeting_expression' };
const AMAZON_TARGETING = { 'close-match': 'Close match', 'loose-match': 'Loose match', substitutes: 'Substitutes', complements: 'Complements' };
const DRILL_TTL = 30 * 60 * 1000;
// TikTok will not combine GMV Max fields with ad group / ad names (the query
// hangs until TMR's 504), so drill-downs leave them out. GMV Max campaigns
// have no ad group breakdown and are not expandable in the UI.
const GMV_FIELDS = ['ttads_gmv_cost', 'ttads_gmv_orders', 'ttads_gmv_gross_revenue'];

function campaignAccounts(platform, lens, campaign) {
  if (platform === 'amazon') return { own: AMAZON_ACCOUNTS, others: [] };
  const market = detectMarket(campaign);
  const cpas = lens === 'commerce' && platform === 'meta';
  const all = cpas ? [...CPAS_ACCOUNTS.local, ...CPAS_ACCOUNTS.SGD] : ALL_ACCOUNTS[platform];
  const own = cpas ? all.filter(a => CPAS_MARKET[a] === market) : [ACCOUNTS[platform]?.[market]].filter(Boolean);
  return { own, others: all.filter(a => !own.includes(a)) };
}

// Ad-level dimensions. Google ads have no "ad_name" common field: video ads
// carry a name, search ads only an ID and type (shown as "Responsive search ad · <id>").
const AD_DIMS = {
  meta: ['ad_name'], tiktok: ['ad_name'],
  google: ['gadw_ad_group_ad_ad_name', 'gadw_ad_group_ad_ad_id', 'gadw_ad_group_ad_ad_type'],
};
const GOOGLE_AD_TYPE = t => String(t || 'Ad').toLowerCase().replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase());

// ?adset=X -> that ad set's ads; ?scope=campaign -> every ad in the campaign
// (for grouping ads by type / language); neither -> the campaign's ad sets.
app.get('/api/drill', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const { platform, campaign, adset, lens = 'brand' } = req.query;
    const allAds = req.query.scope === 'campaign';
    if (!ADSET_DIM[platform] || !campaign) return res.status(400).json({ error: 'platform and campaign are required' });
    // Amazon breaks down to targeting groups only
    if (platform === 'amazon' && (adset || allAds)) return res.status(400).json({ error: 'Amazon drill-down stops at targeting groups' });
    const level = adset || allAds ? 'ad' : 'adset';
    const range = resolveDateRange(req.query);
    const metrics = lens === 'commerce' && platform === 'meta' ? CPAS_METRICS
      : { meta: META_METRICS, tiktok: TIKTOK_METRICS.filter(m => !GMV_FIELDS.includes(m)), google: GOOGLE_METRICS, amazon: AMAZON_METRICS }[platform];
    const { own, others } = campaignAccounts(platform, lens, campaign);

    const result = await cached(`drill_${lens}_${platform}_${level}_${allAds ? 'all' : ''}_${campaign}_${adset || ''}_${range.startDate}_${range.endDate}`, async () => {
      const opts = {
        dimensions: ['campaign_name', ADSET_DIM[platform], ...(level === 'ad' ? AD_DIMS[platform] : [])],
        filters: [
          { fieldId: 'campaign_name', operator: 'equals', value: campaign },
          ...(adset ? [{ fieldId: ADSET_DIM[platform], operator: 'equals', value: adset }] : []),
        ],
        priority: PRIORITY.user, // the user is waiting on this one
        ...(platform === 'amazon' ? { split: false } : {}),
      };
      const hasRows = r => (r?.data || []).length > 0;
      let raw = own.length ? await makeQuery(own, metrics, range, opts) : null;
      if (!hasRows(raw) && others.length) raw = await makeQuery(others, metrics, range, opts);
      if (platform === 'google') raw = await applyGoogleConversionAction(raw, range, opts);
      if (platform === 'meta') raw = await applyMetaResultsConversion(raw, range, opts);
      const rows = (raw?.data || []).map(row => {
        const r = normalizeRow(row);
        const adsetName = r.adset_name ?? r.adgroup_name ?? r.ad_group_name
          ?? (r.targeting_expression != null ? (AMAZON_TARGETING[String(r.targeting_expression).toLowerCase()] || r.targeting_expression) : '');
        const adName = r.ad_name || r.ad_group_ad_ad_name
          || (r.ad_group_ad_ad_id ? `${GOOGLE_AD_TYPE(r.ad_group_ad_ad_type)} · ${r.ad_group_ad_ad_id}` : '');
        return { ...r, adset: adsetName, name: level === 'ad' ? (adName || '(unnamed ad)') : (adsetName || '(unnamed ad set)') };
      })
        // Same rule as campaigns: keep rows with spend, or with late-attributed revenue
        .filter(r => parseFloat(r.spend || 0) > 0 || r.revenue > 0)
        .sort((a, b) => (parseFloat(b.spend) || 0) - (parseFloat(a.spend) || 0));
      return { platform, lens, level, scope: allAds ? 'campaign' : null, campaign, adset: adset || null, dateRange: range, rows };
    }, DRILL_TTL);
    res.json(result);
  } catch (err) {
    console.error('[drill error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Campaign status (greys out ended / paused campaigns): one background request
// per platform for the selected range, cached for an hour. Each platform's own
// status and end date decide:
//   Ended   end date before today (Google: serving status ENDED)
//   Paused  paused / switched off (TikTok: operation status DISABLE)
//   Removed deleted / archived / removed
const STATUS_TTL = 60 * 60 * 1000;
const STATUS_SOURCES = [
  { platform: 'meta', accounts: () => [...ALL_ACCOUNTS.meta, ...CPAS_ACCOUNTS.local, ...CPAS_ACCOUNTS.SGD],
    dims: ['fads_campaign_effective_status', 'fads_campaign_stop_time'],
    classify: r => {
      const st = String(r.campaign_effective_status || '').toUpperCase(), end = String(r.campaign_stop_time || '').slice(0, 10);
      if (/DELETED|ARCHIVED/.test(st)) return ['removed', 'Removed'];
      if (end && end < isoDay(Date.now())) return ['ended', 'Ended', end];
      if (/PAUSED/.test(st)) return ['paused', 'Paused'];
      return null;
    } },
  { platform: 'tiktok', accounts: () => ALL_ACCOUNTS.tiktok,
    dims: ['ttads_campaign_operation_status', 'ttads_campaign_secondary_status'],
    classify: r => {
      const sec = String(r.campaign_secondary_status || '').toUpperCase(), op = String(r.campaign_operation_status || '').toUpperCase();
      if (/DELETE/.test(sec)) return ['removed', 'Removed'];
      if (op === 'DISABLE' || /STATUS_DISABLE$/.test(sec)) return ['paused', 'Paused'];
      return null;
    } },
  { platform: 'google', accounts: () => ALL_ACCOUNTS.google,
    dims: ['gadw_campaign_status', 'gadw_campaign_serving_status', 'gadw_campaign_end_date'],
    classify: r => {
      const st = String(r.campaign_status || '').toUpperCase(), sv = String(r.campaign_serving_status || '').toUpperCase(), end = String(r.campaign_end_date || '').slice(0, 10);
      if (st === 'REMOVED') return ['removed', 'Removed'];
      if (sv === 'ENDED' || (end && end < isoDay(Date.now()))) return ['ended', 'Ended', end];
      if (st === 'PAUSED' || sv === 'SUSPENDED') return ['paused', 'Paused'];
      return null;
    } },
  { platform: 'amazon', accounts: () => AMAZON_ACCOUNTS,
    dims: ['amazonads_campaign_status', 'amazonads_campaign_end_date'],
    classify: r => {
      const st = String(r.campaign_status || '').toUpperCase(), end = String(r.campaign_end_date || '').slice(0, 10);
      if (st === 'ARCHIVED') return ['removed', 'Removed'];
      if (end && end < isoDay(Date.now())) return ['ended', 'Ended', end];
      if (st === 'PAUSED') return ['paused', 'Paused'];
      return null;
    } },
];

app.get('/api/status', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const range = resolveDateRange(req.query);
    const result = await cached(`status_${range.startDate}_${range.endDate}`, async () => {
      const statuses = {};
      const notes = [];
      await Promise.all(STATUS_SOURCES.map(async src => {
        try {
          const raw = await withTimeout(makeQuery(src.accounts(), ['impressions'], range,
            { dimensions: ['campaign_name', ...src.dims], priority: PRIORITY.background, split: false }), 90000, src.platform);
          const out = (statuses[src.platform] = {});
          for (const row of raw?.data || []) {
            const r = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.replace(/^(ttads|fads|gadw|amazonads)_/, ''), v]));
            const c = src.classify(r);
            if (c && r.campaign_name) out[r.campaign_name] = { state: c[0], label: c[1], ...(c[2] ? { end: c[2] } : {}) };
          }
        } catch (err) { notes.push(`${src.platform}: ${err.message}`); console.error('[status]', src.platform, err.message); }
      }));
      return { dateRange: range, statuses, notes };
    }, STATUS_TTL);
    res.json(result);
  } catch (err) {
    console.error('[status error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Search Lens: Google keywords + search terms and Amazon search terms for the
// selected range, all markets in one cached response (market split by
// campaign name, so switching market is instant). 3 requests.
//   Google keywords:     keyword, match type, quality score, impression share
//   Google search terms: search term + the keyword / match type it matched
//   Amazon search terms: search term + targeting group (auto campaigns have
//                        no keywords)
const SEARCH_TTL = 30 * 60 * 1000;
// Japanese / Chinese / Korean search terms get an English translation next to
// them, cached for the life of the server. Sources, in order:
//   1. Google Cloud Translation, if GOOGLE_TRANSLATE_API_KEY is set (reliable)
//   2. Google Translate's free endpoint (no key; one answer per term). It
//      rate-limits shared IPs, so after a refusal it is skipped for an hour.
//   3. A small glossary of common category words, so the main terms always
//      read in English (only used when every word of a term is in it).
const CJK = /[぀-ヿ㐀-鿿가-힯]/;
const translationCache = new Map();
let freeTranslateBlockedUntil = 0;
const GLOSSARY = {
  'オーツミルク': 'oat milk', 'オートミルク': 'oat milk', 'オーツ': 'oat', 'オーツサイド': 'Oatside', 'アーモンドミルク': 'almond milk',
  '豆乳': 'soy milk', '牛乳': 'milk', 'ミルク': 'milk', '植物性': 'plant-based', '植物性ミルク': 'plant-based milk', '無添加': 'additive-free',
  '砂糖不使用': 'sugar-free', '無糖': 'unsweetened', 'バリスタ': 'barista', 'チョコレート': 'chocolate', 'コーヒー': 'coffee', '抹茶': 'matcha',
  'カフェラテ': 'café latte', 'ラテ': 'latte', '大容量': 'large size', 'まとめ買い': 'bulk buy', 'ケース': 'case', 'セット': 'set', '低脂肪': 'low fat',
  'ココナッツミルク': 'coconut milk', 'ライスミルク': 'rice milk', 'プロテイン': 'protein', 'ヴィーガン': 'vegan', 'ビーガン': 'vegan', 'グルテンフリー': 'gluten-free',
};
const glossaryTranslate = t => {
  const words = t.trim().split(/[\s　]+/);
  const out = words.map(w => (CJK.test(w) ? GLOSSARY[w] : w));
  return out.every(Boolean) ? out.join(' ') : null;
};
async function translateTerms(terms) {
  if (currentClient().demo) return Object.fromEntries(terms.filter(t => DEMO_TRANSLATIONS[t]).map(t => [t, DEMO_TRANSLATIONS[t]]));
  let todo = [...new Set(terms.filter(t => CJK.test(t) && !translationCache.has(t)))];
  const key = process.env.GOOGLE_TRANSLATE_API_KEY;
  for (let i = 0; i < todo.length && key; i += 100) {
    const batch = todo.slice(i, i + 100);
    try {
      const res = await fetch(`https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(key)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ q: batch, target: 'en', format: 'text' }),
      });
      const json = await res.json();
      (json?.data?.translations || []).forEach((t, k) => { if (t?.translatedText) translationCache.set(batch[k], t.translatedText); });
    } catch (err) { console.warn('[translate api]', err.message); break; }
  }
  todo = todo.filter(t => !translationCache.has(t));
  for (let i = 0; i < todo.length && Date.now() > freeTranslateBlockedUntil; i += 40) {
    const batch = todo.slice(i, i + 40);
    try {
      const res = await fetch(`https://translate.googleapis.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=en&${batch.map(t => `q=${encodeURIComponent(t)}`).join('&')}`,
        { redirect: 'manual', signal: AbortSignal.timeout(8000) });
      if (res.status !== 200) { freeTranslateBlockedUntil = Date.now() + 60 * 60 * 1000; console.warn('[translate] free endpoint refused (HTTP', res.status, '), skipping it for an hour'); break; }
      const json = await res.json();
      const list = batch.length === 1 && !Array.isArray(json[0]) ? [json] : json;
      list.forEach((item, k) => { const text = Array.isArray(item) ? item[0] : item; if (typeof text === 'string' && text.trim()) translationCache.set(batch[k], text.trim()); });
    } catch (err) { console.warn('[translate]', err.message); break; }
  }
  const out = {};
  for (const t of new Set(terms.filter(x => CJK.test(x)))) {
    const v = translationCache.get(t) || glossaryTranslate(t);
    if (v) out[t] = v;
  }
  return out;
}
const titleCase = s => String(s || '').toLowerCase().replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase());

// Search data for one date range: Google keywords + search terms, Amazon
// search terms (3 requests). Shared by Search Lens and its Movers view (which
// also loads the previous period).
function fetchSearchData(range, priority = PRIORITY.user, ttl = SEARCH_TTL) {
  return cached(`search_${range.startDate}_${range.endDate}`, async () => {
      const base = ['amount_spent', 'impressions', 'clicks'];
      const opts = { priority };
      const notes = [];
      const run = (label, ...args) => withTimeout(makeQuery(...args), 90000, label)
        .catch(err => { notes.push(`${label}: ${err.message}`); console.error('[search]', label, err.message); return null; });
      const [kwRaw, gstRaw, astRaw] = await Promise.all([
        run('Google keywords', ALL_ACCOUNTS.google, [...base, 'conversions', 'gadw_metrics_conversions_value'], range,
          { ...opts, dimensions: ['campaign_name', 'gadw_ad_group_criterion_keyword_text', 'gadw_ad_group_criterion_match_type', 'gadw_ad_group_criterion_quality_info_quality_score'] }),
        run('Google search terms', ALL_ACCOUNTS.google, [...base, 'conversions', 'gadw_metrics_conversions_value'], range,
          { ...opts, dimensions: ['campaign_name', 'gadw_search_term_view_search_term', 'gadw_segments_keyword_info_text', 'gadw_segments_keyword_info_match_type'] }),
        run('Amazon search terms', AMAZON_ACCOUNTS, [...base, 'amazonads_cost', 'amazonads_total_purchases', 'amazonads_total_sales'], range,
          { ...opts, split: false, dimensions: ['campaign_name', 'amazonads_search_term', 'amazonads_targeting_expression'] }),
      ]);
      const num = v => parseFloat(v) || 0;
      const keep = r => r.spend > 0 || r.clicks > 0 || r.orders > 0;
      const googleKeywords = (kwRaw?.data || []).map(row => {
        const r = normalizeRow(row);
        return { market: detectMarket(r.campaign_name), campaign: r.campaign_name, text: r.ad_group_criterion_keyword_text || '',
          matchType: titleCase(r.ad_group_criterion_match_type), qualityScore: parseFloat(r.ad_group_criterion_quality_info_quality_score) || null,
          spend: num(r.spend), impressions: num(r.impressions), clicks: num(r.clicks), orders: r.orders || 0, revenue: r.revenue || 0 };
      }).filter(r => r.text && keep(r));
      const googleTerms = (gstRaw?.data || []).map(row => {
        const r = normalizeRow(row);
        return { market: detectMarket(r.campaign_name), campaign: r.campaign_name, text: r.search_term_view_search_term || '',
          keyword: r.segments_keyword_info_text || '', matchType: titleCase(r.segments_keyword_info_match_type),
          spend: num(r.spend), impressions: num(r.impressions), clicks: num(r.clicks), orders: r.orders || 0, revenue: r.revenue || 0 };
      }).filter(r => r.text && keep(r));
      const amazonTerms = (astRaw?.data || []).map(row => {
        const r = normalizeRow(row);
        const t = String(r.targeting_expression || '').toLowerCase();
        return { market: detectMarket(r.campaign_name), campaign: r.campaign_name, text: r.search_term || '',
          targeting: AMAZON_TARGETING[t] || r.targeting_expression || '',
          spend: num(r.spend), impressions: num(r.impressions), clicks: num(r.clicks), orders: r.orders || 0, revenue: r.revenue || 0 };
      }).filter(r => r.text && keep(r));
      const currency = Object.fromEntries(Object.entries(MARKETS).map(([m, c]) => [m, { google: c.currency.google, amazon: c.currency.amazon || 'SGD' }]));
      const translations = await translateTerms([...googleKeywords, ...googleTerms, ...amazonTerms].map(r => r.text.trim())).catch(() => ({}));
      return { dateRange: range, currency, google: { keywords: googleKeywords, searchTerms: googleTerms }, amazon: { searchTerms: amazonTerms }, translations, notes };
  }, ttl);
}

app.get('/api/search', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    res.json(await fetchSearchData(resolveDateRange(req.query)));
  } catch (err) {
    console.error('[search error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Movers: the same search data for the equal-length period before (historical,
// cached an hour). Loaded only when the Movers view is opened.
app.get('/api/search/previous', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const range = previousRange(resolveDateRange(req.query));
    res.json(await fetchSearchData(range, PRIORITY.normal, PREVIOUS_PERIOD_TTL));
  } catch (err) {
    console.error('[search previous error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Headroom (Google): impression share, share lost to budget / rank, top and
// absolute-top share, click share. Loaded only when the Headroom view is opened.
// - Campaigns: one request; TMR returns proper shares for the whole range.
// - Keywords: TMR adds daily shares together over a multi-day range, so keyword
//   rows come per day and are combined here, each day weighted by its eligible
//   impressions (impressions / share) or eligible clicks for click share.
//   Lost-to-budget is campaign-only in Google Ads.
const HEADROOM_SHARES = ['search_impression_share', 'search_rank_lost_impression_share', 'search_top_impression_share', 'search_absolute_top_impression_share', 'search_click_share'];
const shareNum = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
app.get('/api/search/headroom', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const range = resolveDateRange(req.query);
    const result = await cached(`search_headroom_${range.startDate}_${range.endDate}`, async () => {
      const notes = [];
      const opts = { priority: PRIORITY.user };
      const run = (label, ...args) => withTimeout(makeQuery(...args), 90000, label)
        .catch(err => { notes.push(`${label}: ${err.message}`); console.error('[headroom]', label, err.message); return null; });
      const perf = ['amount_spent', 'impressions', 'clicks', 'conversions', 'gadw_metrics_conversions_value'];
      const [campRaw, kwRaw] = await Promise.all([
        run('Campaign impression share', ALL_ACCOUNTS.google, [...perf, 'gadw_metrics_search_impression_share', 'gadw_metrics_search_budget_lost_impression_share',
          'gadw_metrics_search_rank_lost_impression_share', 'gadw_metrics_search_top_impression_share', 'gadw_metrics_search_absolute_top_impression_share', 'gadw_metrics_search_click_share'], range,
          { ...opts, dimensions: ['campaign_name'] }).then(raw => (raw ? applyGoogleConversionAction(raw, range, opts) : raw)),
        run('Keyword impression share', ALL_ACCOUNTS.google, [...perf, ...HEADROOM_SHARES.map(f => `gadw_metrics_${f}`)], range,
          { ...opts, dimensions: ['campaign_name', 'gadw_ad_group_criterion_keyword_text', 'gadw_ad_group_criterion_match_type', 'date'] }),
      ]);
      const pick = (r, f) => shareNum(r[`gadw_metrics_${f}`] ?? r[`metrics_${f}`]);
      const campaigns = (campRaw?.data || []).map(row => {
        const r = normalizeRow(row);
        return {
          market: detectMarket(r.campaign_name), campaign: r.campaign_name,
          spend: parseFloat(r.spend) || 0, impressions: parseFloat(r.impressions) || 0, clicks: parseFloat(r.clicks) || 0, orders: r.orders || 0, revenue: r.revenue || 0,
          impressionShare: pick(row, 'search_impression_share'), lostBudget: pick(row, 'search_budget_lost_impression_share'),
          lostRank: pick(row, 'search_rank_lost_impression_share'), topShare: pick(row, 'search_top_impression_share'),
          absTopShare: pick(row, 'search_absolute_top_impression_share'), clickShare: pick(row, 'search_click_share'),
        };
      }).filter(c => c.impressionShare != null && c.impressions > 0);
      // Keywords: combine the daily rows
      const byKw = new Map();
      for (const row of kwRaw?.data || []) {
        const r = normalizeRow(row);
        const text = r.ad_group_criterion_keyword_text || '';
        if (!text) continue;
        const key = `${r.campaign_name}|${text}|${r.ad_group_criterion_match_type || ''}`;
        const k = byKw.get(key) || { market: detectMarket(r.campaign_name), campaign: r.campaign_name, text, matchType: titleCase(r.ad_group_criterion_match_type),
          spend: 0, impressions: 0, clicks: 0, orders: 0, revenue: 0, w: {} };
        const impr = parseFloat(r.impressions) || 0, clicks = parseFloat(r.clicks) || 0;
        k.spend += parseFloat(r.spend) || 0; k.impressions += impr; k.clicks += clicks; k.orders += r.orders || 0; k.revenue += r.revenue || 0;
        const is = pick(row, 'search_impression_share');
        const eligible = is > 0 ? impr / is : 0;
        const cs = pick(row, 'search_click_share');
        for (const f of HEADROOM_SHARES) {
          const v = pick(row, f);
          const wt = f === 'search_click_share' ? (cs > 0 ? clicks / cs : 0) : eligible;
          if (v == null || !(wt > 0)) continue;
          const a = k.w[f] || (k.w[f] = { num: 0, den: 0 });
          a.num += v * wt; a.den += wt;
        }
        byKw.set(key, k);
      }
      const share = (k, f) => (k.w[f]?.den > 0 ? k.w[f].num / k.w[f].den : null);
      const keywords = [...byKw.values()].filter(k => k.impressions > 0).map(({ w, ...k }) => ({
        ...k, impressionShare: share({ w }, 'search_impression_share'), lostRank: share({ w }, 'search_rank_lost_impression_share'),
        topShare: share({ w }, 'search_top_impression_share'), absTopShare: share({ w }, 'search_absolute_top_impression_share'), clickShare: share({ w }, 'search_click_share'),
      }));
      return { dateRange: range, campaigns, keywords, notes };
    }, SEARCH_TTL);
    res.json(result);
  } catch (err) {
    console.error('[headroom error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Pacing Lens: plan + pacing from the MajorPace sheet (cached 10 minutes)
const PACING_TTL = 10 * 60 * 1000;
app.get('/api/pacing', async (req, res) => {
  try {
    if (req.query.fresh === '1') dashCache.delete(`${currentClient().id}:pacing_sheet`);
    res.json(await cached('pacing_sheet', loadPacing, PACING_TTL));
  } catch (err) {
    console.error('[pacing error]', err.message);
    res.status(500).json({ error: `Could not read the MajorPace sheet: ${err.message}` });
  }
});

// Welcome page: the top 5 pacing flags across every client (from the pacing
// sheets only, no TMR calls, so it loads fast)
// Homepage flags cover the real clients; demo mode (?demo=1) covers the demo client only
const flagClients = req => (req.query.demo === '1' ? Object.values(CLIENTS).filter(c => c.demo) : REAL_CLIENTS);
app.get('/api/flags', async (req, res) => {
  const flags = [], notes = [];
  await Promise.all(flagClients(req).map(client => runWithClient(client.id, async () => {
    try {
      const { rows, pacingDate, marketNames } = await cached('pacing_sheet', loadPacing, PACING_TTL);
      for (const r of rows) {
        if (r.status !== 'live' && r.status !== 'paused') continue;
        const daysLeft = r.end && pacingDate ? Math.round((Date.parse(r.end) - Date.parse(pacingDate)) / DAY) : null;
        let kind = null, score = 0;
        if (r.flightOver) { kind = 'flight-over'; score = 0.6; }
        else if (r.state === 'over' || r.state === 'under') {
          kind = r.state;
          // Further from 100% = worse; weighted up when the flight ends within a week
          score = Math.abs(r.overall - 1) * (daysLeft != null && daysLeft <= 7 ? 1.5 : 1);
        }
        if (!kind) continue;
        flags.push({
          client: client.id, clientName: client.name, market: r.market, marketName: marketNames?.[r.market] || r.marketName,
          platform: r.platform, platformLabel: r.platformLabel, campaign: r.campaign, status: r.status,
          kind, score, overall: r.overall, spendText: r.spendText, budgetText: r.budgetText, end: r.end, daysLeft, pacingDate,
        });
      }
    } catch (err) { notes.push(`${client.name}: ${err.message}`); console.error('[flags]', client.id, err.message); }
  })));
  flags.sort((a, b) => b.score - a.score);
  res.json({ flags: flags.slice(0, 5), total: flags.length, notes });
});

// Welcome page, Performance flags: each campaign's main KPI over the last 7
// days vs the 7 days before, across every client; the 5 that got worst.
// Uses the same brand + performance data as the dashboard (so the 7-day view
// is warm when someone then opens a client); cached 30 minutes.
const PERF_FLAG_TTL = 30 * 60 * 1000;
// KPI from the buying type / objective in the campaign name (as the tables do)
function kpiOf(name, platform, commerce, row) {
  const token = (name.match(/(?:^|_)(CPLV|CPL|CPV|CPM|CPC|CTR|CPA|ROAS|ROI)(?=_|$)/i)?.[1] || '').toUpperCase();
  let m = token === 'ROI' ? 'ROAS' : token;
  if (!m) {
    if (/_traffic(_|$)/i.test(name)) m = 'CPLV';
    else if (/_views(_|$)/i.test(name)) m = 'CPV';
    else if (/_reach(_|$)/i.test(name)) m = 'CPM';
    else if (commerce) m = row.revenue > 0 ? 'ROAS' : row.leads > 0 ? 'CPL' : 'CPA';
    else return null;
  }
  if (m === 'CPA' && !(row.orders > 0) && row.leads > 0) m = 'CPL';
  const views = platform === 'tiktok' ? 'video_watched_6s' : platform === 'meta' ? 'video_thruplay_watched_actions' : 'video_views';
  const per = { CPLV: 'landing_page_views', CPL: 'leads', CPA: 'orders', CPC: 'clicks', CPV: views }[m];
  if (per) return { metric: m, cost: true, events: r => parseFloat(r[per]) || 0, value: r => { const e = parseFloat(r[per]) || 0; return e > 0 ? (parseFloat(r.spend) || 0) / e : null; } };
  if (m === 'CPM') return { metric: m, cost: true, events: r => (parseFloat(r.impressions) || 0) / 1000, value: r => (r.impressions > 0 ? r.spend / r.impressions * 1000 : null) };
  if (m === 'CTR') return { metric: m, cost: false, events: r => parseFloat(r.clicks) || 0, value: r => (r.impressions > 0 ? r.clicks / r.impressions * 100 : null) };
  if (m === 'ROAS') return { metric: m, cost: false, events: r => parseFloat(r.orders) || 0, value: r => (r.spend > 0 ? (parseFloat(r.revenue) || 0) / r.spend : null) };
  return null;
}
function performanceFlags(client, cur, prev) {
  const out = [];
  for (const [code, mk] of Object.entries(cur.markets || {})) {
    for (const platform of ['tiktok', 'meta', 'google']) {
      for (const [lens, block, prevBlock] of [['brand', mk[platform], prev.markets?.[code]?.[platform]], ['commerce', mk.commerceCampaigns?.[platform], prev.markets?.[code]?.commerceCampaigns?.[platform]]]) {
        const before = new Map((prevBlock?.campaigns || []).map(r => [r.campaign_name, r]));
        for (const r of block?.campaigns || []) {
          const p = before.get(r.campaign_name);
          if (!p || !(parseFloat(r.spend) > 0) || !(parseFloat(p.spend) > 0)) continue;
          const k = kpiOf(r.campaign_name, platform, lens === 'commerce', r);
          if (!k || parseFloat(r.impressions) < 1000 || parseFloat(p.impressions) < 1000) continue;
          // Enough results last week for the comparison to mean something
          if (k.events(p) < 5) continue;
          const a = k.value(r), b = k.value(p);
          if (b == null || !(b > 0)) continue;
          let worse;
          if (a == null) worse = 3; // spent, but no results at all this week
          else worse = k.cost ? a / b - 1 : 1 - a / b;
          if (worse < 0.2) continue;
          out.push({
            client: client.id, clientName: client.name, market: code, marketName: mk.marketName, platform, lens,
            campaign: r.campaign_name, metric: k.metric, higherIsBetter: !k.cost, current: a, previous: b,
            change: a == null ? null : a / b - 1, score: Math.min(worse, 3), currency: block.currency, spend: parseFloat(r.spend),
          });
        }
      }
    }
  }
  return out;
}
app.get('/api/flags/performance', async (req, res) => {
  const demo = req.query.demo === '1';
  if (!demo && !requireKey(res)) return;
  const cur = getDateRange(7);
  const prev = { startDate: isoDay(Date.parse(cur.startDate) - 7 * DAY), endDate: isoDay(Date.parse(cur.startDate) - DAY) };
  try {
    // The finished result is kept until the 7-day window moves (next day), so
    // visitors after the first one get it instantly
    const result = await runWithClient(demo ? 'demo' : '', () => cached(`perf_flags_${cur.endDate}${demo ? '_demo' : ''}`, async () => {
      const flags = [], notes = [];
      await Promise.all(flagClients(req).map(client => runWithClient(client.id, async () => {
        try {
          const [a, b] = await Promise.all([fetchBrand(cur, PERF_FLAG_TTL), fetchBrand(prev, PERF_FLAG_TTL)]);
          flags.push(...performanceFlags(client, a, b));
          // A platform missing in either week: show what we have, but don't keep it for the day
          const missing = [...new Set([...(a.notes || []), ...(b.notes || [])].map(n => n.split(':')[0]))];
          if (missing.length) notes.push(`${client.name}: ${missing.join(', ')} not loaded`);
        } catch (err) { notes.push(`${client.name}: ${err.message}`); console.error('[performance flags]', client.id, err.message); }
      })));
      // A client that failed is not cached as "no alerts": try again next time
      if (notes.length) throw Object.assign(new Error(notes.join('; ')), { partial: { flags, notes } });
      flags.sort((x, y) => y.score - x.score || y.spend - x.spend);
      return { flags: flags.slice(0, 5), total: flags.length, notes, range: cur, previous: prev, computedAt: new Date().toISOString() };
    }, 24 * 60 * 60 * 1000));
    res.json(result);
  } catch (err) {
    const part = err.partial || { flags: [], notes: [err.message] };
    part.flags.sort((x, y) => y.score - x.score || y.spend - x.spend);
    res.json({ flags: part.flags.slice(0, 5), total: part.flags.length, notes: part.notes, range: cur, previous: prev, partial: true });
  }
});

// Links from each pacing row to its campaign in the ad platform: campaign and
// account IDs from TMR over the last 120 days, one background request per
// platform, cached 6 hours. Keyed by platform + lower-case campaign name.
const LINK_TTL = 6 * 60 * 60 * 1000;
const LINK_SOURCES = [
  { platform: 'meta', accounts: () => [...ALL_ACCOUNTS.meta, ...CPAS_ACCOUNTS.local, ...CPAS_ACCOUNTS.SGD], dims: ['fads_account_id', 'fads_campaign_id'] },
  { platform: 'tiktok', accounts: () => ALL_ACCOUNTS.tiktok, dims: ['ttads_advertiser_id', 'ttads_campaign_id'] },
  { platform: 'google', accounts: () => ALL_ACCOUNTS.google, dims: ['gadw_account_id_manualentry', 'gadw_campaign_id'] },
  { platform: 'amazon', accounts: () => AMAZON_ACCOUNTS, dims: ['amazonads_account_id', 'amazonads_campaign_id'] },
];
app.get('/api/pacing/links', async (_req, res) => {
  try {
    // Demo campaigns do not exist in any ad platform: no links
    if (currentClient().demo) return res.json({ links: {}, accountLinks: {}, notes: [] });
    if (!requireKey(res)) return;
    const result = await cached('pacing_links', async () => {
      const end = getDateRange(1).endDate;
      const range = { startDate: isoDay(Date.parse(end) - 119 * DAY), endDate: end };
      const links = {};
      const notes = [];
      await Promise.all(LINK_SOURCES.map(async src => {
        try {
          const raw = await withTimeout(makeQuery(src.accounts(), ['impressions'], range,
            { dimensions: ['campaign_name', ...src.dims], priority: PRIORITY.background, chunk: false, split: false }), 90000, src.platform);
          for (const row of raw?.data || []) {
            const r = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.replace(/^(ttads|fads|gadw|amazonads)_/, ''), v]));
            const account = r.account_id ?? r.advertiser_id ?? r.account_id_manualentry;
            const key = `${src.platform}|${String(r.campaign_name || '').trim().toLowerCase()}`;
            if (r.campaign_name && account && !links[key]) {
              links[key] = platformLink(src.platform, { account, id: r.campaign_id, market: detectMarket(r.campaign_name) });
            }
          }
        } catch (err) { notes.push(`${src.platform}: ${err.message}`); console.error('[pacing links]', src.platform, err.message); }
      }));
      // Fallback when a campaign name is not found: the market's ad account
      const accountLinks = {};
      for (const platform of ['meta', 'tiktok', 'google']) {
        for (const [market, acc] of Object.entries(ACCOUNTS[platform] || {})) {
          (accountLinks[platform] ||= {})[market] = platformLink(platform, { account: String(acc).replace(/^(fads_|ttads_|gadw_)/, '') });
        }
      }
      return { links, accountLinks, notes };
    }, LINK_TTL);
    res.json(result);
  } catch (err) {
    console.error('[pacing links error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/trend', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const { platform, campaign, lens = 'brand' } = req.query;
    if (!TREND_METRICS[platform] || !campaign) return res.status(400).json({ error: 'platform and campaign are required' });
    const range = resolveDateRange(req.query);
    const withLpv = req.query.lpv === '1' && TREND_LPV[platform];
    const revKey = lens === 'commerce' && platform === 'meta' ? 'cpas' : platform;
    const withRev = req.query.rev === '1';
    const metrics = [...TREND_BASE, ...(TREND_EXTRA[platform] || []),
      ...(withLpv ? [TREND_LPV[platform]] : []), ...(withRev ? TREND_REVENUE[revKey] : [])];

    const market = detectMarket(campaign);
    const all = lens === 'commerce' && platform === 'meta'
      ? [...CPAS_ACCOUNTS.local, ...CPAS_ACCOUNTS.SGD]
      : ALL_ACCOUNTS[platform];
    const own = lens === 'commerce' && platform === 'meta'
      ? all.filter(a => CPAS_MARKET[a] === market)
      : [ACCOUNTS[platform]?.[market]].filter(Boolean);
    const others = all.filter(a => !own.includes(a));

    const result = await cached(`trend_${lens}_${platform}_${withLpv ? 'lpv' : 'base'}${withRev ? '_rev' : ''}_${campaign}_${range.startDate}_${range.endDate}`, async () => {
      const opts = {
        dimensions: ['date'],
        filters: [{ fieldId: 'campaign_name', operator: 'equals', value: campaign }],
        priority: PRIORITY.user, // the user is waiting on this one
      };
      const hasData = r => (r?.data || []).some(row => parseFloat(row.amount_spent) > 0 || parseFloat(row.ttads_gmv_cost) > 0 || parseFloat(row.impressions) > 0);
      let raw = own.length ? await makeQuery(own, metrics, range, opts) : null;
      // Not in the expected account (e.g. an ID_ campaign run from the SG account): search the rest
      if (!hasData(raw) && others.length) {
        console.log(`[trend] ${campaign} not found in ${own.join(',') || 'no matching account'} — searching ${others.length} other accounts`);
        raw = await makeQuery(others, metrics, range, opts);
      }
      const byDate = new Map();
      for (const row of raw?.data || []) {
        const r = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.replace(/^(ttads|fads|gadw)_/, ''), v]));
        byDate.set(normalizeDate(r.date), {
          spend: parseFloat(r.amount_spent) || parseFloat(r.gmv_cost) || 0,
          impressions: parseFloat(r.impressions) || 0,
          clicks: parseFloat(r.clicks) || 0,
          landing_page_views: parseFloat(r.total_landing_page_view ?? r.website_fb_landing_page_views) || 0,
          ...(withRev ? (({ orders, revenue }) => ({ orders, revenue }))(normalizeRow(row)) : {}),
        });
      }
      // Every day in the range, so days without delivery show as gaps
      const days = [];
      for (let t = Date.parse(range.startDate); t <= Date.parse(range.endDate); t += DAY) {
        const date = isoDay(t);
        days.push({ date, ...(byDate.get(date) || { spend: 0, impressions: 0, clicks: 0, landing_page_views: 0, ...(withRev ? { orders: 0, revenue: 0 } : {}) }) });
      }
      return { campaign, platform, lens, dateRange: range, days, hasLpv: !!withLpv, hasRevenue: withRev };
    });

    res.json(result);
  } catch (err) {
    console.error('[trend error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Commerce Lens: Meta CPAS accounts, fetched only when the tab is opened.
// 2 requests: accounts billed in local currency, then accounts billed in SGD.
// Each market gets one CPAS block per currency so currencies are never summed.
// Commerce monthly trend (Commerce Lens header chart): spend, orders, revenue
// per country per month since COMMERCE_TREND_START, across every commerce
// source, converted to SGD with the FOREX tab so platforms can be added up.
// Ignores the dashboard's date filter. 6 month-level queries (one per source),
// cached for 3 hours.
const COMMERCE_TREND_START = process.env.COMMERCE_TREND_START || '2026-01-01';
const MONTHLY_TTL = 3 * 60 * 60 * 1000;
const MONTH_NUM = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

function normalizeMonth(v) {
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-([A-Za-z]{3})/);
  if (m) return `${m[1]}-${MONTH_NUM[m[2].toLowerCase()] || '00'}`;
  m = s.match(/^(\d{4})-?(\d{2})/);
  return m ? `${m[1]}-${m[2]}` : null;
}

// Sales Lens: mega-sale periods (9.9, 10.10, 11.11 ...) from Meta CPAS ad names
// for one market since COMMERCE_TREND_START. One daily-by-ad query over that
// market's CPAS accounts, loaded when the tab opens, cached 3 hours, in SGD.
app.get('/api/sales', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const market = String(req.query.market || 'sg').toLowerCase();
    if (!MARKETS[market]) return res.status(400).json({ error: `Unknown market ${market}` });
    const range = { startDate: COMMERCE_TREND_START, endDate: getDateRange(1).endDate };
    const accounts = [...CPAS_ACCOUNTS.local, ...CPAS_ACCOUNTS.SGD].filter(a => CPAS_MARKET[a] === market);

    const tiktokAccount = ACCOUNTS.tiktok[market];

    const result = await cached(`sales_${market}_${range.startDate}_${range.endDate}`, async () => {
      const { fx } = await cached('goal_sheet', loadGoalSheet);
      const notes = [];
      let cpasRows = [], tiktokRows = [];

      // Meta CPAS: sales from the double date in each ad name
      if (accounts.length) {
        try {
          const localCur = MARKETS[market].currency.meta;
          const curOf = new Set(accounts.map(a => (CPAS_ACCOUNTS.SGD.includes(a) ? 'SGD' : localCur)));
          const currency = curOf.size === 1 ? [...curOf][0] : null;
          const rate = currency ? fx[currency] : null;
          if (!rate) throw new Error(currency
            ? `No FOREX rate for ${currency}`
            : `${MARKETS[market].name} CPAS accounts bill in more than one currency, so Meta CPAS is left out here for now`);
          const raw = await makeQuery(accounts,
            ['amount_spent', 'fads_collab_action_omni_purchase', 'fads_collab_ads_value_omni_purchase'], range,
            { dimensions: ['date', 'campaign_name', 'ad_name'], chunk: false, priority: PRIORITY.normal });
          cpasRows = (raw?.data || []).map(row => {
            const r = normalizeRow(row);
            return { date: normalizeDate(r.date), ad_name: r.ad_name, campaign_name: r.campaign_name,
              spend: (parseFloat(r.spend) || 0) * rate, orders: r.orders || 0, revenue: (r.revenue || 0) * rate };
          });
        } catch (err) { notes.push(`Meta CPAS: ${err.message}`); console.error('[sales cpas]', err.message); }
      }

      // TikTok: every GMV Max campaign (any name) on days inside a sale window
      if (tiktokAccount) {
        try {
          const rate = fx[MARKETS[market].currency.tiktok] || 1;
          const raw = await makeQuery([tiktokAccount],
            ['amount_spent', 'ttads_gmv_cost', 'ttads_gmv_orders', 'ttads_gmv_gross_revenue'], range,
            { dimensions: ['date', 'campaign_name'], chunk: false, priority: PRIORITY.normal });
          tiktokRows = (raw?.data || []).map(row => normalizeRow(row))
            .filter(r => parseFloat(r.gmv_cost) > 0 || parseFloat(r.gmv_orders) > 0 || parseFloat(r.gmv_gross_revenue) > 0)
            .map(r => ({ date: normalizeDate(r.date), campaign_name: r.campaign_name,
              spend: (parseFloat(r.spend) || 0) * rate, orders: r.orders || 0, revenue: (r.revenue || 0) * rate }));
        } catch (err) { notes.push(`TikTok: ${err.message}`); console.error('[sales tiktok]', err.message); }
      }

      if (!cpasRows.length && !tiktokRows.length && notes.length) throw new Error(notes.join(' · '));
      return { market, currency: 'SGD', dateRange: range, notes, ...groupSales(cpasRows, tiktokRows) };
    }, MONTHLY_TTL);

    res.json(result);
  } catch (err) {
    console.error('[sales error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/commerce/monthly', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const range = { startDate: COMMERCE_TREND_START, endDate: getDateRange(1).endDate };

    const result = await cached(`commerce_monthly_${range.startDate}_${range.endDate}`, async () => {
      const { fx } = await cached('goal_sheet', loadGoalSheet);
      // Normal priority: queued after the Commerce tables (requested first), but not
      // behind the background goal trend, so the chart appears promptly
      const opts = { dimensions: ['year_month', 'campaign_name'], chunk: false, priority: PRIORITY.normal };
      const sources = [
        { key: 'cpas',   accounts: CPAS_ACCOUNTS.local, metrics: ['amount_spent', 'fads_collab_action_omni_purchase', 'fads_collab_ads_value_omni_purchase'], currency: m => MARKETS[m]?.currency.meta },
        { key: 'cpas',   accounts: CPAS_ACCOUNTS.SGD,   metrics: ['amount_spent', 'fads_collab_action_omni_purchase', 'fads_collab_ads_value_omni_purchase'], currency: () => 'SGD' },
        { key: 'tiktok', accounts: ALL_ACCOUNTS.tiktok, metrics: ['amount_spent', 'ttads_gmv_cost', 'ttads_gmv_orders', 'ttads_gmv_gross_revenue'], currency: () => 'SGD', commerceOnly: true },
        { key: 'meta',   accounts: ALL_ACCOUNTS.meta,   metrics: ['amount_spent', 'fads_all_purchases', 'fads_purchase_conversions_all', 'fads_lead'], currency: m => MARKETS[m]?.currency.meta, commerceOnly: true },
        { key: 'google', accounts: ALL_ACCOUNTS.google, metrics: ['amount_spent', 'conversions', 'gadw_metrics_conversions_value'], currency: () => 'SGD', commerceOnly: true },
        { key: 'amazon', accounts: AMAZON_ACCOUNTS, metrics: ['amount_spent', 'amazonads_cost', 'amazonads_total_purchases', 'amazonads_total_sales'], currency: m => MARKETS[m]?.currency.amazon },
      ];

      const markets = {};
      // Per campaign per month (SGD), for "ROAS vs previous month" labels:
      // campaignMonths[market][source][campaign][YYYY-MM] = { spend, orders, revenue }
      const campaignMonths = {};
      const missingFx = new Set();
      const errors = [];
      for (const src of sources) {
        let raw;
        try { raw = await withTimeout(makeQuery(src.accounts, src.metrics, range, { ...opts, ...(src.key === 'amazon' ? { split: false } : {}) }), 75000, src.key); }
        catch (err) { errors.push(`${src.key}: ${err.message}`); console.error('[commerce monthly]', src.key, err.message); continue; }
        if (src.key === 'google') raw = await applyGoogleConversionAction(raw, range, opts).catch(() => raw);
        if (src.key === 'meta') raw = await applyMetaResultsConversion(raw, range, opts);
        for (const row of raw?.data || []) {
          const r = normalizeRow(row);
          if (src.commerceOnly && !isCommerceRow(r)) continue;
          const month = normalizeMonth(r.year_month);
          const market = detectMarket(r.campaign_name);
          if (!month || !MARKETS[market]) continue;
          const cur = src.currency(market) || 'SGD';
          const rate = fx[cur];
          if (!rate) { missingFx.add(cur); continue; }
          const spend = (parseFloat(r.spend) || 0) * rate;
          const revenue = (r.revenue || 0) * rate;
          const orders = r.orders || 0;
          const leads = r.leads || 0;
          if (!spend && !orders && !revenue && !leads) continue;
          const mk = (markets[market] ||= {});
          const bucket = (mk[month] ||= { month, spend: 0, orders: 0, revenue: 0, leads: 0, byPlatform: {} });
          const plat = (bucket.byPlatform[src.key] ||= { spend: 0, orders: 0, revenue: 0, leads: 0 });
          bucket.spend += spend; bucket.orders += orders; bucket.revenue += revenue; bucket.leads += leads;
          plat.spend += spend; plat.orders += orders; plat.revenue += revenue; plat.leads += leads;
          const cm = ((((campaignMonths[market] ||= {})[src.key] ||= {})[r.campaign_name] ||= {})[month] ||= { spend: 0, orders: 0, revenue: 0 });
          cm.spend += spend; cm.orders += orders; cm.revenue += revenue;
        }
      }

      // Every month from the start to now, so gaps show as empty months
      const months = [];
      for (let d = new Date(`${range.startDate.slice(0, 7)}-01T00:00:00Z`); d <= new Date(`${range.endDate}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1)) {
        months.push(d.toISOString().slice(0, 7));
      }
      const out = {};
      for (const code of Object.keys(MARKETS)) {
        out[code] = months.map(month => {
          const b = markets[code]?.[month] || { month, spend: 0, orders: 0, revenue: 0, leads: 0, byPlatform: {} };
          return { ...b, roas: b.spend > 0 && b.revenue > 0 ? b.revenue / b.spend : null };
        });
      }
      if (errors.length === sources.length) throw new Error(errors[0]);
      return { currency: 'SGD', months, dateRange: range, markets: out, campaignMonths, fx, missingFx: [...missingFx], partialErrors: errors };
    }, MONTHLY_TTL);

    res.json(result);
  } catch (err) {
    console.error('[commerce monthly error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Top ads panel (on demand): ad-level results with creative thumbnails for one
// market and date range. Brand lens: the market's Meta + TikTok brand accounts
// (commerce campaigns left out). Commerce lens: the market's Meta CPAS accounts
// with orders / revenue. Thumbnail links from Meta / TikTok expire after about
// a day, so results are cached for 30 minutes.
const TOP_ADS_TTL = 30 * 60 * 1000;

app.get('/api/top-ads', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const market = String(req.query.market || 'sg').toLowerCase();
    const lens = req.query.lens === 'commerce' ? 'commerce' : 'brand';
    if (!MARKETS[market]) return res.status(400).json({ error: `Unknown market ${market}` });
    const range = resolveDateRange(req.query);

    const result = await cached(`topads_${lens}_${market}_${range.startDate}_${range.endDate}`, async () => {
      const { fx } = await cached('goal_sheet', loadGoalSheet);
      const opts = { priority: PRIORITY.user };
      const sources = lens === 'commerce'
        ? [{
            platform: 'meta', label: 'Meta CPAS',
            accounts: [...CPAS_ACCOUNTS.local, ...CPAS_ACCOUNTS.SGD].filter(a => CPAS_MARKET[a] === market),
            currencyOf: a => (CPAS_ACCOUNTS.SGD.includes(a) ? 'SGD' : MARKETS[market].currency.meta),
            dimensions: ['campaign_name', 'ad_name', 'fads_ad_creative_thumbnail_url', 'fads_ad_preview_shareable_link'],
            metrics: ['amount_spent', 'impressions', 'clicks', 'fads_collab_action_omni_purchase', 'fads_collab_ads_value_omni_purchase'],
          }]
        : [
            { platform: 'meta', label: 'Meta', accounts: [ACCOUNTS.meta[market]].filter(Boolean),
              currencyOf: () => MARKETS[market].currency.meta,
              dimensions: ['campaign_name', 'ad_name', 'fads_ad_creative_thumbnail_url', 'fads_ad_preview_shareable_link'],
              metrics: ['amount_spent', 'impressions', 'clicks', 'fads_website_fb_landing_page_views', 'fads_video_thruplay_watched_actions'] },
            { platform: 'tiktok', label: 'TikTok', accounts: [ACCOUNTS.tiktok[market]].filter(Boolean),
              currencyOf: () => MARKETS[market].currency.tiktok,
              dimensions: ['campaign_name', 'ad_name', 'ttads_video_cover_url'],
              metrics: ['amount_spent', 'impressions', 'clicks', 'ttads_total_landing_page_view', 'ttads_video_watched_6s'] },
          ];

      const ads = [];
      const notes = [];
      for (const src of sources) {
        if (!src.accounts.length) continue;
        // One currency per query: group accounts by billing currency
        const groups = new Map();
        for (const a of src.accounts) groups.set(src.currencyOf(a), [...(groups.get(src.currencyOf(a)) || []), a]);
        for (const [currency, accounts] of groups) {
          try {
            const raw = await makeQuery(accounts, src.metrics, range, { ...opts, dimensions: src.dimensions });
            for (const row of raw?.data || []) {
              const r = normalizeRow(row);
              if (detectMarket(r.campaign_name) !== market) continue;
              if (lens === 'brand' && isCommerceRow(row)) continue;
              const spend = parseFloat(r.spend) || 0;
              if (!(spend > 0)) continue;
              const imp = parseFloat(r.impressions) || 0, clicks = parseFloat(r.clicks) || 0;
              ads.push({
                platform: src.platform, platformLabel: src.label,
                ad: r.ad_name, campaign: r.campaign_name, currency,
                thumbnail: r.ad_creative_thumbnail_url || r.video_cover_url || null,
                previewUrl: r.ad_preview_shareable_link || null,
                spend, spendSgd: fx[currency] ? spend * fx[currency] : null,
                impressions: imp, clicks,
                ctr: imp > 0 ? (clicks / imp) * 100 : null,
                cpm: imp > 0 ? (spend / imp) * 1000 : null,
                orders: r.orders || 0, revenue: r.revenue || 0,
                roas: lens === 'commerce' ? r.roas : null,
                landing_page_views: parseFloat(r.landing_page_views) || 0,
              });
            }
          } catch (err) { notes.push(`${src.label}: ${err.message}`); console.error('[top ads]', src.label, err.message); }
        }
      }
      if (!ads.length && notes.length) throw new Error(notes.join(' · '));
      return { market, lens, dateRange: range, ads, notes };
    }, TOP_ADS_TTL);

    res.json(result);
  } catch (err) {
    console.error('[top ads error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/commerce', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const dateRangeObj = resolveDateRange(req.query);

    const result = await cached(`commerce_${dateRangeObj.startDate}_${dateRangeObj.endDate}`, async () => {
      // All table requests are queued together (CPAS local, CPAS SGD, one per
      // Amazon profile) so they go out ahead of the monthly chart's requests
      const notes = [];
      const [localRaw, sgdRaw, amazonRaw] = await Promise.all([
        makeQuery(CPAS_ACCOUNTS.local, CPAS_METRICS, dateRangeObj),
        makeQuery(CPAS_ACCOUNTS.SGD, CPAS_METRICS, dateRangeObj),
        withTimeout(makeQuery(AMAZON_ACCOUNTS, AMAZON_METRICS, dateRangeObj, { split: false }), 75000, 'Amazon').catch(err => {
          notes.push(`Amazon: ${err.message}`);
          console.error('[commerce amazon]', err.message);
          return null;
        }),
      ]);

      const localSplit = splitByMarket(localRaw);
      const sgdSplit   = splitByMarket(sgdRaw);

      // Amazon: one block per market, in that market's Amazon currency
      const amazonSplit = splitByMarket(amazonRaw);

      const markets = Object.fromEntries(
        Object.entries(MARKETS).map(([code, cfg]) => {
          const byCurrency = new Map();
          const add = (currency, rows) => {
            if (!rows.length) return;
            byCurrency.set(currency, [...(byCurrency.get(currency) || []), ...rows]);
          };
          add(cfg.currency.meta, localSplit[code]);
          add('SGD', sgdSplit[code]);
          const cpas = [...byCurrency.entries()]
            .map(([currency, rows]) => ({ ...parsePlatformResult({ data: rows }), currency }))
            .filter(block => block.campaigns.length > 0);
          const amazonBlock = cfg.currency.amazon && amazonSplit[code]?.length
            ? { ...parsePlatformResult({ data: amazonSplit[code] }), currency: cfg.currency.amazon } : null;
          return [code, { cpas, amazon: amazonBlock?.campaigns.length ? amazonBlock : null, marketName: cfg.name }];
        })
      );

      return { markets, dateRange: dateRangeObj, notes };
    });

    res.json(result);
  } catch (err) {
    console.error('[commerce error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

const distPath = join(__dirname, '../frontend/dist');
if (existsSync(distPath)) {
  app.use(express.static(distPath));
  app.get('*', (_req, res) => res.sendFile(join(distPath, 'index.html')));
}

// Log unexpected errors instead of letting them stop the server (a stopped
// server shows up as HTTP 502 from the hosting gateway)
process.on('unhandledRejection', err => console.error('[unhandled rejection]', err?.message || err));
process.on('uncaughtException', err => console.error('[uncaught exception]', err?.message || err));

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
