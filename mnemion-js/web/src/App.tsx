import { useEffect, useRef, useState } from 'react';
import './notebook.css';
import { store } from './store';
import { COMPONENTS, StackView, PeekDialog, type Facet, type ViewSpec } from './views';
import { PageView, type Page } from './PageView';
import { AlignmentPanel, CreateEntryDialog } from './relations';
import type { RelationItem } from '../../shared/core/relation-view';
import { isViewType } from '../../shared/core/view-palette';

interface Pattern {
  name: string;
  description: string;
  facets: Facet[];
  computed?: { name: string }[];
  entry_count: number;
  latest_activity?: string | null;
}

function parseDate(val: unknown): Date | null {
  if (!val) return null;
  const s = String(val);
  const d = new Date(s.replace(' ', 'T') + (s.includes('Z') ? '' : 'Z'));
  return isNaN(d.getTime()) ? null : d;
}
function relativeTime(val: unknown): string {
  const d = parseDate(val);
  if (!d) return '';
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function withComputedFacets(p: Pattern): Pattern {
  if (!p.computed?.length) return p;
  return { ...p, facets: [...p.facets, ...p.computed.map((c) => ({ name: c.name, type: 'number', computed: true }))] };
}

/** Loaded patterns whose entries carry computed facets. */
function derivedPatterns(ps: Pattern[]): Set<string> {
  return new Set(ps.filter((p) => p.computed?.length && store.has(p.name)).map((p) => p.name));
}

// A rollup moves when anything it reads changes — an expense, its link, the
// budget line itself — so a loaded derived pattern refetches on any data change
// (debounced: a batch of writes is one refetch). They're small: budget lines.
let derivedTimer: ReturnType<typeof setTimeout> | undefined;
function refreshDerived(derived: Set<string>, changed: string[]) {
  if (!derived.size || !changed.length) return;
  clearTimeout(derivedTimer);
  derivedTimer = setTimeout(() => {
    for (const name of derived) {
      fetch(`/api/query/${encodeURIComponent(name)}`).then((r) => r.json())
        .then((d) => store.load(name, d.entries || [])).catch(() => { /* keep what's shown */ });
    }
  }, 150);
}

export default function App() {
  const [patterns, setPatterns] = useState<Pattern[]>([]);
  const [charter, setCharter] = useState<Record<string, string>>({});
  const [guidance, setGuidance] = useState('');
  const [views, setViews] = useState<ViewSpec[]>([]);
  const [pages, setPages] = useState<Page[]>([]);
  const [ready, setReady] = useState(false);
  const [selected, setSelected] = useState<Pattern | null>(null);
  const [selectedPagePath, setSelectedPagePath] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [activeView, setActiveView] = useState<string | null>(null); // which named view is showing
  const [peek, setPeek] = useState<{ pattern: string; id: number } | null>(null); // related-entry popup
  const [relations, setRelations] = useState<RelationItem[]>([]); // the registry (index `relations`)
  const [creating, setCreating] = useState(false); // the new-entry form for the open pattern

  const patternsRef = useRef<Pattern[]>([]);
  const selRef = useRef<Pattern | null>(null);
  selRef.current = selected;

  function pushHash(name?: string) {
    history.replaceState(null, '', name ? `#${name}` : location.pathname);
  }

  async function selectPattern(p: Pattern) {
    setSelected(p);
    setSelectedPagePath(null);
    setActiveView(null); // reset to the pattern's default view
    setMenuOpen(false);
    pushHash(p.name);
    setLoading(true);
    try {
      const res = await fetch(`/api/query/${p.name}`);
      const data = await res.json();
      store.load(p.name, data.entries || []);
    } catch { store.load(p.name, []); }
    setLoading(false);
  }
  const selectRef = useRef(selectPattern);
  selectRef.current = selectPattern;

  function selectPage(p: Page) {
    setSelectedPagePath(p.path);
    setSelected(null);
    setMenuOpen(false);
    pushHash(`page:${p.path}`);
  }

  function goCover() { setSelected(null); setSelectedPagePath(null); setMenuOpen(false); pushHash(); }

  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnect: ReturnType<typeof setTimeout>;
    let closed = false;
    // Reconnect backoff: 3s doubling to 60s (+ jitter), reset on a successful
    // open. A flat 3s retry means a parked tab hammers a down worker 1,200×/hr
    // — and every /ws attempt wakes the hive Durable Object, which is billed
    // work. Backoff caps a dead tab at ~60/hr while a live one still recovers
    // in seconds.
    let retryMs = 3000;

    async function loadIndex(): Promise<Pattern[]> {
      const res = await fetch('/api/index');
      if (res.redirected || res.status === 401) { location.href = '/login'; return []; }
      const idx = await res.json();
      // Computed facets (rollups + formulas) join the facet list as read-only
      // numbers, so every view can show them like any other column.
      const ps: Pattern[] = (idx.patterns || []).map(withComputedFacets);
      setPatterns(ps);
      patternsRef.current = ps;
      setCharter(idx.charter || {});
      setGuidance(idx.guidance || '');
      setViews(idx.views || []);
      setPages(idx.pages || []);
      setRelations(idx.relations || []);
      return ps;
    }

    function connect() {
      if (closed) return;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${location.host}/ws`);
      ws.onopen = () => { retryMs = 3000; };
      ws.onmessage = async (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (msg.type !== 'changed') return;
          const changed: string[] = msg.patterns || [];
          // Panels that derive from several patterns (the alignment view) refetch
          // on their own when a change touches what they read.
          window.dispatchEvent(new CustomEvent('mnemion:changed', { detail: { patterns: changed } }));
          // UI structure changed — the agent reworked a view spec (_views) or the
          // schema/a facet's format (_schema). Re-fetch the specs and re-render the
          // open pattern IN PLACE: no reload. This is the live hyperdesk — the user
          // watches their agent rework the UI. We also refresh `selected` so facet
          // changes (e.g. set_facet_format) flow into the view's facets prop.
          if (changed.includes('_schema') || changed.includes('_views') || changed.includes('_pages')) {
            const ps = await loadIndex();
            const sel = selRef.current;
            if (sel) { const fresh = ps.find((p) => p.name === sel.name); if (fresh) setSelected(fresh); }
            // the open page is derived from `pages` (refreshed by loadIndex), so it
            // re-renders in place with no extra work.
            return;
          }
          // Surgical: patch exactly the changed entry in the store → only its card redraws.
          // A pattern with computed facets is refetched instead (below): the delta
          // carries stored facets only, and any write can move a rollup.
          const derived = derivedPatterns(patternsRef.current);
          if (msg.delta && store.has(msg.delta.pattern) && !derived.has(msg.delta.pattern)) store.applyDelta(msg.delta);
          refreshDerived(derived, changed);
          // Keep sidebar counts/recency fresh (cheap); refetch entries only if we
          // can't patch (coarse change to the open pattern, e.g. a batch).
          loadIndex();
          const sel = selRef.current;
          if (!msg.delta && sel && changed.includes(sel.name)) {
            const res = await fetch(`/api/query/${sel.name}`);
            store.load(sel.name, (await res.json()).entries || []);
          }
        } catch { /* ignore */ }
      };
      ws.onclose = () => {
        ws = null;
        if (closed) return;
        reconnect = setTimeout(connect, retryMs + Math.random() * 1000);
        retryMs = Math.min(retryMs * 2, 60000);
      };
      ws.onerror = () => ws?.close();
    }

    loadIndex().then((ps) => {
      setReady(true);
      const name = location.hash.slice(1);
      if (name.startsWith('page:')) { setSelectedPagePath(name.slice(5)); }
      else if (name) { const m = ps.find((p) => p.name === name); if (m) selectRef.current(m); }
    });
    connect();
    return () => { closed = true; clearTimeout(reconnect); ws?.close(); };
  }, []);

  // A relation chip fires this event to open the related entry as a read-only
  // peek — wherever the chip is rendered, in any view.
  useEffect(() => {
    const handler = (e: Event) => {
      const d = (e as CustomEvent).detail || {};
      if (d.pattern && d.id != null) setPeek({ pattern: String(d.pattern), id: Number(d.id) });
    };
    window.addEventListener('mnemion:open-entry', handler);
    return () => window.removeEventListener('mnemion:open-entry', handler);
  }, []);

  const userPatterns = patterns.filter((p) => !p.name.startsWith('_'));
  const kernelPatterns = patterns.filter((p) => p.name.startsWith('_'));
  const charterEntries = Object.entries(charter).filter(([, v]) => v && String(v).trim());
  // A pattern can carry several views (a table AND a chart, say). Show the active
  // one, defaulting to the view named "default", else the first.
  // A page is derived from `pages` by its path, so a mutate to _pages re-renders
  // the open page in place (pages refresh via loadIndex).
  const selectedPage = selectedPagePath ? pages.find((p) => p.path === selectedPagePath) ?? null : null;
  const patternViews = selected ? views.filter((v) => v.pattern === selected.name) : [];
  const selectedView = patternViews.find((v) => v.name === activeView) ?? patternViews.find((v) => v.name === 'default') ?? patternViews[0];
  // Dispatch through the component palette, keyed by view_type. An unknown type
  // (legacy/invalid row) falls back to the stack with a visible note rather than
  // silently pretending — the registry, not a hidden ternary, is the contract.
  const vt = selectedView?.view_type;
  const View = vt && isViewType(vt) ? COMPONENTS[vt] : null;
  const unknownView = !!selectedView && !View;
  const wide = !!selectedPage || vt === 'board' || vt === 'table' || vt === 'chart';

  return (
    <div className={`shell${menuOpen ? ' menu-open' : ''}`}>
      <header className="topbar">
        <button className="menu-btn" onClick={() => setMenuOpen((o) => !o)} aria-label="patterns"><span /><span /><span /></button>
        <button className="wordmark mobile-word" onClick={goCover}>mnemion</button>
        <span className="topbar-current">{selected?.name ?? ''}</span>
      </header>

      <aside className="sidebar">
        <button className="wordmark" onClick={goCover}>mnemion<span className="wordmark-sub">a notebook</span></button>
        <nav className="patterns">
          {userPatterns.map((p) => (
            <button key={p.name} className={`pat${selected?.name === p.name ? ' active' : ''}`} onClick={() => selectPattern(p)}>
              <span className="pat-name">{p.name}</span>
              <span className="pat-meta">
                <span className="pat-count">{p.entry_count}</span>
                {p.latest_activity && <span className="pat-time">{relativeTime(p.latest_activity)}</span>}
              </span>
            </button>
          ))}
        </nav>
        {pages.length > 0 && (
          <>
            <div className="group-label">pages</div>
            <nav className="patterns pages-nav">
              {pages.map((p) => (
                <button key={p.path} className={`pat${selectedPage?.path === p.path ? ' active' : ''}`} onClick={() => selectPage(p)}>
                  <span className="pat-name">{p.name}</span>
                </button>
              ))}
            </nav>
          </>
        )}
        {kernelPatterns.length > 0 && (
          <>
            <div className="group-label">system</div>
            <nav className="patterns kernel">
              {kernelPatterns.map((p) => (
                <button key={p.name} className={`pat pat-sys${selected?.name === p.name ? ' active' : ''}`} onClick={() => selectPattern(p)}>
                  <span className="pat-name">{p.name}</span>
                  <span className="pat-count">{p.entry_count}</span>
                </button>
              ))}
            </nav>
          </>
        )}
      </aside>

      <button className="scrim" aria-label="close menu" onClick={() => setMenuOpen(false)} />

      <main className={`main${wide ? ' main-wide' : ''}`}>
        {selectedPage ? (
          <section className="pattern-view">
            <header className="pattern-head">
              <h1>{selectedPage.title || selectedPage.name}</h1>
            </header>
            <PageView page={selectedPage} patterns={patterns} views={views} />
          </section>
        ) : !selected ? (
          <section className="cover">
            <div className="cover-mark">mnemion</div>
            {guidance && <p className="cover-lede">{guidance}</p>}
            <div className="cover-charter">
              {charterEntries.map(([key, value]) => (
                <div className="charter-row" key={key}>
                  <div className="charter-key">{key.replace(/_/g, ' ')}</div>
                  <p className="charter-val">{value}</p>
                </div>
              ))}
            </div>
            {ready && <AlignmentPanel relations={relations} />}
            {ready && charterEntries.length === 0 && <p className="cover-empty">Select a pattern to begin.</p>}
          </section>
        ) : (
          <section className="pattern-view">
            <header className="pattern-head">
              <h1>{selected.name}{!selected.name.startsWith('_') && <button className="new-entry" onClick={() => setCreating(true)}>+ new</button>}</h1>
              <div className="pattern-sub">
                <span className="ct">
                  {selected.entry_count} {selected.entry_count === 1 ? 'entry' : 'entries'}
                  {selectedView ? ` · ${selectedView.view_type}` : ''}
                </span>
                {selected.description && <span className="desc">{selected.description}</span>}
              </div>
              {patternViews.length > 1 && (
                <div className="view-tabs">
                  {patternViews.map((v) => (
                    <button key={v.name} className={`view-tab${selectedView?.name === v.name ? ' active' : ''}`} onClick={() => setActiveView(v.name)}>
                      {v.name === 'default' ? v.view_type : v.name}
                    </button>
                  ))}
                </div>
              )}
            </header>
            {loading ? (
              <div className="status">loading…</div>
            ) : View ? (
              <View pattern={selected.name} facets={selected.facets} view={selectedView} />
            ) : (
              <>
                {unknownView && <div className="status note">view_type “{vt}” isn’t available — showing the default stack.</div>}
                <StackView pattern={selected.name} facets={selected.facets} />
              </>
            )}
          </section>
        )}
      </main>
      {creating && selected && (
        <CreateEntryDialog pattern={selected.name} facets={selected.facets} relations={relations}
          onClose={() => setCreating(false)} onCreated={() => { void selectRef.current(selected); }} />
      )}
      {peek && <PeekDialog pattern={peek.pattern} id={peek.id} facets={patterns.find((p) => p.name === peek.pattern)?.facets || []} onClose={() => setPeek(null)} />}
    </div>
  );
}
