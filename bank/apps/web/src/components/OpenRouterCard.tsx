import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, ErrorBox, Skeleton, Time, useToast } from './ui';

interface Settings {
  has_key: boolean;
  enabled: boolean;
  monthly_cap_usd: number;
  default_model: string;
  task_models: Record<string, string>;
  no_data_retention: boolean;
  every_minutes: number;
  last_run_at: string | null;
  last_error: string | null;
}

interface Status {
  settings: Settings;
  month: string;
  spent_usd: number;
  tasks: { task: string; title: string; model: string; effective: string | null }[];
  calls: { at: string; task: string; model: string; outcome: string; usd: number; estimated: number; error: string | null }[];
  running: boolean;
}

interface Model {
  id: string;
  name: string;
  prompt_per_m: number;
  completion_per_m: number;
}

/** The editable settings, as saved (task models left empty are no override); status fields aren't compared. */
function normalized(x: Settings) {
  return {
    enabled: x.enabled,
    monthly_cap_usd: x.monthly_cap_usd,
    default_model: x.default_model,
    task_models: Object.fromEntries(Object.entries(x.task_models).filter(([, m]) => m)),
    no_data_retention: x.no_data_retention,
    every_minutes: x.every_minutes,
  };
}

function same(a: Settings, b: Settings): boolean {
  return JSON.stringify(normalized(a)) === JSON.stringify(normalized(b));
}

const usd = (n: number) => `$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`;

/** Operations → Workers: TensorBank doing AI work itself through OpenRouter, under a monthly cap. */
export function OpenRouterCard({ onChanged }: { onChanged?: () => void }) {
  const q = useApi<Status>('/openrouter');
  const toast = useToast();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState<Settings | null>(null);
  const [models, setModels] = useState<Model[] | null>(null);
  const d = q.data;
  // The form follows the saved settings unless it holds unsaved edits (a refresh while a run goes on keeps them).
  // Compared as saved: a task model cleared to '' is the same as none.
  const [server, setServer] = useState<Settings | null>(null);
  useEffect(() => {
    if (!d) return;
    setForm((f) => (!f || !server || same(f, server) ? d.settings : f));
    setServer(d.settings);
  }, [d]);
  // Refreshed while the worker is on, so a scheduled run shows up: every 4 s during a run (and once after it), every
  // 30 s otherwise.
  // A failed refresh (the connection down a moment) schedules the next one too, after 30 s.
  const [polling, setPolling] = useState(false);
  const lastEnabled = useRef(false);
  if (d) lastEnabled.current = d.settings.enabled;
  useEffect(() => {
    if (q.loading) return; // the next is scheduled once this one ends
    const running = !!d?.running && !q.error;
    if (!running && !polling && !lastEnabled.current) return;
    const t = setTimeout(
      () => {
        if (!running) setPolling(false);
        q.reload();
      },
      (running || polling) && !q.error ? 4000 : 30_000,
    );
    return () => clearTimeout(t);
  }, [d, polling, q.loading, q.error]);

  const act = async (what: string, run: () => Promise<unknown>, ok: string) => {
    setBusy(what);
    try {
      await run();
      toast('ok', ok);
      q.reload();
      onChanged?.();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const loadModels = () => {
    if (models) return;
    void api
      .get<{ models: Model[] }>('/openrouter/models')
      .then((r) => setModels(r.models))
      .catch(() => setModels([]));
  };

  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!d || !form) return <Skeleton lines={4} />;
  const s = d.settings;
  const set = (patch: Partial<Settings>) => setForm({ ...form, ...patch });
  const changed = !same(form, s);
  const pct = s.monthly_cap_usd > 0 ? Math.min(100, (d.spent_usd / s.monthly_cap_usd) * 100) : 100;
  const price = (id: string) => models?.find((m) => m.id === id);

  return (
    <section className="card span-2 openrouter-card">
      <div className="card-head">
        <h2>OpenRouter</h2>
        {s.enabled ? <Badge tone="ok">on</Badge> : <Badge tone="neutral">off</Badge>}
      </div>
      <p className="muted small">
        TensorBank does AI work itself through OpenRouter, as its own connection (OpenRouter, in the list below and in Connections), with the model you choose for each
        kind of work. It never spends past the monthly cap: each call's worst case is set aside before it is made. Billed by OpenRouter to your account there.
      </p>

      <div className="row-gap">
        <label className="grow">
          <span className="small muted">API key {s.has_key ? '(saved; enter a new one to replace it)' : ''}</span>
          <input type="password" autoComplete="off" value={key} placeholder={s.has_key ? '••••••••' : 'sk-or-…'} onChange={(e) => setKey(e.target.value)} />
        </label>
        <Button
          size="sm"
          variant="primary"
          disabled={!key.trim()}
          busy={busy === 'key'}
          onClick={() =>
            void act(
              'key',
              async () => {
                const r = await api.put<{ key_limit_usd: number | null }>('/openrouter/key', { key: key.trim() });
                setKey('');
                if (r.key_limit_usd === null) toast('ok', 'Tip: give the key a credit limit on openrouter.ai too.');
              },
              'Key saved',
            )
          }
        >
          Save key
        </Button>
        {s.has_key ? (
          <Button size="sm" busy={busy === 'del'} onClick={() => void act('del', () => api.del('/openrouter/key'), 'Key removed; the worker is off')}>
            Remove key
          </Button>
        ) : null}
      </div>

      <div className="spend">
        <div className="row-gap small">
          <strong>{usd(d.spent_usd)}</strong>
          <span className="muted grow">
            of {usd(s.monthly_cap_usd)} this month ({d.month})
          </span>
          {s.last_run_at ? (
            <span className="muted">
              last run <Time value={s.last_run_at} />
            </span>
          ) : null}
        </div>
        <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="Spent of the monthly cap">
          <span style={{ width: `${pct}%` }} className={pct >= 90 ? 'meter-warn' : undefined} />
        </div>
      </div>
      {s.enabled && s.last_error ? <p className="small warn-text">{s.last_error}</p> : null}

      <div className="form-grid">
        <label className="row-gap small">
          <input type="checkbox" checked={form.enabled} disabled={!s.has_key} onChange={(e) => set({ enabled: e.target.checked })} />
          Do work through OpenRouter
        </label>
        <label className="row-gap small">
          Monthly cap $
          <input type="number" min={0} max={1000} step={1} value={form.monthly_cap_usd} onChange={(e) => set({ monthly_cap_usd: Number(e.target.value) })} style={{ width: '6em' }} />
        </label>
        <label className="row-gap small">
          Check for work every
          <input type="number" min={5} max={1440} value={form.every_minutes} onChange={(e) => set({ every_minutes: Number(e.target.value) })} style={{ width: '5em' }} />
          minutes
        </label>
        <label className="row-gap small" title="Ask OpenRouter to use only providers that don't keep or train on what they're sent">
          <input type="checkbox" checked={form.no_data_retention} onChange={(e) => set({ no_data_retention: e.target.checked })} />
          Only providers that don't keep your data
        </label>
      </div>

      <datalist id="openrouter-models">
        {(models ?? []).map((m) => (
          <option key={m.id} value={m.id}>
            {m.name} · ${m.prompt_per_m.toFixed(2)} / ${m.completion_per_m.toFixed(2)} per M tokens
          </option>
        ))}
      </datalist>
      <label className="small">
        <span className="muted">Default model (OpenRouter id, e.g. anthropic/claude-sonnet-5.5)</span>
        <input list="openrouter-models" value={form.default_model} onFocus={loadModels} onChange={(e) => set({ default_model: e.target.value.trim() })} placeholder="provider/model" />
      </label>
      {price(form.default_model) ? (
        <p className="muted small">
          {price(form.default_model)!.name}: ${price(form.default_model)!.prompt_per_m.toFixed(2)} in, ${price(form.default_model)!.completion_per_m.toFixed(2)} out per million tokens
        </p>
      ) : null}
      <table className="table small">
        <thead>
          <tr>
            <th>Work</th>
            <th>Model (blank: the default; off: not through OpenRouter)</th>
          </tr>
        </thead>
        <tbody>
          {d.tasks.map((t) => (
            <tr key={t.task}>
              <td>
                {t.title} <code className="muted">{t.task}</code>
              </td>
              <td>
                <input
                  list="openrouter-models"
                  value={form.task_models[t.task] ?? ''}
                  placeholder={form.default_model || 'off'}
                  onFocus={loadModels}
                  onChange={(e) => set({ task_models: { ...form.task_models, [t.task]: e.target.value.trim() } })}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row-gap">
        {changed ? (
          <Button
            size="sm"
            variant="primary"
            busy={busy === 'save'}
            onClick={() =>
              void act(
                'save',
                async () => {
                  const sent = form;
                  const saved = await api.put<Settings>('/openrouter', {
                    enabled: form.enabled,
                    monthly_cap_usd: form.monthly_cap_usd,
                    every_minutes: form.every_minutes,
                    no_data_retention: form.no_data_retention,
                    default_model: form.default_model,
                    task_models: Object.fromEntries(Object.entries(form.task_models).filter(([, m]) => m)),
                  });
                  // What was saved is the new baseline; edits made while it was saving are kept.
                  setForm((f) => (f && same(f, sent) ? saved : f));
                  setServer(saved);
                },
                'Saved',
              )
            }
          >
            Save
          </Button>
        ) : null}
        {s.enabled && !changed ? (
          <Button size="sm" busy={busy === 'run' || !!d.running} onClick={() => void act('run', async () => (await api.post('/openrouter/run', {}), setPolling(true)), 'Started; calls appear below as they finish')}>
            Run now
          </Button>
        ) : null}
        <span className="muted small">Who does which work, and in what order, is set above; add OpenRouter to a task there to give it that work first.</span>
      </div>

      {d.calls.length ? (
        <>
          <h3 className="small">Latest calls</h3>
          <table className="table small">
            <tbody>
              {d.calls.map((c, i) => (
                <tr key={i}>
                  <td>
                    <Time value={c.at} />
                  </td>
                  <td>{c.task}</td>
                  <td>
                    <code>{c.model}</code>
                  </td>
                  <td>
                    <Badge tone={c.outcome === 'accepted' ? 'ok' : c.outcome === 'reserved' ? 'neutral' : 'warn'}>{c.outcome}</Badge>
                  </td>
                  <td title={c.estimated ? 'Not reported by OpenRouter: the amount set aside' : undefined}>
                    {usd(c.usd)}
                    {c.estimated ? '*' : ''}
                  </td>
                  <td className="muted">{c.error ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </section>
  );
}
