import { useEffect, useMemo, useRef, useState } from 'react';
import { parseCampaignName, BreakableName } from '../campaignName.jsx';

const PLATFORM_BADGE = {
  tiktok: { label: 'TikTok', light: ['#f0f0f0', '#010101'], dark: ['#1f2937', '#f1f5f9'] },
  meta:   { label: 'Meta',   light: ['#e8f0fe', '#1877F2'], dark: ['#1e3a5f', '#93c5fd'] },
  google: { label: 'Google', light: ['#fce8e6', '#EA4335'], dark: ['#3f1d1d', '#fca5a5'] },
};

const MODEL_HINT = {
  CPM: 'Cost per 1,000 impressions',
  CPLV: 'Cost per landing page view',
  CPV: 'Cost per view (TikTok: 6-second views, Meta: ThruPlays)',
  CPC: 'Cost per click',
  CTR: 'Click-through rate',
};

// Small unit costs (CPV ~0.005) need more decimals than CPMs in VND (~7,000)
function fmtValue(value, currency, isMoney) {
  if (value == null) return '—';
  if (!isMoney) return `${value.toFixed(2)}%`;
  const abs = Math.abs(value);
  const dp = abs >= 1000 ? 0 : abs >= 1 ? 2 : abs >= 0.1 ? 3 : 4;
  return `${currency} ${value.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
}

const fmtPct = p => `${Math.abs(p) < 10 ? Math.abs(p).toFixed(1) : Math.round(Math.abs(p))}%`;

function fmtFlight({ start, end }) {
  const f = s => s ? new Date(`${s}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : '?';
  return start || end ? `${f(start)} – ${f(end)}` : '';
}

// Lead with the part that tells campaigns apart (the descriptor after the year),
// then objective / goal, then the full name wrapped so nothing is cut off.
function CampaignTitle({ name, theme }) {
  const parsed = parseCampaignName(name);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      {parsed && (
        <>
          <div style={{ fontSize: 15, fontWeight: 700, color: theme.textPrimary, lineHeight: 1.3, overflowWrap: 'anywhere' }}>
            {parsed.descriptor}
          </div>
          <div style={{ fontSize: 12, color: theme.textSecondary }}>
            {[parsed.objective, parsed.goal].filter(Boolean).join(' · ')}
          </div>
        </>
      )}
      <div style={{
        fontSize: parsed ? 11 : 13,
        fontWeight: parsed ? 400 : 600,
        color: parsed ? theme.textMuted : theme.textPrimary,
        lineHeight: 1.4,
        overflowWrap: 'anywhere',
      }}>
        <BreakableName name={name} />
      </div>
    </div>
  );
}

// A goal's campaign has ended once its flight end date (from the sheet) is
// before today, or the sheet's status says so
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const hasEnded = g => (g.flight?.end && g.flight.end < todayIso()) || /\b(ended|completed?|finished)\b/i.test(g.sheetStatus || '');

function GoalCard({ g, theme, darkMode, trendPending }) {
  const ended = hasEnded(g);
  const good = darkMode ? '#34d399' : '#047857';
  const bad = darkMode ? '#f87171' : '#b91c1c';
  const goodBg = darkMode ? 'rgba(52,211,153,0.12)' : '#ecfdf5';
  const badBg = darkMode ? 'rgba(248,113,113,0.12)' : '#fef2f2';
  const badge = PLATFORM_BADGE[g.platform] || PLATFORM_BADGE.meta;
  const [badgeBg, badgeFg] = darkMode ? badge.dark : badge.light;

  // For cost goals, going up is bad; for CTR, going up is good
  const trendGood = g.trendPct == null ? null : (g.lowerIsBetter ? g.trendPct <= 0 : g.trendPct >= 0);
  const vsWord = g.diffPct == null ? '' : (g.diffPct > 0 ? 'above' : 'below');

  return (
    <div data-goal-card="1" data-ended={ended ? '1' : undefined} title={ended ? `Campaign ended ${fmtFlight({ start: null, end: g.flight.end }).replace(/^\? – /, '') || ''}`.trim() : undefined} style={{
      background: ended ? theme.surfaceAlt : theme.surface,
      border: `1px solid ${theme.border}`,
      borderTop: `3px solid ${ended || g.onTrack == null ? theme.borderStrong : g.onTrack ? good : bad}`,
      ...(ended ? { opacity: 0.6, filter: 'grayscale(1)' } : {}),
      borderRadius: 12,
      padding: '14px 16px',
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
      minWidth: 0,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', background: badgeBg, color: badgeFg, padding: '2px 8px', borderRadius: 5, fontFamily: "'Space Grotesk', sans-serif" }}>
          {badge.label}
        </span>
        <span title={MODEL_HINT[g.model] || g.model} style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.05em', color: theme.accent, background: theme.accentLight, padding: '2px 8px', borderRadius: 5, fontFamily: "'Space Grotesk', sans-serif", cursor: 'help' }}>
          {g.model}
        </span>
        {ended ? (
          <span style={{ marginLeft: 'auto', fontSize: 10, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', color: theme.textSecondary, background: theme.border, padding: '2px 8px', borderRadius: 5, fontFamily: "'Space Grotesk', sans-serif" }}>Ended</span>
        ) : g.sheetStatus && (
          <span style={{ marginLeft: 'auto', fontSize: 11, color: theme.textMuted }}>{g.sheetStatus}</span>
        )}
      </div>

      <CampaignTitle name={g.campaign} theme={theme} />

      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 16 }}>
        <div>
          <div style={{ fontSize: 10, fontWeight: 600, letterSpacing: '0.07em', textTransform: 'uppercase', color: theme.textMuted, fontFamily: "'Space Grotesk', sans-serif" }}>Actual</div>
          <div style={{ fontSize: 22, fontWeight: 700, color: theme.textPrimary, fontFamily: "'Space Grotesk', sans-serif", letterSpacing: '-0.01em' }}>
            {fmtValue(g.actual, g.currency, g.isMoney)}
          </div>
        </div>
        <div style={{ paddingBottom: 3 }}>
          <div style={{ fontSize: 10, fontWeight: 600, letterSpacing: '0.07em', textTransform: 'uppercase', color: theme.textMuted, fontFamily: "'Space Grotesk', sans-serif" }}>Goal</div>
          <div style={{ fontSize: 14, fontWeight: 600, color: theme.textSecondary, fontFamily: "'Space Grotesk', sans-serif" }}>
            {fmtValue(g.goal, g.currency, g.isMoney)}
          </div>
        </div>
      </div>

      {g.diffPct != null ? (
        <div style={{
          alignSelf: 'flex-start',
          fontSize: 12, fontWeight: 600,
          color: g.onTrack ? good : bad,
          background: g.onTrack ? goodBg : badBg,
          padding: '4px 10px', borderRadius: 999,
        }}>
          {g.onTrack ? '✓' : '!'} {fmtPct(g.diffPct)} {vsWord} goal
        </div>
      ) : (
        <div style={{ fontSize: 12, color: theme.textMuted }}>{g.note || 'No data'}</div>
      )}

      <div style={{ fontSize: 12, color: theme.textSecondary, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
        {g.trendPct != null ? (
          <>
            <span style={{ fontWeight: 600, color: trendGood ? good : bad }}>
              {g.trendPct > 0 ? '▲' : g.trendPct < 0 ? '▼' : '■'} {fmtPct(g.trendPct)}
            </span>
            <span>vs previous period ({fmtValue(g.previous, g.currency, g.isMoney)})</span>
          </>
        ) : trendPending && g.actual != null ? (
          <span style={{ color: theme.textMuted, animation: 'kpi-pulse 1.6s ease-in-out infinite' }}>Loading trend vs previous period…</span>
        ) : g.actual != null ? (
          <span style={{ color: theme.textMuted }}>No delivery in previous period</span>
        ) : null}
      </div>

      <div style={{ fontSize: 11, color: theme.textMuted, marginTop: 'auto' }}>
        Flight {fmtFlight(g.flight)}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- layout
// Goal tracking: a summary, filters (platform pills + campaign checklist), one
// panel per goal metric with a line per campaign (% vs goal, a bar with the
// actual as a dot and the media plan goal as a tick), then full cards for the
// campaigns that are off track. Paused / ended / no-delivery lines sit greyed
// at the bottom of their panel.
const isPaused = g => /paus/i.test(g.sheetStatus || '');
const stateOf = g => (hasEnded(g) ? 'ended' : isPaused(g) ? 'paused' : g.onTrack == null ? 'nodata' : g.onTrack ? 'ok' : 'off');
const STATE_RANK = { off: 0, ok: 1, nodata: 2, paused: 3, ended: 4 };
const shortName = name => parseCampaignName(name)?.descriptor || name;
const MODEL_ORDER = ['CPV', 'CPLV', 'CPM', 'CPC', 'CTR'];
const fmtGoalPct = p => (Math.abs(p) >= 99.5 && p < 0 ? '>99%' : `${Math.abs(p) < 10 ? Math.abs(p).toFixed(1).replace(/\.0$/, '') : Math.round(Math.abs(p))}%`);

function Badge({ platform, darkMode, compact }) {
  const b = PLATFORM_BADGE[platform] || PLATFORM_BADGE.meta;
  const [bg, fg] = darkMode ? b.dark : b.light;
  return (
    <span style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', background: bg, color: fg, padding: '1px 6px', borderRadius: 4, fontFamily: "'Space Grotesk', sans-serif", flexShrink: 0 }}>
      {compact ? (b.label === 'TikTok' ? 'TT' : b.label[0]) : b.label}
    </span>
  );
}

// One campaign line: name + % vs goal, bar, actual / plan goal
function GoalLine({ g, theme, darkMode }) {
  const st = stateOf(g);
  const good = darkMode ? '#34d399' : '#15803d', bad = darkMode ? '#f87171' : '#b91c1c';
  const greyed = st === 'paused' || st === 'ended';
  const max = g.goal > 0 ? g.goal * 1.6 : 1;
  const x = v => `${Math.max(0, Math.min(v, max)) / max * 100}%`;
  const goalX = x(g.goal);
  // Cost goals: under the goal is good (left side green); CTR: over is good
  const okLeft = g.lowerIsBetter !== false;
  const zoneGood = darkMode ? 'rgba(52,211,153,0.16)' : '#dcfce7', zoneBad = darkMode ? 'rgba(248,113,113,0.16)' : '#fee2e2';
  const above = g.diffPct != null && g.diffPct > 0;
  const tip = [g.campaign, g.flight ? `Flight ${fmtFlight(g.flight)}` : '',
    g.trendPct != null ? `${g.trendPct > 0 ? '▲' : '▼'} ${fmtPct(g.trendPct)} vs previous period (${fmtValue(g.previous, g.currency, g.isMoney)})` : '',
    st === 'ended' ? 'Ended' : st === 'paused' ? 'Paused' : ''].filter(Boolean).join('\n');
  return (
    <div data-goal-line={g.campaign} data-state={st} title={tip} style={{ padding: '8px 0 9px', borderTop: `1px solid ${theme.border}`, opacity: greyed ? 0.55 : 1 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 12.5 }}>
        <Badge platform={g.platform} darkMode={darkMode} />
        <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', lineHeight: 1.3, color: theme.textPrimary, fontWeight: 600 }}>
          {shortName(g.campaign)}{st === 'paused' ? ' · paused' : st === 'ended' ? ' · ended' : ''}
        </span>
        {g.diffPct != null && (
          <span data-goal-pct style={{ fontSize: 11, fontWeight: 700, padding: '2px 7px', borderRadius: 999, whiteSpace: 'nowrap',
            color: g.onTrack ? good : bad, background: g.onTrack ? (darkMode ? 'rgba(52,211,153,0.14)' : '#dcfce7') : (darkMode ? 'rgba(248,113,113,0.14)' : '#fee2e2') }}>
            {above ? '▲' : '▼'} {fmtGoalPct(g.diffPct)} {above ? 'above' : 'below'} goal
          </span>
        )}
      </div>
      {g.actual != null && g.goal > 0 ? (
        <div style={{ position: 'relative', height: 16, margin: '6px 2px 2px' }} role="img" aria-label={`Actual ${fmtValue(g.actual, g.currency, g.isMoney)}, goal ${fmtValue(g.goal, g.currency, g.isMoney)}`}>
          <div style={{ position: 'absolute', top: 4, height: 8, left: 0, width: goalX, background: okLeft ? zoneGood : zoneBad, borderRadius: '4px 0 0 4px' }} />
          <div style={{ position: 'absolute', top: 4, height: 8, left: goalX, right: 0, background: okLeft ? zoneBad : zoneGood, borderRadius: '0 4px 4px 0' }} />
          <div style={{ position: 'absolute', top: 0, height: 16, width: 2, left: goalX, background: theme.textPrimary }} />
          <div style={{ position: 'absolute', top: 2, width: 12, height: 12, borderRadius: '50%', transform: 'translateX(-50%)', left: x(g.actual),
            background: greyed ? theme.borderStrong : g.onTrack ? good : bad, border: `2px solid ${theme.surface}`, boxShadow: '0 0 0 1px rgba(15,23,42,0.2)' }} />
        </div>
      ) : (
        <div style={{ fontSize: 11.5, color: theme.textMuted, margin: '6px 0 2px' }}>{g.note || 'No delivery in this period'}</div>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 11.5, color: theme.textSecondary, marginTop: 2 }}>
        <span>Actual <b style={{ color: theme.textPrimary, fontFamily: "'Space Grotesk', sans-serif" }}>{fmtValue(g.actual, g.currency, g.isMoney)}</b></span>
        <span>Plan goal <b style={{ color: theme.textPrimary, fontFamily: "'Space Grotesk', sans-serif" }}>{fmtValue(g.goal, g.currency, g.isMoney)}</b></span>
      </div>
    </div>
  );
}

function Pill({ on, children, onClick, theme, ...rest }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on} {...rest} style={{
      border: `1px solid ${on ? theme.accent : theme.border}`, background: on ? theme.accentLight : theme.surface, color: on ? theme.accent : theme.textSecondary,
      borderRadius: 999, padding: '4px 11px', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', fontFamily: "'DM Sans', sans-serif", whiteSpace: 'nowrap',
    }}>{children}</button>
  );
}

// Campaign checklist (searchable), opened from a pill
function CampaignFilter({ goals, selected, setSelected, theme, darkMode }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const esc = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  const names = useMemo(() => {
    const by = new Map();
    for (const g of goals) {
      const n = shortName(g.campaign);
      const e = by.get(n) || new Set();
      e.add(g.platform); by.set(n, e);
    }
    return [...by.entries()].map(([n, ps]) => ({ n, ps: [...ps] }));
  }, [goals]);
  const shown = names.filter(x => x.n.toLowerCase().includes(q.trim().toLowerCase()));
  const toggle = n => setSelected(sel => (sel.includes(n) ? sel.filter(x => x !== n) : [...sel, n]));
  const label = selected.length === 0 ? 'All campaigns' : selected.length === 1 ? selected[0] : `${selected.length} campaigns`;
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <Pill on={selected.length > 0} theme={theme} onClick={() => setOpen(o => !o)} aria-haspopup="listbox" aria-expanded={open} data-campaign-filter>
        {label} ▾
      </Pill>
      {open && (
        <div role="listbox" aria-multiselectable="true" style={{ position: 'absolute', top: 'calc(100% + 6px)', left: 0, zIndex: 20, width: 300, maxWidth: '80vw', background: theme.surface, border: `1px solid ${theme.border}`, borderRadius: 12, boxShadow: '0 12px 32px rgba(8,13,26,0.18)', padding: 8 }}>
          <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search campaigns…" aria-label="Search campaigns"
            style={{ width: '100%', boxSizing: 'border-box', border: `1px solid ${theme.borderStrong}`, borderRadius: 8, padding: '7px 10px', fontSize: 13, background: theme.surface, color: theme.textPrimary, fontFamily: "'DM Sans', sans-serif", marginBottom: 6 }} />
          <div style={{ maxHeight: 280, overflowY: 'auto' }}>
            {shown.map(({ n, ps }) => {
              const sel = selected.includes(n);
              return (
                <div key={n} role="option" aria-selected={sel} data-campaign-option={n} onClick={() => toggle(n)}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px', borderRadius: 6, fontSize: 13, color: theme.textPrimary, cursor: 'pointer', background: sel ? theme.surfaceAlt : 'transparent' }}>
                  <span aria-hidden="true" style={{ width: 15, height: 15, borderRadius: 4, border: `1.5px solid ${sel ? theme.accent : theme.borderStrong}`, background: sel ? theme.accent : 'transparent', color: '#fff', fontSize: 11, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{sel ? '✓' : ''}</span>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{n}</span>
                  <span style={{ display: 'flex', gap: 3 }}>{ps.map(p => <Badge key={p} platform={p} darkMode={darkMode} />)}</span>
                </div>
              );
            })}
            {shown.length === 0 && <div style={{ fontSize: 12.5, color: theme.textMuted, padding: 6 }}>No campaign matches.</div>}
          </div>
        </div>
      )}
    </div>
  );
}

// Plain text for clients (WhatsApp, Slack, email)
function summaryText(list, { marketName, rangeLabel }) {
  const live = list.filter(g => ['ok', 'off'].includes(stateOf(g)));
  const line = g => `• ${shortName(g.campaign)} (${PLATFORM_BADGE[g.platform]?.label || g.platform}, ${g.model}): ${fmtValue(g.actual, g.currency, g.isMoney)} vs goal ${fmtValue(g.goal, g.currency, g.isMoney)}, ${fmtGoalPct(g.diffPct)} ${g.diffPct > 0 ? 'above' : 'below'} goal`;
  const off = live.filter(g => stateOf(g) === 'off'), ok = live.filter(g => stateOf(g) === 'ok');
  return [
    `${marketName || ''} · goal tracking${rangeLabel ? `, ${rangeLabel}` : ''}`.trim(),
    `${ok.length} of ${live.length} live campaigns on track.`,
    ...(off.length ? ['', 'Off track', ...off.map(line)] : []),
    ...(ok.length ? ['', 'On track', ...ok.map(line)] : []),
  ].join('\n');
}

export default function GoalTracker({ theme, darkMode, goals, loading, error, previousRange, previousError, trendLoaded, hiddenRows, marketName, rangeLabel }) {
  const trendPending = !trendLoaded && !previousError;
  const [expanded, setExpanded] = useState(true);
  const [platform, setPlatform] = useState('all');
  const [picked, setPicked] = useState([]);
  const [copied, setCopied] = useState(false);
  const list = goals || [];

  // Filters (a picked campaign that is not in this market's goals is ignored)
  const available = new Set(list.map(g => shortName(g.campaign)));
  const campaigns = picked.filter(n => available.has(n));
  const byCampaign = list.filter(g => !campaigns.length || campaigns.includes(shortName(g.campaign)));
  const shown = byCampaign.filter(g => platform === 'all' || g.platform === platform);
  const platforms = ['tiktok', 'meta', 'google'].filter(p => list.some(g => g.platform === p));
  const filtered = platform !== 'all' || campaigns.length > 0;

  const count = st => shown.filter(g => stateOf(g) === st).length;
  const ok = count('ok'), off = count('off'), live = ok + off, paused = count('paused'), ended = count('ended'), nodata = count('nodata');
  const panels = MODEL_ORDER.concat([...new Set(shown.map(g => g.model))].filter(m => !MODEL_ORDER.includes(m)))
    .map(m => ({ m, rows: shown.filter(g => g.model === m).sort((a, b) => STATE_RANK[stateOf(a)] - STATE_RANK[stateOf(b)] || (b.diffPct ?? -1e9) * (b.lowerIsBetter === false ? -1 : 1) - (a.diffPct ?? -1e9) * (a.lowerIsBetter === false ? -1 : 1)) }))
    .filter(p => p.rows.length);
  const attention = shown.filter(g => stateOf(g) === 'off');

  const copy = async e => {
    e.stopPropagation();
    const text = summaryText(shown, { marketName, rangeLabel });
    try { await navigator.clipboard.writeText(text); }
    catch {
      const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch { /* ignore */ }
      ta.remove();
    }
    setCopied(true); setTimeout(() => setCopied(false), 2000);
  };

  const hidden = hiddenRows?.length ? hiddenRows : null;
  const hiddenNote = hidden && (
    <div style={{ fontSize: 12.5, color: darkMode ? '#fcd34d' : '#92400e', background: darkMode ? 'rgba(252,211,77,0.08)' : '#fffbeb', border: `1px solid ${darkMode ? 'rgba(252,211,77,0.25)' : '#fde68a'}`, borderRadius: 8, padding: '8px 12px', margin: '12px 20px 0', lineHeight: 1.5 }}>
      Row{hidden.length > 1 || hidden[0].includes('–') ? 's' : ''} {hidden.join(', ')} of the goals sheet {hidden.length > 1 || hidden[0].includes('–') ? 'are' : 'is'} hidden (usually a filter in Google Sheets), so {hidden.length > 1 || hidden[0].includes('–') ? 'their' : 'its'} goals can't be read. Turn the filter off (Data → Remove filter), or use Data → Filter views, which doesn't hide rows for everyone.
    </div>
  );
  const fmtD = s => new Date(`${s}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const label = { fontSize: 10.5, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase', color: theme.textMuted, fontFamily: "'Space Grotesk', sans-serif" };
  const good = darkMode ? '#34d399' : '#15803d', bad = darkMode ? '#f87171' : '#b91c1c';
  const seg = n => `${(n / Math.max(1, shown.length)) * 100}%`;

  return (
    <div data-goal-tracker style={{ background: theme.surface, border: `1px solid ${theme.border}`, borderRadius: 14, marginBottom: 20 }}>
      <div onClick={() => setExpanded(e => !e)}
        style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 20px', cursor: 'pointer', userSelect: 'none', flexWrap: 'wrap', borderBottom: expanded ? `1px solid ${theme.border}` : 'none' }}>
        <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', color: theme.textPrimary, fontFamily: "'Space Grotesk', sans-serif" }}>Goal Tracking</span>
        <span style={{ fontSize: 13, color: theme.textMuted }}>
          {loading ? 'Loading goals…' : error ? '' : list.length === 0 ? 'No goals' : 'goals from the MajorPace media plan'}
          {!loading && previousRange && (trendPending ? ' · loading trend…' : ` · trend vs ${fmtD(previousRange.startDate)} – ${fmtD(previousRange.endDate)}`)}
        </span>
        {list.length > 0 && expanded && (
          <button type="button" onClick={copy} data-copy-summary style={{ marginLeft: 'auto', border: `1px solid ${theme.border}`, background: copied ? theme.accentLight : theme.surfaceAlt, color: copied ? theme.accent : theme.textSecondary,
            borderRadius: 8, padding: '5px 11px', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', fontFamily: "'DM Sans', sans-serif" }}>
            {copied ? '✓ Copied' : '⧉ Copy summary for client'}
          </button>
        )}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={theme.textMuted} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
          style={{ marginLeft: list.length > 0 && expanded ? 0 : 'auto', transition: 'transform 0.2s', transform: expanded ? 'none' : 'rotate(-90deg)' }}>
          <path d="M6 9l6 6 6-6"/>
        </svg>
      </div>

      {expanded && (
        <>
          {error && <div style={{ fontSize: 13, color: darkMode ? '#fca5a5' : '#991b1b', padding: '14px 20px' }}>Could not load goals: {error}</div>}
          {previousError && !error && <div style={{ fontSize: 12, color: theme.textMuted, padding: '10px 20px 0' }}>Previous-period trend unavailable: {previousError}</div>}
          {hiddenNote}
          {loading && list.length === 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 12, padding: '16px 20px' }}>
              {[0, 1, 2].map(i => <div key={i} style={{ height: 160, background: theme.surfaceAlt, borderRadius: 12, animation: 'kpi-pulse 1.6s ease-in-out infinite' }} />)}
            </div>
          )}
          {!loading && !error && list.length === 0 && (
            <div style={{ fontSize: 13, color: theme.textMuted, padding: '14px 20px' }}>
              No goals for {marketName || 'this market'} in the MajorPace sheet{hidden ? ' that the dashboard can see' : ''}.
            </div>
          )}

          {list.length > 0 && (
            <>
              {/* Filters */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 20px', borderBottom: `1px solid ${theme.border}`, flexWrap: 'wrap' }}>
                <span style={label}>Platform</span>
                <Pill on={platform === 'all'} theme={theme} onClick={() => setPlatform('all')} data-platform-filter="all">All <span style={{ opacity: 0.65 }}>{byCampaign.length}</span></Pill>
                {platforms.map(p => (
                  <Pill key={p} on={platform === p} theme={theme} onClick={() => setPlatform(p)} data-platform-filter={p}>
                    {PLATFORM_BADGE[p].label} <span style={{ opacity: 0.65 }}>{byCampaign.filter(g => g.platform === p).length}</span>
                  </Pill>
                ))}
                <span style={{ width: 1, height: 20, background: theme.border, margin: '0 6px' }} />
                <span style={label}>Campaign</span>
                <CampaignFilter goals={list.filter(g => platform === 'all' || g.platform === platform)} selected={campaigns} setSelected={setPicked} theme={theme} darkMode={darkMode} />
                {filtered && (
                  <button type="button" onClick={() => { setPlatform('all'); setPicked([]); }} style={{ marginLeft: 'auto', border: 'none', background: 'none', color: theme.accent, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', fontFamily: "'DM Sans', sans-serif" }}>
                    Clear filters
                  </button>
                )}
              </div>

              {/* Summary + one panel per goal metric */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 22, padding: '16px 20px 18px', opacity: loading ? 0.6 : 1 }}>
                <div data-goal-summary style={{ flex: '0 0 210px' }}>
                  <div style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 32, fontWeight: 700, lineHeight: 1, color: theme.textPrimary }}>
                    {ok} <span style={{ fontSize: 18, color: theme.textMuted }}>of {live} live on track</span>
                  </div>
                  <div style={{ display: 'flex', height: 9, borderRadius: 5, overflow: 'hidden', marginTop: 10, background: theme.surfaceAlt }}>
                    <span style={{ width: seg(ok), background: good }} /><span style={{ width: seg(off), background: bad }} /><span style={{ width: seg(paused + ended + nodata), background: theme.borderStrong }} />
                  </div>
                  <div style={{ marginTop: 8, fontSize: 12, color: theme.textSecondary, lineHeight: 1.9 }}>
                    <div><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: good, marginRight: 6 }} />{ok} on track</div>
                    <div><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: bad, marginRight: 6 }} />{off} off track</div>
                    {paused > 0 && <div><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: theme.borderStrong, marginRight: 6 }} />{paused} paused</div>}
                    {ended > 0 && <div><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: theme.borderStrong, marginRight: 6 }} />{ended} ended</div>}
                    {nodata > 0 && <div><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: theme.borderStrong, marginRight: 6 }} />{nodata} no delivery</div>}
                  </div>
                  {filtered && <div style={{ fontSize: 11.5, color: theme.textMuted, marginTop: 6 }}>Showing {shown.length} of {list.length} campaigns</div>}
                  <div style={{ fontSize: 11.5, color: theme.textMuted, marginTop: 10, lineHeight: 1.5, maxWidth: 210 }}>
                    Dot = actual · black tick = media plan goal · green = better than goal · red = worse. Hover a line for the full name, trend and flight.
                  </div>
                </div>
                <div style={{ flex: '1 1 520px', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(260px, 100%), 1fr))', gap: 14, alignItems: 'start', minWidth: 0 }}>
                  {panels.map(({ m, rows }) => {
                    const lv = rows.filter(g => ['ok', 'off'].includes(stateOf(g)));
                    const goalsSet = rows.map(g => g.goal).filter(v => v > 0);
                    const lo = Math.min(...goalsSet), hi = Math.max(...goalsSet);
                    const cur = rows[0].currency, money = rows[0].isMoney;
                    const sameCur = rows.every(g => g.currency === cur);
                    return (
                      <div key={m} data-goal-panel={m} style={{ border: `1px solid ${theme.border}`, borderRadius: 12, padding: '12px 14px 6px', minWidth: 0 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
                          <span title={MODEL_HINT[m] || m} style={{ ...label, color: theme.textPrimary, fontSize: 12, cursor: 'help' }}>{m}</span>
                          <span style={{ fontSize: 11.5, color: theme.textMuted }}>{rows.length} campaign{rows.length === 1 ? '' : 's'} · {lv.filter(g => g.onTrack).length} of {lv.length} live on track</span>
                        </div>
                        {goalsSet.length > 0 && sameCur && (
                          <div style={{ fontSize: 11.5, color: theme.textSecondary, background: theme.surfaceAlt, borderRadius: 6, padding: '5px 8px', margin: '6px 0 8px' }}>
                            Plan goal{lo === hi ? `: ${fmtValue(lo, cur, money)}` : `s: ${fmtValue(lo, cur, money)} – ${fmtValue(hi, cur, money).replace(`${cur} `, '')}`}
                          </div>
                        )}
                        {rows.map(g => <GoalLine key={`${g.platform}-${g.campaign}`} g={g} theme={theme} darkMode={darkMode} />)}
                      </div>
                    );
                  })}
                  {panels.length === 0 && <div style={{ fontSize: 13, color: theme.textMuted }}>No campaigns match these filters.</div>}
                </div>
              </div>

              {/* Off-track campaigns in full */}
              {attention.length > 0 && (
                <div data-needs-attention style={{ padding: '14px 20px 18px', borderTop: `1px solid ${theme.border}` }}>
                  <div style={{ ...label, color: bad, marginBottom: 10 }}>Needs attention ({attention.length})</div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 12 }}>
                    {attention.map(g => <GoalCard key={`${g.platform}-${g.campaign}`} g={g} theme={theme} darkMode={darkMode} trendPending={trendPending} />)}
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
