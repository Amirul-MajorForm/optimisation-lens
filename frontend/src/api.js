// Every request is for the selected client (see clients.js); the server
// defaults to OATSIDE when no client is given.
let currentClient = 'oatside';
export const setApiClient = id => { currentClient = id; };
const withClient = url => `${url}${url.includes('?') ? '&' : '?'}client=${encodeURIComponent(currentClient)}`;

const apiFetch = (url, opts) => fetch(url, opts);

// Plain-language messages for errors that come without one (e.g. the host
// cutting off a request that waited too long on Two Minute Reports)
function httpMessage(status) {
  if (status === 502 || status === 503 || status === 504) {
    return 'The data took too long to arrive from Two Minute Reports, so the request was cut off. Try Refresh in a minute; if it keeps happening, the ad platforms may be slow to respond right now.';
  }
  return `Something went wrong loading this data (error ${status}). Try Refresh.`;
}

// Welcome page: top pacing flags / performance flags across every client
export async function fetchFlags(signal, kind = 'pacing', demo = false) {
  const res = await apiFetch(`${kind === 'performance' ? '/api/flags/performance' : '/api/flags'}${demo ? '?demo=1' : ''}`, { signal });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || httpMessage(res.status));
  }
  return res.json();
}

async function getJSON(path, { dateRange, startDate, endDate }, signal, extra = {}) {
  const params = new URLSearchParams({ dateRange: String(dateRange), ...extra });
  if (startDate && endDate) {
    params.set('startDate', startDate);
    params.set('endDate', endDate);
  }
  const res = await apiFetch(withClient(`${path}?${params}`), { signal });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || httpMessage(res.status));
  }
  return res.json();
}

// Brand Lens: non-CPAS accounts (plus _Sales_ / _Conversion_ campaigns split out for Commerce Lens)
export const fetchDashboard = (params, signal) => getJSON('/api/dashboard', params, signal);

// Brand Lens goal tracking: goals from the MajorPace sheet scored for this range
export const fetchGoals = (params, signal, { trend = false } = {}) =>
  getJSON('/api/goals', params, signal, trend ? { trend: '1' } : {});

// Drill-down: a campaign's ad sets, or (with adset) an ad set's ads
export const fetchDrill = (params, { platform, lens, campaign, adset, scope }, signal) =>
  getJSON('/api/drill', params, signal, { platform, lens, campaign, ...(adset ? { adset } : {}), ...(scope ? { scope } : {}) });

// Campaign status (ended / paused / removed) per platform, for greying out rows
export const fetchStatus = (params, signal) => getJSON('/api/status', params, signal);

// Search Lens: Google keywords / search terms + Amazon search terms (all markets)
export const fetchSearch = (params, signal) => getJSON('/api/search', params, signal);
// Search Lens views loaded only when opened: Movers (previous period) and Headroom (impression share)
export const fetchSearchPrevious = (params, signal) => getJSON('/api/search/previous', params, signal);
export const fetchSearchHeadroom = (params, signal) => getJSON('/api/search/headroom', params, signal);

// Pacing Lens: MajorPace sheet rows; platform links load separately (slower)
export async function fetchPacing(signal, fresh = false) {
  const res = await apiFetch(withClient(`/api/pacing${fresh ? '?fresh=1' : ''}`), { signal });
  if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error(b.error || `HTTP ${res.status}`); }
  return res.json();
}
export async function fetchPacingLinks(signal) {
  const res = await apiFetch(withClient('/api/pacing/links'), { signal });
  if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error(b.error || `HTTP ${res.status}`); }
  return res.json();
}

// Campaign trend chart: daily data for one campaign, requested only when opened
export const fetchTrend = (params, { campaign, platform, lens, lpv = false, rev = false }, signal) =>
  getJSON('/api/trend', params, signal, { campaign, platform, lens, ...(lpv ? { lpv: '1' } : {}), ...(rev ? { rev: '1' } : {}) });

// Commerce Lens header chart: monthly totals since the start of the year,
// independent of the date filter
export async function fetchCommerceMonthly(signal) {
  const res = await apiFetch(withClient('/api/commerce/monthly'), { signal });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || httpMessage(res.status));
  }
  return res.json();
}

// Sales Lens: mega-sale periods for one market (Meta CPAS), since start of year
export async function fetchSales(market, signal) {
  const res = await apiFetch(withClient(`/api/sales?market=${encodeURIComponent(market)}`), { signal });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || httpMessage(res.status));
  }
  return res.json();
}

// Top ads drawer: ad-level results with thumbnails, loaded when opened
export const fetchTopAds = (params, { market, lens }, signal) =>
  getJSON('/api/top-ads', params, signal, { market, lens });

// Commerce Lens: Meta CPAS accounts, only requested when the tab is opened
export const fetchCommerce = (params, signal) => getJSON('/api/commerce', params, signal);
