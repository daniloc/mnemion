import { type FC, useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  createRelationFields, buildRelatePayload, entryRelationsView,
  type RelationItem, type RelationGroup,
} from '../../shared/core/relation-view';
import { alignmentRelation, alignmentView, type AlignmentView, type LinkRow } from '../../shared/core/alignment-view';
import { KERNEL_COLUMN_SET } from '../../shared/core/kernel-columns';
import { fetchJson, mutatePattern, useEntryLabel } from './api';
import type { Facet } from './views';

// Relation surfaces (Phase 3, P3-E): thin renderers of the pure shapes in
// shared/core/relation-view.ts. Which pickers a create form shows and how an
// entry's relations group are both read off the registry — no per-pattern code.

/** A navigable entry chip: opens the entry as a peek wherever it is rendered. */
export const EntryChip: FC<{ pattern: string; id: number }> = ({ pattern, id }) => {
  const label = useEntryLabel(pattern, id);
  const open = (e: { stopPropagation: () => void }) => {
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent('mnemion:open-entry', { detail: { pattern, id } }));
  };
  return (
    <button className="fv-ref" onClick={open} title={`open ${pattern} #${id}`}>
      <span className="rel-chip-pattern">{pattern}</span> {label || `#${id}`}<span className="fv-ref-arrow">↗</span>
    </button>
  );
};

// === An entry's relations (detail and peek views) ===

/** One section per relation group: the relation as read from this entry, an
 *  arrow for its direction, a "derived" badge, and a chip per connected entry. */
export function RelationsSection({ pattern, id }: { pattern: string; id: number }) {
  const [groups, setGroups] = useState<RelationGroup[] | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    setGroups(null);
    fetchJson<{ linked?: Parameters<typeof entryRelationsView>[0] }>('/api/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uri: `mnemion://entry/${pattern}/${id}` }),
      signal: ctrl.signal,
    })
      .then((d) => { if (!ctrl.signal.aborted) setGroups(entryRelationsView(d.linked)); })
      .catch(() => { if (!ctrl.signal.aborted) setGroups([]); });
    return () => ctrl.abort();
  }, [pattern, id]);
  if (!groups?.length) return null;
  return (
    <div className="relations">
      <div className="relations-head">relations</div>
      {groups.map((g) => (
        <div className="field inline rel-group" key={`${g.direction}|${g.relation}|${g.derived}`}>
          <div className="field-name">
            <span className="rel-dir" title={g.direction === 'out' ? 'this entry → them' : 'them → this entry'}>{g.direction === 'out' ? '→' : '←'}</span> {g.relation.replace(/-/g, ' ')}
            {g.derived && <span className="rel-derived" title="computed from a chain of relations, never stored">derived</span>}
          </div>
          <div className="field-value rel-items">
            {g.items.map((it) => <EntryChip key={`${it.pattern}/${it.id}`} pattern={it.pattern} id={it.id} />)}
          </div>
        </div>
      ))}
    </div>
  );
}

// === Create form ===

/** Candidate targets for one picker: the active entries of its target patterns. */
function useCandidates(patterns: string[]): { ref: string; pattern: string; id: number }[] {
  const [list, setList] = useState<{ ref: string; pattern: string; id: number }[]>([]);
  const key = patterns.join(',');
  useEffect(() => {
    const ctrl = new AbortController();
    Promise.all(patterns.map((p) =>
      fetchJson<{ entries?: { id: number }[] }>(`/api/query/${encodeURIComponent(p)}?limit=200`, { signal: ctrl.signal })
        .then((d) => (d.entries || []).map((e) => ({ ref: `${p}/${e.id}`, pattern: p, id: e.id })))
        .catch(() => [])))
      .then((all) => { if (!ctrl.signal.aborted) setList(all.flat()); });
    return () => ctrl.abort();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return list;
}

const CandidateOption: FC<{ pattern: string; id: number; multiPattern: boolean }> = ({ pattern, id, multiPattern }) => {
  const label = useEntryLabel(pattern, id);
  return <option value={`${pattern}/${id}`}>{multiPattern ? `${pattern} · ` : ''}{label || `#${id}`}</option>;
};

/** One target picker: a single-select for cardinality one, a multi-select for many. */
function RelationPicker({ relation, label, targets, cardinality, value, onChange }: {
  relation: string; label: string; targets: string[]; cardinality: 'one' | 'many';
  value: string | string[]; onChange: (v: string | string[]) => void;
}) {
  const candidates = useCandidates(targets);
  const multiPattern = targets.length > 1;
  return (
    <label className="form-row">
      <span className="field-name">{label} <span className="form-req" title="required relation">*</span></span>
      {cardinality === 'one' ? (
        <select className="form-input" name={relation} value={value as string} required
          onChange={(e) => onChange(e.target.value)}>
          <option value="">choose {targets.join(' or ')}…</option>
          {candidates.map((c) => <CandidateOption key={c.ref} pattern={c.pattern} id={c.id} multiPattern={multiPattern} />)}
        </select>
      ) : (
        <select className="form-input" name={relation} multiple required value={value as string[]}
          onChange={(e) => onChange([...e.target.selectedOptions].map((o) => o.value))}>
          {candidates.map((c) => <CandidateOption key={c.ref} pattern={c.pattern} id={c.id} multiPattern={multiPattern} />)}
        </select>
      )}
    </label>
  );
}

/** "New entry" for a pattern: one input per facet, plus one target picker per
 *  required relation the pattern is a source of (createRelationFields); posts the
 *  entry and its links as one write (`_relate`, buildRelatePayload). */
export function CreateEntryDialog({ pattern, facets, relations, onClose, onCreated }: {
  pattern: string; facets: Facet[]; relations: RelationItem[]; onClose: () => void; onCreated: () => void;
}) {
  const fields = createRelationFields(pattern, relations);
  const inputs = facets.filter((f) => !KERNEL_COLUMN_SET.has(f.name));
  const [values, setValues] = useState<Record<string, string>>({});
  const [rels, setRels] = useState<Record<string, string | string[]>>(() =>
    Object.fromEntries(fields.map((f) => [f.relation, f.cardinality === 'one' ? '' : []])));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: { preventDefault: () => void }) {
    e.preventDefault();
    setBusy(true); setError('');
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(values)) if (v !== '') data[k] = v;
    const relate = buildRelatePayload(rels);
    if (Object.keys(relate).length) data._relate = relate;
    try {
      const out = await mutatePattern<{ error?: boolean; message?: string }>(pattern, { operation: 'create', data });
      if (out.error) { setError(out.message || 'refused'); setBusy(false); return; }
      onCreated();
      onClose();
    } catch (err) { setError(String(err)); setBusy(false); }
  }

  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog">
          <Dialog.Title className="dialog-title">new {pattern} entry</Dialog.Title>
          <form className="create-form" onSubmit={submit}>
            {inputs.map((f) => (
              <label className="form-row" key={f.name}>
                <span className="field-name">{f.name}</span>
                {f.options?.length ? (
                  <select className="form-input" value={values[f.name] ?? ''} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}>
                    <option value="">—</option>
                    {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
                  </select>
                ) : (
                  <input className="form-input" value={values[f.name] ?? ''} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
                    placeholder={f.type === 'datetime' ? 'YYYY-MM-DD' : f.type} />
                )}
              </label>
            ))}
            {fields.map((f) => (
              <RelationPicker key={f.relation} relation={f.relation} label={f.label} targets={f.target_patterns}
                cardinality={f.cardinality} value={rels[f.relation]} onChange={(v) => setRels({ ...rels, [f.relation]: v })} />
            ))}
            {error && <div className="status note form-error">{error}</div>}
            <footer className="dialog-foot">
              <button className="dialog-close" type="submit" disabled={busy}>{busy ? 'creating…' : 'create'}</button>
              <Dialog.Close className="dialog-close" type="button">cancel</Dialog.Close>
            </footer>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// === Alignment (the weekly review's "unaligned" read) ===

/** Projects serving no goal and goals nothing serves, derived from `serves`
 *  links (alignmentView). Renders nothing when the hive declares no such
 *  relation; refetches when a change touches its ends or `_links`. */
export function AlignmentPanel({ relations }: { relations: RelationItem[] }) {
  const relation = alignmentRelation(relations);
  const [view, setView] = useState<AlignmentView | null>(null);
  const [tick, setTick] = useState(0);
  const watched = relation ? [...relation.source, ...relation.target, '_links'] : [];
  const key = relation ? `${relation.name}|${watched.join(',')}` : '';

  useEffect(() => {
    if (!relation) return;
    const handler = (e: Event) => {
      const changed: string[] = (e as CustomEvent).detail?.patterns || [];
      if (changed.some((p) => watched.includes(p))) setTick((t) => t + 1);
    };
    window.addEventListener('mnemion:changed', handler);
    return () => window.removeEventListener('mnemion:changed', handler);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!relation) { setView(null); return; }
    const ctrl = new AbortController();
    const ids = (p: string) =>
      fetchJson<{ entries?: { id: number }[] }>(`/api/query/${encodeURIComponent(p)}?limit=1000&facets=id&sort=id`, { signal: ctrl.signal })
        .then((d) => (d.entries || []).map((e) => ({ pattern: p, id: e.id })));
    const links = fetchJson<{ entries?: LinkRow[] }>(
      `/api/query/_links?limit=1000&filter=${encodeURIComponent(`label=${relation.name}`)}`,
      { signal: ctrl.signal },
    ).then((d) => d.entries || []);
    Promise.all([Promise.all(relation.source.map(ids)), Promise.all(relation.target.map(ids)), links])
      .then(([s, t, l]) => { if (!ctrl.signal.aborted) setView(alignmentView(relation, s.flat(), t.flat(), l)); })
      .catch(() => { if (!ctrl.signal.aborted) setView(null); });
    return () => ctrl.abort();
  }, [key, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!relation || !view) return null;
  const src = view.sources.join(' or ');
  const tgt = view.targets.join(' or ');
  const rows: { name: string; items: { pattern: string; id: number }[]; empty: string }[] = [
    { name: `${src} serving no ${tgt}`, items: view.unaligned, empty: `every ${src} entry serves a ${tgt} entry` },
    { name: `${tgt} no ${src} serve`, items: view.unserved, empty: `every ${tgt} entry has ${src} serving it` },
  ];
  return (
    <div className="alignment">
      <div className="relations-head">alignment</div>
      {rows.map((r) => (
        <div className="field inline rel-group" key={r.name}>
          <div className="field-name">{r.name}</div>
          <div className="field-value rel-items">
            {r.items.length
              ? r.items.map((it) => <EntryChip key={`${it.pattern}/${it.id}`} pattern={it.pattern} id={it.id} />)
              : <span className="alignment-none">{r.empty}</span>}
          </div>
        </div>
      ))}
    </div>
  );
}
