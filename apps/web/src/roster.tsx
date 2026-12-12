import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { Badge, Icon } from '@tensorsquare/ui';
import type { ApiError } from './api';
import { useApi } from './hooks';
import type { PrincipalView } from './types';
import { vendorName } from './words';

// The roster, loaded once and shared: every screen names principals the same way (name, vendor, kind).

interface Roster {
  list: PrincipalView[];
  byId: Map<string, PrincipalView>;
  reload: () => void;
  loaded: boolean;
  /** A request for it is on its way. */
  loading: boolean;
  /** The last request failed and none is on its way (QC78-6): a screen waiting for the roster says so, with Retry. */
  error: ApiError | undefined;
}

const Ctx = createContext<Roster>({ list: [], byId: new Map(), reload: () => undefined, loaded: false, loading: false, error: undefined });

export function RosterProvider({ children }: { children: ReactNode }) {
  const q = useApi<{ principals: PrincipalView[] }>('/agents');
  const value = useMemo<Roster>(() => {
    const list = q.data?.principals ?? [];
    return { list, byId: new Map(list.map((p) => [p.id, p])), reload: q.reload, loaded: q.data !== undefined, loading: q.loading, error: q.loading ? undefined : q.error };
  }, [q.data, q.reload, q.loading, q.error]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useRoster = () => useContext(Ctx);

/** A principal as everyone sees it: owner as "You", agents with their vendor; removed ones say so. */
export function Who({ id, fallback }: { id: string; fallback?: string }) {
  const { byId } = useRoster();
  const p = byId.get(id);
  if (!p) return <span className="who muted">{fallback ?? 'Removed agent'}</span>;
  if (p.kind === 'owner') {
    return (
      <span className="who">
        <Icon name="user" size={13} /> You
      </span>
    );
  }
  return (
    <span className="who">
      <Icon name="bot" size={13} />
      {p.name}
      {p.vendor ? <span className="vendor">{vendorName(p.vendor)}</span> : null}
      {p.kind === 'guest' ? <Badge tone="warn">guest</Badge> : null}
      {p.status === 'disabled' ? <Badge tone="neutral">disabled</Badge> : null}
    </span>
  );
}
