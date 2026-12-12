import { useState } from 'react';
import { googleOffered } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)
import { api, ApiError } from '../api';
import { DevicesSection, type DevicesData } from '../components/DevicesCard';
import { Icon } from '../components/Icon';
import { Badge, Button, Dialog, Empty, ErrorBox, Skeleton, Tabs, Time, useToast } from '../components/ui';
import { useApi, type Query } from '../hooks';
import { Link, navigate, useLocation, withQuery } from '../router';
import type { Connection } from '../types';
import { setupAddress, type SetupAddress } from '../setup-address';
import { CopyRow } from './BotWizard';

type Tab = 'apps' | 'devices';

export function Connections() {
  const loc = useLocation();
  const tab: Tab = loc.query.get('tab') === 'devices' ? 'devices' : 'apps';
  // Both loaded here rather than in their tabs so each tab can show its count.
  const q = useApi<{ connections: Connection[] }>('/connections');
  const devices = useApi<DevicesData>('/devices');
  const deviceCount = devices.data ? devices.data.devices.filter((d) => d.status !== 'revoked').length : undefined;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Connections</h1>
          <p className="muted">
            {tab === 'apps'
              ? 'Apps and bots that can reach TensorBank through MCP. Each approval creates one connection.'
              : 'Computers that send their Claude Code and Codex sessions over your private network. Each has its own key, so you can pause or revoke one without touching the others.'}
          </p>
          <p className="signpost-note">
            <Icon name="info" size={13} /> Connecting GitHub{googleOffered() ? ' or Google' : ''}? That’s in <Link to="/import?show=GitHub">Import</Link>. {/* TensorSquare fork (docs/fork-ledger.md) */}
          </p>
        </div>
      </header>
      <Tabs
        label="Connection types"
        value={tab}
        onChange={(t) => navigate(withQuery(loc, { tab: t === 'apps' ? null : t }), { replace: true })}
        tabs={[
          { id: 'apps', label: 'Apps and bots', ...(q.data ? { count: q.data.connections.length } : {}) },
          { id: 'devices', label: 'Devices', ...(deviceCount !== undefined ? { count: deviceCount } : {}) },
        ]}
      />
      <div role="tabpanel">{tab === 'devices' ? <DevicesSection q={devices} /> : <AppConnections q={q} />}</div>
    </div>
  );
}

function AppConnections({ q }: { q: Query<{ connections: Connection[] }> }) {
  const mcp = useMcpAddress();
  const [confirm, setConfirm] = useState<Connection | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const list = q.data?.connections ?? [];

  const setStatus = async (c: Connection, status: 'active' | 'disabled') => {
    setBusy(true);
    try {
      const out = await api.post<{ revoked_tokens: number }>(`/connections/${c.id}/status`, { status });
      toast('ok', status === 'disabled' ? `${c.name} disabled; ${out.revoked_tokens} tokens revoked` : `${c.name} enabled. It must sign in again.`);
      setConfirm(null);
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={4} height={40} /> : null}
      {q.data && list.length === 0 ? (
        <Empty icon="connections" title="Nothing is connected yet">
          <ol className="steps">
            <li>
              In ChatGPT, open <strong>Settings › Apps &amp; Connectors › Advanced</strong> and turn on developer mode.
            </li>
            <li>
              Create an app with MCP URL <McpAddress mcp={mcp} /> and OAuth.
            </li>
            <li>On the TensorBank page that opens, sign in with your password and authenticator code, then approve.</li>
          </ol>
        </Empty>
      ) : null}
      <div className="conn-list">
        {list.map((c) => (
          <section key={c.id} className={c.status === 'active' ? 'card conn' : 'card conn disabled'}>
            <div className="conn-head">
              <span className="conn-icon">
                <Icon name={c.kind === 'chatgpt' ? 'sparkles' : 'user'} />
              </span>
              <div className="grow">
                <div className="conn-name">
                  {c.name} <Badge tone={c.status === 'active' ? 'ok' : 'neutral'}>{c.status}</Badge> <Badge tone="violet">{c.kind}</Badge>
                </div>
                <div className="muted small">
                  <code>{c.id}</code> · created <Time value={c.created_at} />
                </div>
              </div>
              {c.status === 'active' ? (
                <Button variant="danger" size="sm" icon="shield" onClick={() => setConfirm(c)}>
                  Disable
                </Button>
              ) : (
                <Button size="sm" icon="refresh" busy={busy} onClick={() => void setStatus(c, 'active')}>
                  Enable
                </Button>
              )}
            </div>
            <dl className="conn-grid">
              <div>
                <dt>Active grants</dt>
                <dd>{c.active_grants}</dd>
              </div>
              <div>
                <dt>Last used</dt>
                <dd>
                  <Time value={c.last_used_at} />
                </dd>
              </div>
              {c.tools ? (
                <div>
                  <dt>Tool list</dt>
                  <dd>
                    {c.tools.outdated ? (
                      <Badge
                        tone="warn"
                        title={`TensorBank's tools changed ${c.tools.changed_at ? new Date(c.tools.changed_at).toLocaleString() : ''}; ${c.kind === 'chatgpt' ? 'in ChatGPT, open Settings › Apps & Connectors › TensorBank and use Refresh.' : 'it reads them again when it next connects.'}`}
                      >
                        {c.kind === 'chatgpt' ? 'refresh in ChatGPT' : 'out of date'}
                      </Badge>
                    ) : c.tools.listed_at ? (
                      <>
                        read <Time value={c.tools.listed_at} />
                      </>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>Results accepted</dt>
                <dd>{c.submissions.accepted}</dd>
              </div>
              <div>
                <dt>Results rejected</dt>
                <dd className={c.submissions.rejected ? 'warn' : ''}>{c.submissions.rejected}</dd>
              </div>
              <div>
                <dt>Memories saved</dt>
                <dd>{c.memories_saved}</dd>
              </div>
              <div className="wide">
                <dt>Permissions</dt>
                <dd>{c.scopes.length ? c.scopes.join(', ') : '—'}</dd>
              </div>
              <div className="wide">
                <dt>Clients</dt>
                <dd>{c.clients.length ? c.clients.map((cl) => `${cl.client_name} (${cl.registration.toUpperCase()})`).join(', ') : '—'}</dd>
              </div>
            </dl>
            {c.kind !== 'agent' ? <LimitsEditor c={c} onSaved={q.reload} /> : null}
          </section>
        ))}
      </div>
      <EverywhereCard mcp={mcp} />
      <Dialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={`Disable ${confirm?.name ?? ''}?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button variant="danger" busy={busy} onClick={() => confirm && void setStatus(confirm, 'disabled')}>
              Disable and revoke tokens
            </Button>
          </>
        }
      >
        <p>This revokes every access and refresh token for the connection immediately. ChatGPT calls will fail until you enable it again and it signs in through the consent page.</p>
        <p className="muted">Records it already wrote are kept.</p>
      </Dialog>
    </>
  );
}

type Rule = { field: 'tag' | 'project' | 'source' | 'type'; value: string };

/**
 * Limits on one of your own apps: what it (and any ChatGPT dot naming itself through it) may never
 * read, whatever else allows it. Enforced by TensorBank on every call, AI work included.
 */
function LimitsEditor({ c, onSaved }: { c: Connection; onSaved: () => void }) {
  const initial: Rule[] = (() => {
    try {
      return c.read_limits ? (JSON.parse(c.read_limits) as Rule[]) : [];
    } catch {
      return [];
    }
  })();
  const [rules, setRules] = useState<Rule[]>(initial);
  // The stored limits this draft was opened from, kept with it: a refresh of the list for another connection doesn't
  // move it (QC388-4); only a successful save does.
  const [expected, setExpected] = useState<string | null>(c.read_limits ?? null);
  const [field, setField] = useState<Rule['field']>('tag');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const dirty = JSON.stringify(rules) !== JSON.stringify(initial);
  const save = async () => {
    setBusy(true);
    try {
      const out = await api.put<{ stored: string | null }>(`/connections/${c.id}/limits`, { deny: rules, expected });
      setExpected(out.stored);
      toast('ok', rules.length ? `${c.name} can no longer read records matching ${rules.length} rule${rules.length === 1 ? '' : 's'}.` : `${c.name} has no limits.`);
      onSaved();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="conn-limits">
      <h3 className="section-label">Never readable by {c.name}</h3>
      <p className="muted small">
        Records matching any of these stay out of reach for {c.name}, for its AI work, and for any ChatGPT dot that uses this connection, whatever the dot's own policy allows.
      </p>
      <div className="chips">
        {rules.length === 0 ? <span className="muted small">No limits: {c.name} reads everything your apps may read.</span> : null}
        {rules.map((r, i) => (
          <button key={`${r.field}:${r.value}`} type="button" className="chip" onClick={() => setRules(rules.filter((_, k) => k !== i))} aria-label={`Remove ${r.field} ${r.value}`}>
            {r.field}: {r.value} <Icon name="x" size={11} />
          </button>
        ))}
      </div>
      <form
        className="row-gap"
        onSubmit={(e) => {
          e.preventDefault();
          const v = value.trim();
          if (v && !rules.some((r) => r.field === field && r.value.toLowerCase() === v.toLowerCase())) setRules([...rules, { field, value: v }]);
          setValue('');
        }}
      >
        <select value={field} onChange={(e) => setField(e.target.value as Rule['field'])} aria-label="Field">
          <option value="tag">tag</option>
          <option value="project">project</option>
          <option value="source">source</option>
          <option value="type">type</option>
        </select>
        <input className="chip-input" value={value} onChange={(e) => setValue(e.target.value)} maxLength={100} placeholder="e.g. finance" aria-label="Value" />
        <Button size="sm" icon="plus" type="submit" disabled={!value.trim()}>
          Add
        </Button>
        <span className="grow" />
        <Button size="sm" variant="primary" disabled={!dirty} busy={busy} onClick={() => void save()}>
          Save limits
        </Button>
      </form>
    </div>
  );
}

/** This installation's MCP address, as the server reports it (TB_PUBLIC_URL + /mcp, QC-b1-15): never a fixed one, and
 * loading or failed until a valid one arrives (QC-a1-13), so nothing invalid can be copied. */
function useMcpAddress(): { addr: SetupAddress; retry: () => void } {
  const q = useApi<{ mcp_resource: string }>('/system');
  return { addr: setupAddress({ data: q.data, error: q.error, loading: q.loading }), retry: q.reload };
}

function McpAddress({ mcp }: { mcp: { addr: SetupAddress; retry: () => void } }) {
  if (mcp.addr.state === 'ready') return <code>{mcp.addr.url}</code>;
  if (mcp.addr.state === 'loading') return <span className="muted">(loading this TensorBank’s address…)</span>;
  return (
    <span className="muted">
      (this TensorBank’s address couldn’t be loaded){' '}
      <Button size="sm" variant="ghost" onClick={mcp.retry}>
        Retry
      </Button>
    </span>
  );
}

/** How to reach TensorBank from each part of ChatGPT, on the web and in the desktop app. The address comes from the
 * screen's one /system read, shared with the empty state's (QC-a1-rc-12). */
function EverywhereCard({ mcp }: { mcp: { addr: SetupAddress; retry: () => void } }) {
  const [tab, setTab] = useState<'chat' | 'codex' | 'work'>('chat');
  return (
    <section className="card everywhere">
      <div className="card-head">
        <h2 className="agent-title">
          <Icon name="connections" /> Use TensorBank across ChatGPT
        </h2>
      </div>
      <Tabs
        label="Where"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'chat', label: 'Chat (web and desktop)' },
          { id: 'codex', label: 'Codex (desktop app and CLI)' },
          { id: 'work', label: 'Work mode' },
        ]}
      />
      {tab === 'chat' ? (
        <div className="everywhere-pane">
          <p className="muted">
            Your TensorBank app belongs to your ChatGPT account, so it works in chat on the web, in the desktop app and on mobile. Turn it on in a chat from the <strong>+</strong>{' '}
            menu (or type <em>Use TensorBank</em>). Scheduled tasks created in chat mode use it too.
          </p>
        </div>
      ) : null}
      {tab === 'codex' ? (
        <div className="everywhere-pane">
          <p className="muted">
            Codex keeps its own list of MCP servers in <code>~/.codex/config.toml</code>, shared by Codex in the ChatGPT desktop app and the Codex CLI. Add TensorBank once, either
            way:
          </p>
          <ol className="connect-steps">
            <li>
              <strong>Desktop app:</strong> open the <strong>MCPs</strong> tab and choose <strong>Add MCP server</strong>. Name it <code>tensorbank</code>, choose a remote (URL)
              server, paste the URL below, and sign in with OAuth when asked.
            </li>
            <li>
              <strong>Or the CLI</strong> (PowerShell):
              {mcp.addr.state === 'ready' ? <CopyRow value={`codex mcp add tensorbank --url ${mcp.addr.url}`} label="Add command" /> : <McpAddress mcp={mcp} />}
              <CopyRow value="codex mcp login tensorbank" label="Sign-in command" />
            </li>
            <li>
              TensorBank's approval page opens. Sign in, choose <strong>Codex</strong> under <em>Connect as</em> (or a new connection named Codex the first time) and approve.
            </li>
          </ol>
          {mcp.addr.state === 'ready' ? <CopyRow value={mcp.addr.url} label="Server URL" /> : null}
          <p className="muted small">Then ask Codex: "Use TensorBank: search for … and summarise it." Codex can also do TensorBank's AI work.</p>
        </div>
      ) : null}
      {tab === 'work' ? (
        <div className="everywhere-pane">
          <p className="muted">
            In our tests, Work mode offered no app tools, on the web or in the desktop app. OpenAI's documentation doesn't say whether custom apps now work there.
            To check:
          </p>
          <ol className="connect-steps">
            <li>Start a Work mode task (web or desktop) and add the TensorBank app from its tools menu, if one is offered.</li>
            <li>
              Ask: <em>"Use TensorBank: call tensorbank_index and tell me what it returns."</em>
            </li>
            <li>
              If it worked, Operations › Activity shows a <code>memory.index</code> entry from ChatGPT within a minute.
            </li>
          </ol>
          <p className="muted small">Until Work mode supports apps, use chat mode, or hand the job to Codex, which has TensorBank directly.</p>
        </div>
      ) : null}
    </section>
  );
}
