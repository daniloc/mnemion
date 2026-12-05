import { useEffect, useRef, useState } from 'react';
import { store, type Entry } from './store';

// Shared HTTP boundary for the React SPA — one home for API reads, mutations,
// and abort-safe data-fetching hooks so components do not scatter raw
// useEffect + fetch calls that race on unmount or dependency changes.

export async function fetchJson<T = Record<string, unknown>>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json() as Promise<T>;
}

/** Fetch /api/index, redirecting to /login on 401/redirect. Returns null if redirected. */
export async function fetchIndex<T = Record<string, unknown>>(): Promise<T | null> {
  const res = await fetch('/api/index');
  if (res.redirected || res.status === 401) {
    location.href = '/login';
    return null;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} for /api/index`);
  return res.json() as Promise<T>;
}

/** Fetch all entries for a pattern. */
export async function fetchPatternEntries(pattern: string, signal?: AbortSignal): Promise<Entry[]> {
  const data = await fetchJson<{ entries?: Entry[] }>(`/api/query/${encodeURIComponent(pattern)}`, { signal });
  return data.entries || [];
}

/** POST a mutation payload to /api/mutate/{pattern} and return the JSON result
 *  (including structured `{ error: true, message }` refusals). */
export async function mutatePattern<T = Record<string, unknown>>(
  pattern: string,
  body: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`/api/mutate/${encodeURIComponent(pattern)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json() as Promise<T>;
}

/** Update a single facet on an entry via /api/mutate/{pattern}. */
export async function patchFacet(pattern: string, id: number, facet: string, value: string): Promise<void> {
  await fetch(`/api/mutate/${encodeURIComponent(pattern)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operation: 'update', data: { id, [facet]: value } }),
  });
}

/** Abort-safe JSON fetch hook. Pass null for `url` to skip fetching.
 *  Pass `refreshKey` to re-run the fetch when external state changes (without
 *  clearing the previous data while refreshing the same URL). */
export function useApiJson<T>(url: string | null, refreshKey?: string): { data: T | null; error: boolean } {
  const [state, setState] = useState<{ data: T | null; error: boolean }>({ data: null, error: false });
  const prevUrl = useRef<string | null>(null);
  useEffect(() => {
    const urlChanged = prevUrl.current !== url;
    prevUrl.current = url;
    if (!url) {
      setState({ data: null, error: false });
      return;
    }
    const ctrl = new AbortController();
    if (urlChanged) setState({ data: null, error: false });
    fetchJson<T>(url, { signal: ctrl.signal })
      .then((data) => {
        if (!ctrl.signal.aborted) setState({ data, error: false });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setState({ data: null, error: true });
      });
    return () => ctrl.abort();
  }, [url, refreshKey]);
  return state;
}

/** Load a pattern's entries into the shared live store so embedded views and
 *  charts receive granular /ws deltas automatically. */
export function useLoadPattern(pattern: string): void {
  useEffect(() => {
    if (!pattern) return;
    const ctrl = new AbortController();
    fetchPatternEntries(pattern, ctrl.signal)
      .then((entries) => {
        if (!ctrl.signal.aborted) store.load(pattern, entries);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [pattern]);
}

/** Fetch a single entry by pattern + id (used by PeekDialog and EntryCard). */
export function useSingleEntry(pattern: string, id: number): Entry | null {
  const url = pattern
    ? `/api/query/${encodeURIComponent(pattern)}?filter=${encodeURIComponent('id=' + id)}&limit=1`
    : null;
  const { data } = useApiJson<{ entries?: Entry[] }>(url);
  return data?.entries?.[0] ?? null;
}

const labelCache = new Map<string, string>();

/** Resolve and cache the display label for an entry. */
export function useEntryLabel(pattern: string, id: number): string {
  const key = `${pattern}/${id}`;
  const cached = labelCache.get(key);
  const url = cached === undefined
    ? `/api/label/${encodeURIComponent(pattern)}/${id}`
    : null;
  const { data, error } = useApiJson<{ label?: string }>(url);
  useEffect(() => {
    if (data) labelCache.set(key, data.label || `#${id}`);
  }, [key, data, id]);
  if (cached !== undefined) return cached;
  if (data) return data.label || `#${id}`;
  if (error) return `#${id}`;
  return '';
}
