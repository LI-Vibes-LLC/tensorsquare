import { useState } from 'react';
import { api, ApiError } from '../api';
import { Icon, type IconName } from '../components/Icon';
import { Button, ErrorBox, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi, type Query } from '../hooks';
import { Link } from '../router';
import { DESTINATIONS, type Destination } from '../destinations';
import type { Overview } from '../types';
import type { FirstRun } from './Start';
import type { Pause } from './Settings';

// Setup: one page that lists the places where TensorBank is set up, in four plain groups, each with a line on what it
// is for and, where the app already knows, whether it is set up yet. Every row opens the place itself (its name and path
// as the sidebar and the palette give them, destinations.ts): nothing is set up here. It also says, once, which of
// Connections, Agents and Workers you need, the three that are easiest to mix up.
// Today's Next steps (below) are the same places for a new owner, as three steps that fold away once done.

type Tone = 'ok' | 'warn' | 'neutral';
interface Status {
  text: React.ReactNode;
  tone: Tone;
}

interface SettingsPart {
  pause: Pause;
  providers: { openrouter: { enabled: boolean; has_key: boolean; monthly_cap_usd: number; spent_usd: number } };
  backups: { last_ok: { finished_at: string } | null; last_error: { finished_at: string } | null };
}

const byId = new Map(DESTINATIONS.map((d) => [d.id, d]));
const dest = (id: string): Destination => byId.get(id)!;

/** Sources the owner brought in: not their own notes, and not the test fixtures. */
const brought = (o: Overview) => o.by_source.filter((s) => s.source !== 'manual' && s.source !== 'fixture');

const usd = (n: number) => `$${n.toFixed(2)}`;

/** What a row's status needs of its query: whether it answered, or failed. */
type Checked = Pick<Query<unknown>, 'data' | 'error' | 'loading' | 'reload'>;

function Row({ id, words, status, icon }: { id: string; words: string; status?: Status | null; icon?: IconName }) {
  const d = dest(id);
  const path = d.path.join(' › ');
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

function Group({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section className="card setup-group" aria-labelledby={`setup-${id}`}>
      <h2 id={`setup-${id}`}>{title}</h2>
      <ul className="setup-list">{children}</ul>
    </section>
  );
}

export function Setup() {
  const startQ = useApi<FirstRun>('/start');
  const ovQ = useApi<Overview>('/overview');
  const settingsQ = useApi<SettingsPart>('/settings');
  const githubQ = useApi<{ connected: boolean; login: string | null; repos: { enabled: number }[] }>('/github');
  const googleQ = useApi<{ account: { email: string | null } | null }>('/google');
  const agentsQ = useApi<{ agents: unknown[] }>('/agents');
  const triggersQ = useApi<{ triggers: { enabled: boolean }[] }>('/triggers');
  const schedulesQ = useApi<{ schedules: { enabled: boolean }[]; time_zone: string }>('/schedules');
  const start = startQ.data;
  const ov = ovQ.data;
  const settings = settingsQ.data;
  const github = githubQ.data;
  const google = googleQ.data;
  const agents = agentsQ.data;
  const triggers = triggersQ.data;
  const schedules = schedulesQ.data;
  // A status that could not be checked says so (CQ418-3), and a line above the groups offers to try again.
  const queries: Checked[] = [startQ, ovQ, settingsQ, githubQ, googleQ, agentsQ, triggersQ, schedulesQ];
  const failed = queries.filter((q) => q.error && !q.loading && q.data === undefined);
  const unknown = (q: Checked): Status | null => (q.error && q.data === undefined ? { text: 'Couldn’t check', tone: 'warn' } : null);

  const set = (on: boolean, yes: React.ReactNode, no: React.ReactNode = 'Not set up'): Status => (on ? { text: yes, tone: 'ok' } : { text: no, tone: 'neutral' });
  const sources = ov ? brought(ov).length : 0;
  const repos = github?.repos.filter((r) => r.enabled).length ?? 0;
  const onTriggers = triggers?.triggers.filter((t) => t.enabled).length ?? 0;
  const onSchedules = schedules?.schedules.filter((s) => s.enabled).length ?? 0;
  const or = settings?.providers.openrouter;
  const backup = settings?.backups;
  const pause = settings?.pause;
  const backupFailed = !!backup?.last_error && (!backup.last_ok || backup.last_error.finished_at > backup.last_ok.finished_at);

  return (
    <div className="page setup">
      <header className="page-head">
        <div>
          <h1>Setup</h1>
          <p className="muted">Every place where TensorBank is set up, in four groups: what each is for, and whether it is set up yet. Each row opens the place itself.</p>
        </div>
      </header>

      <section className="card setup-which" aria-labelledby="setup-which">
        <h2 id="setup-which">Which one do I need?</h2>
        <ul className="setup-which-list">
          <li>
            <strong>Connections</strong> lets an AI app (ChatGPT, Claude, Codex) into your bank, to search and save.
          </li>
          <li>
            <strong>Agents</strong> sets up a bot with narrower rules than an app: what it may read, its own index and inbox.
          </li>
          <li>
            <strong>Operations › Workers</strong> chooses which connected app or bot does TensorBank’s own AI work (summaries, briefings, answers), and what wakes it. OpenRouter is set up there too; what it costs is in{' '}
            <strong>Settings</strong>.
          </li>
        </ul>
        {start && !start.accepted.done ? (
          <p className="setup-guide small">
            New here? <Link to="/start">{start.started && !start.dismissed ? 'Continue the guide' : 'Follow the guide'}</Link>: connect an app, add sources, ask, and accept the answer, step by step.
          </p>
        ) : null}
      </section>

      {failed.length ? (
        <ErrorBox
          error={{ message: `${failed.length === queries.length ? 'The' : 'Some'} statuses below couldn’t be checked (${failed[0]!.error!.message}); each place still opens.` }}
          onRetry={() => failed.forEach((q) => q.reload())}
        />
      ) : null}

      <div className="setup-grid">
        <Group id="bring" title="Bring things in">
          <Row id="import:github" words="Issues and pull requests from repositories you choose." status={github ? set(github.connected, `Connected, ${plural(repos, 'repo')}`) : unknown(githubQ)} />
          <Row id="import:google" words="Mail, files and events, through your own Google sign-in." status={google ? set(!!google.account, 'Connected') : unknown(googleQ)} />
          <Row id="s:/import" words="Files, ChatGPT or Claude.ai exports, TensorBank packages and quick capture." />
          <Row id="s:/sources" words="What each source collects, how often, and into which project." status={ov ? set(sources > 0, plural(sources, 'source'), 'None yet') : unknown(ovQ)} />
        </Group>

        <Group id="apps" title="Let AI apps in">
          <Row id="s:/connections" words="Connect ChatGPT, Claude or Codex through MCP; approve each one." status={start ? set(start.connect.done, `${plural(start.connect.connections.length, 'app')} connected`, 'None yet') : unknown(startQ)} />
          <Row id="conn:devices" words="Computers that send their Claude Code and Codex sessions." />
          <Row id="s:/agents" words="A bot with its own rules: what it may read and save." status={agents ? set(agents.agents.length > 0, plural(agents.agents.length, 'bot'), 'None yet') : unknown(agentsQ)} />
          <Row id="s:/access" words="What each app and bot searched for and read." />
        </Group>

        <Group id="work" title="Who does the AI work">
          <Row id="ops:workers" words="Which connection does each kind of AI work, in what order." />
          <Row id="ops:workers:wake" words="Triggers, such as a webhook, that wake a worker when work waits." status={triggers ? set(onTriggers > 0, `${onTriggers} on`, 'None yet') : unknown(triggersQ)} />
          <Row id="ops:workers:openrouter" words="AI work through OpenRouter, with a model per task and a monthly cap." status={or ? set(or.enabled, 'On', 'Off') : unknown(settingsQ)} />
          <Row id="settings:providers" words="The AI providers in use, and what they cost this month." status={or?.enabled ? { text: `${usd(or.spent_usd)} of ${usd(or.monthly_cap_usd)}`, tone: 'neutral' } : null} />
        </Group>

        <Group id="running" title="Keep it running">
          <Row id="ops:schedules" words="When the morning briefing, weekly review, wake-ups and jobs run." status={schedules ? set(onSchedules > 0, `${onSchedules} on`, 'None on') : unknown(schedulesQ)} />
          <Row
            id="ops:restore"
            words="Every nightly backup and whether it worked; restore from one."
            status={
              backup
                ? backupFailed
                  ? { text: 'Last one failed', tone: 'warn' }
                  : backup.last_ok
                    ? { text: <>Last <Time value={backup.last_ok.finished_at} /></>, tone: 'ok' }
                    : { text: 'No backup yet', tone: 'warn' }
                : unknown(settingsQ)
            }
          />
          <Row
            id="settings:pause"
            words="Pause collecting or AI work, and resume it."
            status={pause ? (pause.ai || pause.collection ? { text: pause.ai && pause.collection ? 'All paused' : pause.ai ? 'AI work paused' : 'Collecting paused', tone: 'warn' } : { text: 'Running', tone: 'ok' }) : unknown(settingsQ)}
          />
          <Row id="settings:time" words="The time zone schedules use, and quiet hours for wake-ups." status={schedules ? { text: schedules.time_zone, tone: 'neutral' } : unknown(schedulesQ)} />
        </Group>
      </div>
    </div>
  );
}

// ---- Today: next steps ----------------------------------------------------------------------------------------------

interface Step {
  id: string;
  title: string;
  /** The step as the rest of a sentence, for the one-line card ("Next step: ask your bank a question"). */
  phrase: string;
  words: string;
  to: string;
  /** The place it opens, named as the sidebar names it. */
  where: string;
  icon: IconName;
  done: boolean;
  /** Said once done, in the line that folds the done steps together. */
  doneWords: string;
  /** The same in two or three words, for the one-line card ("apps connected"). */
  doneShort: string;
}

/**
 * Today's first card for a new owner: three steps, each a named link to the place that does it (Connections, Import,
 * Ask), each folded into one "Done" line once the bank shows it done (an app connected, records brought in, a question
 * asked). It goes once all three are done (and the guide isn't under way), or when hidden, which hides the guide too
 * (the same choice, kept on the server for every browser); Setup and the guide stay one link away (Setup in Today's
 * shortcuts line, above this card, and in the sidebar under Admin).
 */
export function NextSteps() {
  const toast = useToast();
  const start = useApi<FirstRun>('/start');
  const s = start.data;
  // What the steps count is fetched only for a card that shows (CQ418-1): not once it is hidden.
  const shown = !!s && !s.dismissed;
  const ovQ = useApi<Overview>(shown ? '/overview' : null);
  const asksQ = useApi<{ asks: unknown[] }>(shown ? '/ask' : null);
  const ov = ovQ.data;
  const asks = asksQ.data;
  const [busy, setBusy] = useState(false);
  if (!s || s.dismissed) return null;
  // Not drawn with steps still being checked (a done step would show as to do, then fold away).
  if ((!ov && !ovQ.error) || (!asks && !asksQ.error)) return null;
  const sources = ov ? brought(ov) : [];
  const steps: Step[] = [
    {
      id: 'connect',
      title: 'Connect an AI app',
      phrase: 'connect an AI app',
      words: 'ChatGPT, Claude or Codex, through MCP, so it can search and save in your bank.',
      to: '/connections',
      where: 'Connections',
      icon: 'connections',
      done: s.connect.done,
      doneWords: s.connect.connections.length === 1 ? `${s.connect.connections[0]!.name} connected` : `${s.connect.connections.length} apps connected`,
      doneShort: s.connect.connections.length === 1 ? 'app connected' : 'apps connected',
    },
    {
      id: 'bring',
      title: 'Bring in your records',
      phrase: 'bring in your records',
      words: 'From GitHub, Google, files or a chat export.',
      to: '/import',
      where: 'Import',
      icon: 'upload',
      done: sources.length > 0,
      doneWords: `records from ${plural(sources.length, 'source')}`,
      doneShort: 'records imported',
    },
    {
      id: 'ask',
      title: 'Ask your bank',
      phrase: 'ask your bank a question',
      words: 'A question in plain words, answered from your records with sources.',
      to: '/ask',
      where: 'Ask',
      icon: 'ask',
      done: !!asks?.asks.length,
      doneWords: 'a first question asked',
      doneShort: 'question asked',
    },
  ];
  const open = steps.filter((x) => !x.done);
  const done = steps.filter((x) => x.done);
  const guiding = s.started && !s.accepted.done;
  if (!open.length && !guiding) return null;
  const hide = async () => {
    setBusy(true);
    try {
      start.setData(await api.post<FirstRun>('/start/dismiss', { run_id: s.run_id }));
      toast('ok', 'Next steps hidden. Setup, at the top of Today and under Admin, shows what is set up and what is not.');
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // One step left, no guide running: an owner who is set up. The card shrinks to one line that reads as a sentence
  // ("Next step: ask your bank a question → Ask · 2 of 3 done (apps connected, records imported)"), then Hide, so what
  // waits for them and the briefing stay near the top. On a phone what is done takes a second line, under the step.
  if (open.length === 1 && !guiding) {
    const x = open[0]!;
    return (
      <section className="card next-steps next-steps-one" aria-labelledby="next-steps">
        <h2 id="next-steps">Next step:</h2>
        {/* Named in words alone ("ask your bank a question, opens Ask"): the arrow before the place is drawn by CSS, for
            the eye only. */}
        <Link to={x.to} className="signpost small" aria-describedby="next-step-words">
          {x.phrase}
          <span className="signpost-where next-step-where">
            <span className="sr-only">, opens </span>
            {x.where}
          </span>
        </Link>
        <span hidden id="next-step-words">
          {x.words}
        </span>
        <span className="small next-steps-count">
          <span aria-hidden="true">· </span>
          {done.length} of {steps.length} done
          {done.length ? <span className="next-steps-what"> ({done.map((d) => d.doneShort).join(', ')})</span> : null}
        </span>
        <Button size="sm" variant="ghost" icon="x" busy={busy} onClick={() => void hide()} aria-label="Hide next steps">
          Hide
        </Button>
      </section>
    );
  }
  return (
    <section className="card next-steps" aria-labelledby="next-steps">
      <div className="card-head">
        <h2 id="next-steps">Next steps</h2>
        <span className="muted small">
          {done.length} of {steps.length} done
        </span>
        <span className="grow" />
        <Button size="sm" variant="ghost" icon="x" busy={busy} onClick={() => void hide()} aria-label="Hide next steps">
          Hide
        </Button>
      </div>
      {open.length ? (
        <ul className="attention next-steps-list">
          {open.map((x) => (
            <li key={x.id}>
              <Link to={x.to} className="attn next-step">
                <Icon name={x.icon} />
                <div className="grow">
                  <div className="attn-title">{x.title}</div>
                  <div className="attn-detail">{x.words}</div>
                </div>
                <span className="attn-where">
                  <span className="sr-only">Opens </span>
                  {x.where}
                  <Icon name="chevron" size={13} />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {done.length || guiding ? (
        <div className="next-steps-foot small">
          {done.length ? (
            <span className="next-steps-done">
              <Icon name="check" size={14} /> Done: {done.map((x) => x.doneWords).join('; ')}.
            </span>
          ) : null}
          <span className="grow" />
          {guiding ? (
            <Link to="/start" className="signpost small">
              Continue the guide<span className="signpost-where">Setup › Get started</span>
            </Link>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
