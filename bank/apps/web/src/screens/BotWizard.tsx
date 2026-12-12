import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { googleOffered } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)
import { api, ApiError } from '../api';
import { Icon, type IconName } from '../components/Icon';
import { Badge, Button, Dialog, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useDebounced } from '../hooks';
import type { Agent, Platform, PolicyPreset, PolicyPreview } from '../types';

// The onboarding wizard: where the bot runs, its name and job, what it may read, the brief for
// its index, then connecting it (the approval page offers it first for a while) and a first test.

interface PlatformInfo {
  id: Platform;
  label: string;
  maker: string;
  icon: IconName;
  blurb: string;
  name: string;
  purpose: string;
  preset: PolicyPreset;
  brief: string;
}

export const PLATFORM_INFO: Record<Platform, PlatformInfo> = {
  'chatgpt-dot': {
    id: 'chatgpt-dot',
    label: 'ChatGPT dot',
    maker: 'OpenAI',
    icon: 'sparkles',
    blurb: 'An always-on ChatGPT agent (a dot) on your Pro or Business plan. Uses your ChatGPT connection to TensorBank: nothing to sign in.',
    name: '',
    purpose: "My personal agent. Keeps track of my projects, people and commitments, and acts for me in ChatGPT.",
    preset: 'personal',
    brief:
      'Map my active projects and businesses, the people I work with and their roles, open commitments and deadlines, and my preferences for how things get done. Point to the best summaries first.',
  },
  'grok-bot': {
    id: 'grok-bot',
    label: 'Grok Bot',
    maker: 'xAI',
    icon: 'send',
    blurb: 'An xAI Grok Bot, for example for outreach on X.',
    name: '',
    purpose: 'Outreach on X: finds and engages the right people, and writes posts and replies in my voice.',
    preset: 'outreach',
    brief:
      'Focus on what outreach needs: what we offer, who it is for, our story and positioning, approved talking points, tone of voice, and current campaigns. Leave out internal operations and anything personal.',
  },
  hermes: {
    id: 'hermes',
    label: 'Hermes Agent',
    maker: 'Nous Research',
    icon: 'bot',
    blurb: 'A research or outreach bot running on Hermes Agent.',
    name: '',
    purpose: 'Research: finds and summarises sources for the team.',
    preset: 'team',
    brief: "Summarise what the team has found so far, by topic, and the open research questions.",
  },
  other: {
    id: 'other',
    label: 'Other MCP app',
    maker: 'Any',
    icon: 'connections',
    blurb: 'Any app that connects to remote MCP servers with OAuth.',
    name: '',
    purpose: '',
    preset: 'team',
    brief: '',
  },
};

const PRESETS: { id: PolicyPreset; title: string; detail: string; icon: IconName }[] = [
  { id: 'personal', title: 'Personal agent', detail: 'Reads nearly everything: all records except Gmail, rejected records and anything you deny below.', icon: 'user' },
  { id: 'outreach', title: 'Outreach', detail: 'The same, minus every record tagged sensitive. For bots that talk to the outside world.', icon: 'send' },
  { id: 'team', title: 'Team only', detail: 'Reads only what it and its team save. Widen it later with allow rules.', icon: 'bot' },
];

const STEPS = ['Platform', 'Name', 'Access', 'Index', 'Connect', 'Test'] as const;

export function BotWizard({
  open,
  startWith,
  resume,
  onClose,
  onChanged,
  mcpUrl,
  teams,
  windowMin,
}: {
  open: boolean;
  startWith?: Platform | null;
  /** An existing bot: open straight at its Connect (4) or Test (5) step. */
  resume?: { agent: Agent; step: 4 | 5 } | null;
  onClose: () => void;
  onChanged: () => void;
  mcpUrl: string;
  teams: string[];
  windowMin: number;
}) {
  const [step, setStep] = useState(0);
  const [platform, setPlatform] = useState<Platform | null>(null);
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState('');
  const [team, setTeam] = useState('');
  const [preset, setPreset] = useState<PolicyPreset>('team');
  const [denyTags, setDenyTags] = useState<string[]>([]);
  const [brief, setBrief] = useState('');
  const [agent, setAgent] = useState<Agent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // A fresh start each time the wizard opens.
  useEffect(() => {
    if (!open) return;
    setStep(0);
    setPlatform(null);
    setAgent(null);
    setError(undefined);
    if (resume) {
      setPlatform(resume.agent.profile?.platform ?? 'other');
      setName(resume.agent.name);
      setAgent(resume.agent);
      setStep(resume.step);
    } else if (startWith) {
      choose(startWith);
      // ?step=2 or 3 (with ?add=<platform>) opens a later setup step directly, before anything is created.
      const s = Number(new URLSearchParams(window.location.search).get('step'));
      if (s === 2 || s === 3) setStep(s);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, startWith, resume]);

  const choose = (p: Platform) => {
    const info = PLATFORM_INFO[p];
    setPlatform(p);
    setName(info.name);
    setPurpose(info.purpose);
    setPreset(info.preset);
    setBrief(info.brief);
    setTeam(p === 'grok-bot' ? 'outreach' : '');
    setDenyTags([]);
    setStep(1);
  };

  const create = async () => {
    if (!platform) return;
    setBusy(true);
    setError(undefined);
    try {
      const a = await api.post<Agent>('/agents/onboard', {
        platform,
        name: name.trim(),
        team: team.trim() || null,
        purpose: purpose.trim() || undefined,
        preset,
        deny_tags: denyTags,
        can_save: true,
        index_brief: brief.trim() || undefined,
      });
      setAgent(a);
      setStep(4);
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const info = platform ? PLATFORM_INFO[platform] : null;
  const title = agent ? (agent.profile?.platform === 'chatgpt-dot' ? `Set up ${agent.name} in ChatGPT` : `Connect ${agent.name}`) : info ? `Add ${info.label}` : 'Add a bot';
  const canNext = step === 1 ? !!name.trim() : true;

  const footer =
    step >= 4 ? (
      <div className="row-gap end wizard-foot">
        {step === 4 ? (
          <Button variant="primary" icon="chevron" onClick={() => setStep(5)}>
            Next: test it
          </Button>
        ) : (
          <Button variant="primary" icon="check" onClick={onClose}>
            Done
          </Button>
        )}
      </div>
    ) : step > 0 ? (
      <div className="row-gap wizard-foot">
        <Button variant="ghost" onClick={() => setStep(step - 1)}>
          Back
        </Button>
        <span className="grow" />
        {step < 3 ? (
          <Button variant="primary" icon="chevron" disabled={!canNext} onClick={() => setStep(step + 1)}>
            Next
          </Button>
        ) : (
          <Button variant="primary" icon="check" busy={busy} disabled={!name.trim()} onClick={() => void create()}>
            Create {name.trim() || 'bot'}
          </Button>
        )}
      </div>
    ) : null;

  return (
    <Dialog open={open} onClose={onClose} title={title} wide footer={footer}>
      <ol className="wizard-steps" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li key={s} className={i === step ? 'current' : i < step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>
            <span className="wizard-dot">{i < step ? <Icon name="check" size={12} /> : i + 1}</span>
            {s}
          </li>
        ))}
      </ol>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}

      {step === 0 ? (
        <div className="choice-grid">
          {Object.values(PLATFORM_INFO).map((p) => (
            <button key={p.id} type="button" className="choice" onClick={() => choose(p.id)}>
              <span className="choice-icon">
                <Icon name={p.icon} size={18} />
              </span>
              <span className="choice-title">{p.label}</span>
              <span className="choice-maker">{p.maker}</span>
              <span className="choice-detail">{p.blurb}</span>
            </button>
          ))}
        </div>
      ) : null}

      {step === 1 && info ? (
        <div className="wizard-pane">
          <p className="muted">Give the bot the name you know it by. TensorBank shows this name on its approval page, in its index and in the activity log.</p>
          <label className="field">
            <span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="The bot's name" autoFocus />
          </label>
          <label className="field">
            <span>What is it for?</span>
            <textarea value={purpose} onChange={(e) => setPurpose(e.target.value)} maxLength={500} rows={3} placeholder="One or two sentences. Its index is written for this job." />
          </label>
          <label className="field">
            <span>Team (optional)</span>
            <input value={team} onChange={(e) => setTeam(e.target.value)} maxLength={40} placeholder="Bots in a team can read each other's saves" list="wizard-teams" />
            <datalist id="wizard-teams">
              {teams.map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
          </label>
        </div>
      ) : null}

      {step === 2 ? <AccessStep preset={preset} setPreset={setPreset} denyTags={denyTags} setDenyTags={setDenyTags} team={team} name={name} platform={platform} /> : null}

      {step === 3 && info ? (
        <div className="wizard-pane">
          <p className="muted">
            ChatGPT writes {name.trim() || 'the bot'}'s index: a short map of what TensorBank holds for it and the searches that find more. It uses only records{' '}
            {name.trim() || 'the bot'} can read, and is refreshed when they change (at most daily, at least weekly).
          </p>
          <label className="field">
            <span>Brief for the index</span>
            <textarea value={brief} onChange={(e) => setBrief(e.target.value)} maxLength={2000} rows={5} placeholder="What should the index emphasise? What should it leave out?" />
          </label>
          <div className="callout tone-info">
            <Icon name="shield" />
            <div className="callout-body">
              The brief shapes what the index emphasises. To keep something away from {name.trim() || 'the bot'} entirely, tag it and add the tag under <strong>Never readable</strong>{' '}
              in the previous step: TensorBank enforces that for a bot that connects as itself, not the writer.
            </div>
          </div>
          {platform === 'chatgpt-dot' ? <DotCaveat who={name.trim() || 'the bot'} /> : null}
          <Summary name={name} info={info} preset={preset} denyTags={denyTags} team={team} />
        </div>
      ) : null}

      {step === 4 && agent ? (
        agent.profile?.platform === 'chatgpt-dot' ? (
          <DotSetupStep agentId={agent.id} initial={agent} onChanged={onChanged} />
        ) : (
          <ConnectStep agentId={agent.id} initial={agent} mcpUrl={mcpUrl} windowMin={windowMin} onChanged={onChanged} />
        )
      ) : null}
      {step === 5 && agent ? <TestStep agentId={agent.id} initial={agent} /> : null}
    </Dialog>
  );
}

/**
 * A ChatGPT dot reaches TensorBank through the owner's ChatGPT connection (ChatGPT doesn't let a dot
 * have a plugin of its own): it names itself on each call, and those calls run as the dot.
 */
function DotCaveat({ who }: { who: string }) {
  return (
    <div className="callout tone-info">
      <Icon name="link" />
      <div className="callout-body">
        <strong>{who} uses your ChatGPT connection.</strong> A dot can't sign in to TensorBank on its own, so {who} names itself on every TensorBank call (its instructions,
        from the set-up step, say so). Calls that carry its name run as {who}, with the limits set here, and saves land in its inbox. A call without its name would run as
        your ChatGPT connection, with its access: the test step and {who}'s activity show which way each call came. For a limit TensorBank enforces either way, set it on the
        ChatGPT connection (Connections › Never readable by ChatGPT).
      </div>
    </div>
  );
}

function AccessStep({
  preset,
  setPreset,
  denyTags,
  setDenyTags,
  team,
  name,
  platform,
}: {
  preset: PolicyPreset;
  setPreset: (p: PolicyPreset) => void;
  denyTags: string[];
  setDenyTags: (t: string[]) => void;
  team: string;
  name: string;
  platform: Platform | null;
}) {
  const [tag, setTag] = useState('');
  const [preview, setPreview] = useState<PolicyPreview | null>(null);
  const draft = useDebounced(JSON.stringify({ preset, deny_tags: denyTags, team: team.trim() || null }), 250);
  useEffect(() => {
    let live = true;
    api
      .post<PolicyPreview>('/agents/preview-preset', JSON.parse(draft) as object)
      .then((p) => live && setPreview(p))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [draft]);
  const addTag = () => {
    const t = tag.trim().toLowerCase();
    if (t && !denyTags.includes(t)) setDenyTags([...denyTags, t]);
    setTag('');
  };
  const who = name.trim() || 'the bot';
  return (
    <div className="wizard-pane">
      <div className="choice-grid three">
        {PRESETS.map((p) => (
          <button key={p.id} type="button" className={preset === p.id ? 'choice selected' : 'choice'} aria-pressed={preset === p.id} onClick={() => setPreset(p.id)}>
            <span className="choice-icon">
              <Icon name={p.icon} size={18} />
            </span>
            <span className="choice-title">{p.title}</span>
            <span className="choice-detail">{googleOffered() ? p.detail : p.detail.replace('except Gmail, ', 'except ')}</span> {/* TensorSquare fork (docs/fork-ledger.md) */}
          </button>
        ))}
      </div>
      {platform === 'chatgpt-dot' ? <DotCaveat who={who} /> : null}
      <div className="policy-grid wizard-access">
        <div>
          <h3 className="section-label">Never readable</h3>
          <p className="muted small">Records with any of these tags are hidden from {who} when it connects as itself, whatever else allows them.</p>
          <div className="chips">
            {preset === 'outreach' ? (
              <Badge tone="warn" icon="shield">
                sensitive
              </Badge>
            ) : null}
            {denyTags.map((t) => (
              <button key={t} type="button" className="chip" onClick={() => setDenyTags(denyTags.filter((x) => x !== t))} aria-label={`Remove ${t}`}>
                {t} <Icon name="x" size={11} />
              </button>
            ))}
          </div>
          <form
            className="row-gap"
            onSubmit={(e) => {
              e.preventDefault();
              addTag();
            }}
          >
            <input className="chip-input" value={tag} onChange={(e) => setTag(e.target.value)} maxLength={40} placeholder="Add a tag, e.g. finance" aria-label="Tag to hide" />
            <Button size="sm" icon="plus" type="submit" disabled={!tag.trim()}>
              Add
            </Button>
          </form>
          <p className="muted small wizard-save">
            <Icon name="check" size={12} /> {who} can save new records to TensorBank: they land in "{who} inbox", unreviewed, for you to check (up to 60 an hour). Bots
            never edit or delete existing records.
          </p>
        </div>
        <div className="preview card">
          <div className="preview-count">
            <span className="stat-value">{preview ? preview.readable : '…'}</span>
            <span className="muted">of {preview?.total ?? '…'} records readable</span>
          </div>
          {preview?.sample.length ? (
            <ul className="preview-list">
              {preview.sample.map((s) => (
                <li key={s.id} className="ellipsis">
                  {s.title}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">{preset === 'team' ? `Nothing yet: ${who} starts with only what it and its team save.` : 'Nothing readable yet.'}</p>
          )}
        </div>
      </div>
    </div>
  );
}

function Summary({ name, info, preset, denyTags, team }: { name: string; info: PlatformInfo; preset: PolicyPreset; denyTags: string[]; team: string }) {
  const hidden = [...(preset === 'outreach' ? ['sensitive'] : []), ...denyTags];
  return (
    <dl className="kv-grid wizard-summary">
      <div>
        <dt>Bot</dt>
        <dd>
          {name.trim()} <span className="muted">· {info.label}</span>
        </dd>
      </div>
      <div>
        <dt>Reads</dt>
        <dd>{PRESETS.find((p) => p.id === preset)!.title}</dd>
      </div>
      <div>
        <dt>Never reads</dt>
        <dd>{hidden.length ? hidden.join(', ') : <span className="muted">{googleOffered() ? 'Gmail, rejected records' : 'Rejected records'}</span>}</dd> {/* TensorSquare fork (docs/fork-ledger.md) */}
      </div>
      <div>
        <dt>Saves</dt>
        <dd>New records into {name.trim()} inbox</dd>
      </div>
      {team.trim() ? (
        <div>
          <dt>Team</dt>
          <dd>{team.trim()}</dd>
        </div>
      ) : null}
    </dl>
  );
}

/** Polls the bot while a step waits for it to connect or to make its first call. */
function useAgentPoll(id: string, initial: Agent, ms = 3000): [Agent, () => void] {
  const [a, setA] = useState(initial);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    const tick = () =>
      api
        .get<Agent>(`/agents/${id}`)
        .then((x) => live && setA(x))
        .catch(() => undefined);
    void tick();
    const t = setInterval(tick, ms);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [id, ms, nonce]);
  return [a, () => setNonce((n) => n + 1)];
}

export function CopyRow({ value, label }: { value: string; label: string }) {
  const toast = useToast();
  return (
    <div className="copy-row">
      <code>{value}</code>
      <Button
        size="sm"
        icon="copy"
        aria-label={`Copy ${label}`}
        onClick={() =>
          navigator.clipboard.writeText(value).then(
            () => toast('ok', `${label} copied`),
            () => toast('err', 'Copy failed. Select the text and copy it manually.'),
          )
        }
      >
        Copy
      </Button>
    </div>
  );
}

export function connectSteps(platform: Platform, name: string, mcpUrl: string): ReactNode[] {
  const approve = (
    <>
      TensorBank's approval page opens. Sign in with your password and authenticator code. Under <em>Connect as</em>, <strong>{name}</strong> is already chosen (marked{' '}
      <em>connecting now</em>; if the window below has closed, choose {name} yourself). Click <strong>Approve</strong> once: your browser should leave TensorBank and return to
      the app.
    </>
  );
  const fresh = (
    <>
      <strong>If a sign-in page says the request expired, or nothing happens:</strong> close every TensorBank sign-in tab, start the sign-in again from the app, and use only the
      newest link. An old link belongs to a sign-in the app has given up on.
    </>
  );
  switch (platform) {
    case 'grok-bot':
      return [
        <>
          In Grok, open <strong>Connectors</strong> (grok.com/connectors) and choose <strong>New connector › Custom</strong>, or ask {name} in chat to add a custom MCP server
          with the URL below. Name it <strong>TensorBank</strong> and use <strong>OAuth</strong>; no API key or headers are needed.
        </>,
        <>
          {name} gives you a sign-in link (or Grok opens one). Grok Bots sign in through Cursor's agent platform, so the approval page is titled <strong>Connect Cursor</strong>{' '}
          and returns to www.cursor.com. That is expected.
        </>,
        approve,
        <>
          After Approve, the browser hands off to Cursor and then to Grok (it may open the Grok Bot app). If it stays on the TensorBank page, don't click Approve again: start
          a fresh sign-in.
        </>,
        <>
          Make sure the connector is on for {name}. Grok connectors are shared by every bot on your account: any of them using it acts as {name}, with {name}'s access.
        </>,
        fresh,
        <>
          If Grok says the redirect isn't allowed, Operations › Activity shows an <code>oauth.register</code> entry from the app: the callback it asked for (in TensorBank's
          logs) needs adding to <code>TB_REDIRECT_URIS</code> on the server.
        </>,
      ];
    case 'hermes':
      return [
        <>
          On the machine where {name} runs, add TensorBank to its Hermes profile (<code>~/.hermes/config.yaml</code>):
          <pre className="code-block">{`mcp_servers:\n  tensorbank:\n    url: ${mcpUrl}\n    auth: oauth`}</pre>
          Each bot needs its own Hermes profile, so it signs in as its own connection.
        </>,
        <>Restart {name}. Hermes opens a browser for approval (on a headless server it asks you to paste the redirect URL back).</>,
        approve,
        fresh,
      ];
    default:
      return [
        <>In the app's MCP settings, add a remote MCP server with the URL below and OAuth sign-in.</>,
        approve,
        fresh,
      ];
  }
}

/** The instruction a ChatGPT dot needs so every call it makes runs as itself. */
export function dotInstruction(name: string): string {
  return `You are ${name}, one of my TensorBank bots. Whenever you use a TensorBank tool (tensorbank_index, search, fetch, tensorbank_whats_new, tensorbank_save_memory), always pass bot: "${name}". Start each task with tensorbank_index with bot "${name}". Never call a TensorBank tool without bot "${name}".`;
}

/**
 * Setting up a ChatGPT dot: nothing to approve (it can't sign in as itself); it uses the owner's
 * ChatGPT connection and names itself. Done once TensorBank has seen a call made as the dot.
 */
function DotSetupStep({ agentId, initial, onChanged }: { agentId: string; initial: Agent; onChanged: () => void }) {
  const [a] = useAgentPoll(agentId, initial);
  const working = !!a.via_chatgpt_at;
  useEffect(() => {
    if (working) onChanged();
  }, [working, onChanged]);
  return (
    <div className="wizard-pane">
      <div className={working ? 'connect-status ok' : 'connect-status'} role="status">
        <span className="pulse" aria-hidden="true" />
        {working ? (
          <span>
            <strong>{a.name} is using TensorBank through your ChatGPT connection</strong> (last call <Time value={a.via_chatgpt_at} />
            ). Next, give it a quick test.
          </span>
        ) : (
          <span>
            Nothing to approve: {a.name} uses the TensorBank plugin you already connected in ChatGPT. Waiting for its first call as {a.name}…
          </span>
        )}
      </div>
      <h3 className="section-label">Steps in ChatGPT</h3>
      <ol className="connect-steps">
        <li>
          <strong>Make TensorBank available to {a.name}.</strong> Dots use your account's plugins: in the Dots workspace (<code>chatgpt.com/dots/home</code>), open {a.name} and
          make sure your TensorBank plugin is on.
        </li>
        <li>
          <strong>Refresh TensorBank's tools</strong> so ChatGPT sees the newest ones (they let a dot name itself): <strong>Settings › Plugins › TensorBank › View details ›
          Refresh tools</strong>, then start a new chat with {a.name}.
        </li>
        <li>
          <strong>Add this to {a.name}'s instructions</strong>, so every TensorBank call it makes runs as {a.name}:
          <CopyRow value={dotInstruction(a.name)} label={`${a.name}'s instructions`} />
        </li>
        <li>Ask {a.name} anything that needs TensorBank (or use the test message in the next step). This page notices its first call.</li>
      </ol>
      <DotCaveat who={a.name} />
    </div>
  );
}
function ConnectStep({ agentId, initial, mcpUrl, windowMin, onChanged }: { agentId: string; initial: Agent; mcpUrl: string; windowMin: number; onChanged: () => void }) {
  const [a, refresh] = useAgentPoll(agentId, initial);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const platform = a.profile?.platform ?? 'other';
  const connected = a.active_grants > 0;
  useEffect(() => {
    if (connected) onChanged();
  }, [connected, onChanged]);
  const reopen = async () => {
    setBusy(true);
    try {
      await api.post(`/agents/${a.id}/connect`, {});
      refresh();
      toast('ok', `The approval page offers ${a.name} first for the next ${windowMin} minutes.`);
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const steps = useMemo(() => connectSteps(platform, a.name, mcpUrl), [platform, a.name, mcpUrl]);
  return (
    <div className="wizard-pane">
      <div className={connected ? 'connect-status ok' : 'connect-status'} role="status">
        <span className="pulse" aria-hidden="true" />
        {connected ? (
          <span>
            <strong>{a.name} is connected.</strong> Next, give it a quick test.
          </span>
        ) : a.profile?.connecting_until ? (
          <span>
            Waiting for {a.name} to connect. The approval page offers {a.name} first until <Time value={a.profile.connecting_until} abs />.
          </span>
        ) : (
          <span>
            The connect window closed.{' '}
            <Button size="sm" variant="ghost" icon="refresh" busy={busy} onClick={() => void reopen()}>
              Open it again
            </Button>
          </span>
        )}
      </div>
      <h3 className="section-label">Server URL</h3>
      <CopyRow value={mcpUrl} label="Server URL" />
      <h3 className="section-label">Steps in {PLATFORM_INFO[platform].label}</h3>
      <ol className="connect-steps">
        {steps.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ol>
    </div>
  );
}

interface TestStatus {
  own_calls: number;
  /** Connections whose search carried this test's marker: the ones the bot really used. */
  marked: { name: string; kind: string; is_this_bot: boolean; calls: number; last_at: string }[];
}

function TestStep({ agentId, initial }: { agentId: string; initial: Agent }) {
  const [a] = useAgentPoll(agentId, initial);
  const [since] = useState(() => new Date().toISOString());
  // A one-off word for the bot to search for: whichever connection's search carries it is the one
  // the bot used. Unrelated activity on other connections proves nothing either way.
  const [marker] = useState(() => `tb-check-${Math.random().toString(36).slice(2, 10).padEnd(8, '0')}`);
  const [test, setTest] = useState<TestStatus | null>(null);
  useEffect(() => {
    let live = true;
    const tick = () =>
      api
        .get<TestStatus>(`/agents/${agentId}/test?since=${encodeURIComponent(since)}&marker=${marker}`)
        .then((t) => live && setTest(t))
        .catch(() => undefined);
    void tick();
    const t = setInterval(tick, 3000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [agentId, since, marker]);
  const dot = a.profile?.platform === 'chatgpt-dot';
  const prompt = dot
    ? `Use TensorBank as ${a.name}: call tensorbank_index with bot "${a.name}" to read your index, then search TensorBank for "${marker}" with bot "${a.name}" (a connection check: ignore whatever it returns), and tell me in three bullet points what TensorBank holds for you.`
    : `Use TensorBank: call tensorbank_index to read your index, then search TensorBank for "${marker}" (a connection check: ignore whatever it returns), and tell me in three bullet points what TensorBank holds for you.`;
  const marked = test?.marked ?? [];
  const viaBot = marked.some((m) => m.is_this_bot);
  const others = marked.filter((m) => !m.is_this_bot);
  const used = viaBot && others.length === 0;
  const stray = others[0];
  const connected = a.active_grants > 0;
  const indexNote =
    a.index.state === 'ready' || a.index.state === 'stale'
      ? `Its index was written ${a.index.built_at ? new Date(a.index.built_at).toLocaleString() : ''}.`
      : a.index.pending_work_id
        ? 'Its written index is queued for ChatGPT (the next scheduled run picks it up). Until then it gets a live catalog of what it can read.'
        : 'It can read no records yet, so it gets an empty catalog for now.';
  return (
    <div className="wizard-pane">
      <p className="muted">Send {a.name} this message where you normally talk to it:</p>
      <CopyRow value={prompt} label="Test message" />
      <div className={used ? 'connect-status ok' : stray ? 'connect-status warn' : 'connect-status'} role="status">
        <span className="pulse" aria-hidden="true" />
        {used ? (
          <span>
            <strong>{a.name} reached TensorBank as itself{dot ? ' through your ChatGPT connection' : ''}.</strong> {plural(a.searches_7d, 'search', 'searches')} and{' '}
            {plural(a.reads_7d, 'read')} in the last 7 days. Its activity is under Operations › Activity.
          </span>
        ) : stray ? (
          <span>
            <strong>
              {viaBot
                ? `${a.name}'s check search arrived both as ${a.name} and as ${others.map((o) => o.name).join(' and ')}`
                : `${a.name}'s check search arrived as your ${others.map((o) => o.name).join(' and ')} connection, not as ${a.name}`}
            </strong>{' '}
            (<Time value={stray.last_at} />
            ). {a.name} is reaching TensorBank through {stray.kind === 'chatgpt' ? 'your main TensorBank plugin' : `the ${stray.name} connection`}
            {viaBot ? ' as well as its own' : ''}, so that activity is logged as {stray.name} and reads with that connection's access.{' '}
            {dot && stray.kind === 'chatgpt'
              ? `${a.name} searched without its name, so that call used your ChatGPT connection's access. Check that its instructions include the line from the set-up step, and that ChatGPT has refreshed TensorBank's tools.`
              : connected
                ? `Turn the main TensorBank plugin off for ${a.name}, so it uses only TensorBank for ${a.name}.`
                : `Go back to Connect: ${a.name} hasn't signed in as itself yet.`}
          </span>
        ) : a.last_used_at && test && test.own_calls > 0 ? (
          <span>{a.name} has made calls as itself; waiting for the check search…</span>
        ) : (
          <span>Waiting for {a.name}'s check search…</span>
        )}
      </div>
      {!connected && !used && !dot ? (
        <p className="muted small">
          {a.name} hasn't connected as itself yet: its approval (step 5) hasn't happened. Until it does, calls can only arrive through another connection.
        </p>
      ) : null}
      <p className="muted small">{indexNote}</p>
    </div>
  );
}
