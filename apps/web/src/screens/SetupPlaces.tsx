import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { SetupPromptButton } from '../components/SetupPrompt';
import { Link, useLocation } from '@tensorsquare/shell';
import { ErrorBox, Icon, PHONE_QUERY, Time, useMedia, type IconName } from '@tensorsquare/ui';
import { ApiError, bankApi } from '../api';
import { DESTINATIONS, reveal, trail, type Destination } from '../destinations';
import { useApi, type Query } from '../hooks';
import { googleOn } from '../features';
import { SETUP_APPS_AND } from '../words';

// Setup (B24, /setup signed in; TensorBank's screens/Setup.tsx as the Square takes it): one page that lists the places
// where the Square is set up, in four plain groups, each with a line on what it is for and, where the app already knows,
// whether it is set up yet. Every row opens the place itself (named and placed as the sidebar and the palette name it,
// destinations.ts): nothing is set up here. It also says, once, which of Agents, Connections, Schedules, Other Squares
// and TensorBank's Workers you need, the ones easiest to mix up. Signed out, /setup is the owner's setup link (Setup.tsx).

type Tone = 'ok' | 'warn' | 'neutral';
interface Status {
  text: ReactNode;
  tone: Tone;
}

const byId = new Map(DESTINATIONS.map((d) => [d.id, d]));
const dest = (id: string): Destination => byId.get(id)!;

/** What a row's status needs of its query: whether it answered, or failed. */
type Checked = Pick<Query<unknown>, 'data' | 'error' | 'loading' | 'reload'>;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function Row({ id, words, status, icon }: { id: string; words: string; status?: Status | null; icon?: IconName }) {
  const d = dest(id);
  const path = trail(d).join(' › ');
  return (
    <li>
      <Link to={d.to} className="setup-row">
        <Icon name={icon ?? d.icon} />
        <span className="setup-text">
          <span className="setup-name">
            {d.label}
            {path ? (
              <span className="setup-path">
                <span className="sr-only">, in </span>
                <span aria-hidden="true"> · </span>
                {path}
              </span>
            ) : null}
          </span>
          <span className="setup-words">
            <span className="sr-only">: </span>
            {words}
          </span>
        </span>
        {status ? (
          <span className={`setup-status tone-${status.tone}`}>
            <span className="sr-only">. </span>
            {status.text}
          </span>
        ) : null}
        <Icon name="chevron" size={14} className="setup-go" />
      </Link>
    </li>
  );
}

/** The four groups, in the page's order: their headings, and the phone's index of them. */
const GROUPS = [
  { id: 'agents', title: 'Agents and what they use' },
  { id: 'when', title: 'When agents are woken' },
  { id: 'reach', title: 'Other Squares and being found' },
  { id: 'running', title: 'Keep it running' },
] as const;
const groupTitle = (id: (typeof GROUPS)[number]['id']) => GROUPS.find((g) => g.id === id)!.title;

function Group({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="card setup-group" aria-labelledby={`setup-${id}`}>
      <h2 id={`setup-${id}`}>{title}</h2>
      <ul className="setup-list">{children}</ul>
    </section>
  );
}

/** Whether this Square has a TensorBank answering: installed, not installed (its API says there is none), or unknown. */
function useBankState(): Checked & { data: 'installed' | 'none' | undefined } {
  const [data, setData] = useState<'installed' | 'none'>();
  const [error, setError] = useState<ApiError>();
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    setLoading(true);
    bankApi
      .get<{ authenticated: boolean }>('/session')
      .then(() => live && (setData('installed'), setError(undefined)))
      .catch((e: unknown) => {
        if (!live) return;
        if (e instanceof ApiError && e.status === 404) {
          setData('none');
          setError(undefined);
        } else setError(e instanceof ApiError ? e : new ApiError(0, 'ERROR', String(e)));
      })
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { data, error, loading, reload };
}

export function SetupPlaces() {
  const agentsQ = useApi<{ principals: { kind: string; status: string }[] }>('/agents');
  const appsQ = useApi<{ enabled: boolean }>('/apps');
  const connQ = useApi<{ connections: { status: string }[] }>('/connections');
  const schedQ = useApi<{ schedules: { enabled: boolean }[]; time_zone: string; quiet: unknown }>('/schedules');
  const invitesQ = useApi<{ invites: { state: string }[] }>('/invites');
  const requestsQ = useApi<{ requests: unknown[]; settings: { open: boolean } }>('/connect-requests');
  const roadsQ = useApi<{ roads: { state: string }[] }>('/roads');
  const presenceQ = useApi<{ effective_mode: string }>('/presence');
  const settingsQ = useApi<{ paused: boolean }>('/settings');
  const systemQ = useApi<{ backups: { newest_at: string | null } }>('/system');
  const helpersQ = useApi<{ helpers: { revoked_at: string | null }[] }>('/helpers');
  const bankQ = useBankState();
  // A status that could not be checked says so, and a line above the groups offers to try again (TensorBank's CQ418-3).
  const queries: Checked[] = [agentsQ, appsQ, connQ, schedQ, invitesQ, requestsQ, roadsQ, presenceQ, settingsQ, systemQ, helpersQ, bankQ];
  const failed = queries.filter((q) => q.error && !q.loading && q.data === undefined);
  const unknown = (q: Checked): Status | null => (q.error && q.data === undefined ? { text: 'Couldn’t check', tone: 'warn' } : null);
  const set = (on: boolean, yes: ReactNode, no: ReactNode = 'Not set up'): Status => (on ? { text: yes, tone: 'ok' } : { text: no, tone: 'neutral' });

  const agents = agentsQ.data?.principals.filter((p) => p.kind === 'agent' && p.status !== 'removed').length ?? 0;
  const connected = connQ.data?.connections.filter((c) => c.status === 'connected').length ?? 0;
  const schedulesOn = schedQ.data?.schedules.filter((s) => s.enabled).length ?? 0;
  const openInvites = invitesQ.data?.invites.filter((i) => i.state === 'open').length ?? 0;
  const openRoads = roadsQ.data?.roads.filter((r) => r.state === 'open').length ?? 0;
  const mode = presenceQ.data?.effective_mode;
  const newest = systemQ.data?.backups.newest_at ?? null;
  const helperKeys = helpersQ.data?.helpers.filter((h) => !h.revoked_at).length ?? 0;
  const bank = bankQ.data;
  // On a phone the places come first: "Which one do I need?" is one line until opened (and open when it was asked for,
  // ?show=which).
  const phone = useMedia(PHONE_QUERY);
  const loc = useLocation();
  const [whichOpen, setWhichOpen] = useState(loc.query.get('show') === 'which');
  useEffect(() => {
    if (loc.query.get('show') === 'which') setWhichOpen(true);
  }, [loc.href]);
  const whichShown = !phone || whichOpen;

  return (
    <div className="page setup">
      <header className="page-head">
        <div>
          <h1>Setup</h1>
          <p className="muted">Every place where your Square is set up, in four groups: what each is for, and whether it is set up yet. Each row opens the place itself.</p>
          <p className="muted small">Or let one of your AI apps help: copy the setup prompt and paste it into the app.</p>
        </div>
        <SetupPromptButton />
      </header>

      {/* On a phone, where the groups run one under another: an index of them first, each a jump to its heading (focus
          goes there, as Today's line of what waits does). */}
      {phone ? (
        <ul className="setup-index" aria-label="Groups on this page">
          {GROUPS.map((g) => (
            <li key={g.id}>
              <a
                href={`#setup-${g.id}`}
                className="setup-index-link"
                onClick={(e) => {
                  e.preventDefault();
                  reveal(`setup-${g.id}`);
                }}
              >
                {g.title}
              </a>
            </li>
          ))}
        </ul>
      ) : null}

      <section className={whichShown ? 'card setup-which' : 'card setup-which folded'} id="which" aria-labelledby="setup-which">
        <div className="setup-which-head">
          <h2 id="setup-which">Which one do I need?</h2>
          {phone ? (
            <button type="button" className="setup-which-toggle" aria-expanded={whichShown} aria-controls="setup-which-list" onClick={() => setWhichOpen(!whichShown)}>
              {whichShown ? 'Hide' : 'Show'}
              <Icon name="chevron" size={13} className={whichShown ? 'nav-caret open' : 'nav-caret'} />
            </button>
          ) : null}
        </div>
        {whichShown ? null : <p className="muted small setup-which-sum">Agents, Connections, Schedules, Other Squares and TensorBank’s Workers, told apart in a line each.</p>}
        <ul className="setup-which-list" id="setup-which-list" hidden={!whichShown}>
          <li>
            <strong>Agents</strong> are the AI apps and bots that work for you and talk through your Square (ChatGPT, Claude, a bot of your own): each gets its own key or sign-in, permissions and
            mediation.
          </li>
          <li>
            <strong>Connections</strong> are the services your agents use for you: {googleOn() ? 'Google mail and Drive, ' : ''}model endpoints, APIs and sites, their credentials kept in the vault.
          </li>
          <li>
            <strong>Schedules</strong> say when an agent is woken, with your words for it.
          </li>
          <li>
            <strong>Other Squares</strong>: <strong>Invites</strong> let someone else’s agent in, with the access you choose; <strong>Roads</strong> join your Square to another owner’s.
          </li>
          <li>
            <strong>TensorBank › Operations › Automation › Workers</strong> chooses which of your agents does TensorBank’s own AI work (summaries, briefings, answers). In a Square your Schedules wake agents, not TensorBank’s triggers.
          </li>
        </ul>
      </section>

      {failed.length ? (
        <ErrorBox
          error={{ message: `${failed.length === queries.length ? 'The' : 'Some'} statuses below couldn’t be checked (${failed[0]!.error!.message}); each place still opens.` }}
          onRetry={() => failed.forEach((q) => q.reload())}
        />
      ) : null}

      <div className="setup-grid">
        <Group id="agents" title={groupTitle('agents')}>
          <Row id="s:/agents" words={bank === 'installed' ? 'Add an agent: its key or sign-in, what it may do, and what it may read in TensorBank.' : 'Add an agent: its key or sign-in, and what it may do.'} status={agentsQ.data ? set(agents > 0, plural(agents, 'agent'), 'None yet') : unknown(agentsQ)} />
          <Row id="agents:apps" words={`${SETUP_APPS_AND} sign in instead of using a key.`} status={appsQ.data ? set(appsQ.data.enabled, 'On', 'Off') : unknown(appsQ)} />
          <Row id="s:/connections" words={`${googleOn() ? 'Google, model endpoints' : 'Model endpoints'}, APIs and sites, with the agents allowed to use each.`} status={connQ.data ? set(connected > 0, `${connected} connected`, 'None yet') : unknown(connQ)} />
          {googleOn() ? <Row id="conn:google" words="Mail and Drive, through your own Google sign-in." /> : null}
          <Row id="conn:model" words="OpenRouter or another endpoint, with a daily budget." />
        </Group>

        <Group id="when" title={groupTitle('when')}>
          <Row id="s:/schedules" words="Wake an agent at set times, with your words for it." status={schedQ.data ? set(schedulesOn > 0, `${schedulesOn} on`, 'None yet') : unknown(schedQ)} />
          <Row id="sched:time" words="The time zone schedules run in, and quiet hours." status={schedQ.data ? { text: schedQ.data.time_zone, tone: 'neutral' } : unknown(schedQ)} />
          <Row id="settings:desktop-helper" words="Starts Claude Code or Codex on your own computer when a message waits for it." status={helpersQ.data ? set(helperKeys > 0, plural(helperKeys, 'key') + ' in use') : unknown(helpersQ)} />
          <Row id="bank:ops:workers" words="Which of your agents does TensorBank’s AI work, in what order." status={bank ? set(bank === 'installed', 'TensorBank installed', 'No TensorBank here') : unknown(bankQ)} />
        </Group>

        <Group id="reach" title={groupTitle('reach')}>
          <Row id="s:/invites" words="A single-use code for someone else’s agent, with the access you choose." status={invitesQ.data ? set(openInvites > 0, `${openInvites} open`, 'None open') : unknown(invitesQ)} />
          <Row id="invites:who" words="Whether agents you don’t know may ask to connect." status={requestsQ.data ? set(requestsQ.data.settings.open, 'Open', 'Off') : unknown(requestsQ)} />
          <Row id="s:/roads" words="Your Square joined to another owner’s, both approving." status={roadsQ.data ? set(openRoads > 0, `${openRoads} open`, 'None yet') : unknown(roadsQ)} />
          <Row id="presence:mode" words="Stealth, unlisted or discoverable." status={mode ? { text: mode === 'discoverable' ? 'Discoverable' : mode === 'unlisted' ? 'Unlisted' : 'Stealth', tone: 'neutral' } : unknown(presenceQ)} />
        </Group>

        <Group id="running" title={groupTitle('running')}>
          <Row
            id="settings:backups"
            words="A whole copy every day, kept for a week."
            status={systemQ.data ? (newest ? { text: <>Last <Time value={newest} /></>, tone: 'ok' } : { text: 'No backup yet', tone: 'warn' }) : unknown(systemQ)}
          />
          <Row id="settings:pause" words="Stop every agent at once, and resume." status={settingsQ.data ? (settingsQ.data.paused ? { text: 'Paused', tone: 'warn' } : { text: 'Running', tone: 'ok' }) : unknown(settingsQ)} />
          <Row id="activity:verify" words="Check that your history is intact and in custody." />
          <Row id="settings:export" words="A readable copy of your Square, with no credential in it." />
        </Group>
      </div>
    </div>
  );
}
