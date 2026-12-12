import { useState } from 'react';
import { api, ApiError } from '../api';
import { useApi } from '../hooks';
import { Link } from '../router';
import { Badge, Button, ErrorBox, Skeleton, Time, useToast } from './ui';

type Kind = 'webhook' | 'workspace-agent' | 'claude-routine';
type Signing = 'github' | 'standard' | 'hermes' | 'none';
type FiresOn = 'work' | 'handoffs';

interface Trigger {
  id: string;
  name: string;
  kind: Kind;
  fires_on: FiresOn;
  signing: Signing;
  signed: boolean;
  principal_id: string;
  connection: string | null;
  cooldown_minutes: number;
  enabled: boolean;
  last_fired_at: string | null;
  last_status: string | null;
  last_error: string | null;
  qualification: 'live-verified' | 'contract-tested';
  conversation_key: string | null;
}

const SIGNING: Record<Signing, string> = {
  github: 'GitHub style (X-Hub-Signature-256; T3 Code, Hermes GitHub mode)',
  standard: 'Standard Webhooks (webhook-signature; secret whsec_…)',
  hermes: 'Hermes Agent Generic V2 (X-Webhook-Signature-V2)',
  none: 'Not signed',
};

/**
 * Operations → Workers: what wakes a worker when work waits for it, or something is handed to it: a webhook, a ChatGPT
 * workspace agent, a Claude Code routine.
 */
export function TriggersCard({ workers }: { workers: { id: string; name: string }[] }) {
  const q = useApi<{ triggers: Trigger[]; kinds: Record<Kind, { label: string; note: string }> }>('/triggers');
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<Kind>('webhook');
  const [firesOn, setFiresOn] = useState<FiresOn>('work');
  const [name, setName] = useState('T3 Code');
  const [url, setUrl] = useState('');
  const [signing, setSigning] = useState<Signing>('github');
  const [secret, setSecret] = useState('');
  const [triggerId, setTriggerId] = useState('');
  const [conversation, setConversation] = useState('');
  const [who, setWho] = useState('');
  const [cooldown, setCooldown] = useState('30');

  const act = async (what: string, run: () => Promise<unknown>, ok: string) => {
    setBusy(what);
    try {
      await run();
      toast('ok', ok);
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const add = () =>
    act(
      'add',
      async () => {
        const body =
          kind === 'webhook'
            ? { kind, name: name.trim(), url: url.trim(), signing, ...(signing !== 'none' && secret ? { secret } : {}) }
            : { kind, name: name.trim(), trigger_id: triggerId.trim(), secret, ...(kind === 'workspace-agent' && conversation.trim() ? { conversation_key: conversation.trim() } : {}) };
        await api.post('/triggers', { ...body, fires_on: firesOn, principal_id: who, cooldown_minutes: Number(cooldown) });
        setUrl('');
        setSecret('');
        setTriggerId('');
        setAdding(false);
      },
      'Trigger added',
    );
  const ready = !!who && !!name.trim() && (kind === 'webhook' ? !!url.trim() && (signing === 'none' || !!secret) : !!triggerId.trim() && !!secret);

  return (
    <section className="card span-2">
      <div className="card-head">
        <h2>Wake a worker</h2>
        {!adding ? (
          <Button size="sm" onClick={() => setAdding(true)}>
            Add a trigger
          </Button>
        ) : null}
      </div>
      <p className="muted small">
        When work waits for a connection, or something is handed to it, TensorBank wakes it, at most once per wait: a webhook (a T3 Code scheduled task, Hermes Agent…), a ChatGPT
        workspace agent, or a Claude Code routine. A schedule can wake through one too (<Link to="/operations?tab=schedules">Operations › Schedules</Link>). It sends counts and pointers only, never your records. Addresses,
        secrets and tokens are stored sealed and not shown again.
      </p>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={2} /> : null}
      {adding ? (
        <div className="form-grid">
          <label className="small">
            <span className="muted">Kind</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
              {(Object.keys(q.data?.kinds ?? { webhook: 1, 'workspace-agent': 1, 'claude-routine': 1 }) as Kind[]).map((k) => (
                <option key={k} value={k}>
                  {q.data?.kinds[k]?.label ?? k}
                </option>
              ))}
            </select>
          </label>
          <label className="small">
            <span className="muted">Name</span>
            <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
          </label>
          {q.data?.kinds[kind] ? <p className="muted small span-all">{q.data.kinds[kind].note}</p> : null}
          <label className="small">
            <span className="muted">Wakes it when</span>
            <select
              value={firesOn}
              onChange={(e) => {
                const v = e.target.value as FiresOn;
                setFiresOn(v);
                // A handoff is waited on: by default, woken for the next one soon after.
                if (v === 'handoffs' && cooldown === '30') setCooldown('5');
                if (v === 'work' && cooldown === '5') setCooldown('30');
              }}
            >
              <option value="work">AI work waits for it</option>
              <option value="handoffs">Something is handed to it (a handoff)</option>
            </select>
          </label>
          <label className="small">
            <span className="muted">{firesOn === 'handoffs' ? 'Handed to' : "When there's work for"}</span>
            <select value={who} onChange={(e) => setWho(e.target.value)}>
              <option value="">Choose a connection…</option>
              {workers.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <label className="small">
            <span className="muted">At most once every (minutes)</span>
            <input type="number" min={5} max={1440} value={cooldown} onChange={(e) => setCooldown(e.target.value)} />
          </label>
          {kind === 'webhook' ? (
            <>
              <label className="small span-all">
                <span className="muted">Webhook URL (https)</span>
                <input type="password" autoComplete="off" value={url} placeholder="https://…" onChange={(e) => setUrl(e.target.value)} />
              </label>
              <label className="small">
                <span className="muted">Signed</span>
                <select
                  value={signing}
                  onChange={(e) => {
                    const v = e.target.value as Signing;
                    setSigning(v);
                    if (v === 'none') setSecret(''); // a hidden secret is never sent with an unsigned webhook (QC385-8)
                  }}
                >
                  {(Object.keys(SIGNING) as Signing[]).map((s) => (
                    <option key={s} value={s}>
                      {SIGNING[s]}
                    </option>
                  ))}
                </select>
              </label>
              {signing !== 'none' ? (
                <label className="small">
                  <span className="muted">Signing secret</span>
                  <input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} />
                </label>
              ) : null}
            </>
          ) : (
            <>
              <label className="small">
                <span className="muted">{kind === 'workspace-agent' ? 'Trigger id (agtch_…)' : 'Routine id (trig_…)'}</span>
                <input value={triggerId} maxLength={120} onChange={(e) => setTriggerId(e.target.value)} />
              </label>
              <label className="small">
                <span className="muted">{kind === 'workspace-agent' ? 'Workspace Agents access token' : 'The routine’s API token'}</span>
                <input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} />
              </label>
              {kind === 'workspace-agent' ? (
                <label className="small">
                  <span className="muted">Conversation key (optional: keeps one conversation)</span>
                  <input value={conversation} maxLength={200} onChange={(e) => setConversation(e.target.value)} />
                </label>
              ) : null}
            </>
          )}
          <div className="row-gap span-all">
            <Button size="sm" variant="primary" disabled={!ready} busy={busy === 'add'} onClick={() => void add()}>
              Add
            </Button>
            <Button size="sm" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {q.data?.triggers.length ? (
        <ul className="plain-list">
          {q.data.triggers.map((t) => (
            <li key={t.id} className="row-gap small">
              <strong>{t.name}</strong>
              <Badge tone="neutral">{q.data!.kinds[t.kind]?.label ?? t.kind}</Badge>
              {t.kind === 'webhook' && t.signed ? <Badge tone="neutral">{t.signing === 'github' ? 'signed' : `signed (${t.signing})`}</Badge> : null}
              <Badge tone={t.qualification === 'live-verified' ? 'ok' : 'neutral'} title={t.qualification === 'live-verified' ? 'Its receiver has answered' : 'Proven against a stand-in; Test to check yours'}>
                {t.qualification}
              </Badge>
              <span className="muted grow">
                {t.fires_on === 'handoffs' ? 'on handoffs to' : 'for'} {t.connection ?? 'a removed connection'}, at most every {t.cooldown_minutes} min
                {t.last_fired_at ? (
                  <>
                    {' '}
                    · last <Time value={t.last_fired_at} /> ({t.last_status})
                  </>
                ) : null}
              </span>
              {t.last_error ? <span className="warn-text">{t.last_error}</span> : null}
              <label className="row-gap">
                <input type="checkbox" checked={t.enabled} onChange={(e) => void act('en' + t.id, () => api.put(`/triggers/${t.id}`, { enabled: e.target.checked }), e.target.checked ? 'On' : 'Off')} />
                on
              </label>
              <Button
                size="sm"
                busy={busy === 'test' + t.id}
                onClick={() =>
                  void act(
                    'test' + t.id,
                    async () => {
                      const r = await api.post<{ ok: boolean; status: string }>(`/triggers/${t.id}/test`, {});
                      if (!r.ok) throw new Error(`It answered ${r.status}.`);
                    },
                    'Test sent',
                  )
                }
              >
                Test
              </Button>
              <Button size="sm" busy={busy === 'del' + t.id} onClick={() => void act('del' + t.id, () => api.del(`/triggers/${t.id}`), 'Removed')}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
