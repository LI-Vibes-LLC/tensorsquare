import { Fragment, useEffect, useState } from 'react';
import { Badge, Button, ErrorBox, Icon, PHONE_QUERY, Skeleton, Time, useMedia, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { focusResult, focusWhenDrawn, markFocus } from '../destinations';
import { useAction, useApi } from '../hooks';
import { TERMINAL_AGENTS_SAY } from '../words';

// The desktop helper (S8, server: helper/helper.ts): a script you run in a terminal on your own machine. While it runs,
// a message for Claude Code or Codex starts that agent there, in the folder you chose, read-only unless you say so in
// the helper's own file on that machine. Here, in the order it is set up, and always for one key at a time (the one just
// made, or the one chosen under Helper keys): make a helper key (shown once, brought into view as it is made); say where
// each agent works, here on the page, which writes the helper's settings file as one line to paste (no file is edited by
// hand: no agent ids, no JSON, no escaped paths); then the one line that starts it. Beside the steps, every key with
// where its own helper has got to (key made, started, running) and its runs, each failed one with what to do next. Once
// a helper runs, the steps and their code are folded until a key is made or one's steps are asked for. What only some
// owners need (a sign-in page in front of the Square, the file itself) is one step away, under the step it belongs to.

interface Helper {
  id: string;
  name: string;
  agents: { id: string; name: string }[];
  created_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
}
interface Run {
  started_at: string;
  ended_at: string | null;
  agent: string;
  /** The key (helper) that claimed it. */
  helper?: string;
  tool: string;
  exit_code: number | null;
  open: boolean;
}
interface Data {
  helpers: Helper[];
  runs: Run[];
  public_url: string;
}

/** How a run ended, in words and a tone. */
function RunState({ r }: { r: Run }) {
  if (!r.ended_at) return r.open ? <Badge tone="info">Running</Badge> : <Badge>No end reported</Badge>;
  if (r.exit_code === null) return <Badge>Ended</Badge>;
  return r.exit_code === 0 ? <Badge tone="ok">Ended well</Badge> : <Badge tone="warn">Ended with an error (exit {r.exit_code})</Badge>;
}

/** What to do about a run that didn't end well: said under it, in the words of the fix. Nothing for one that did. */
function runNext(r: Run): string | null {
  if (!r.ended_at) return r.open ? null : 'The helper’s window was closed, or that computer slept, while it ran. Start the helper again: what was waiting for the agent is still waiting.';
  if (r.exit_code === null || r.exit_code === 0) return null;
  return `${r.tool === 'codex' ? 'Codex' : 'Claude Code'} stopped with an error. The helper’s window on that computer says why: most often it isn’t signed in there, or its folder has moved. Fix that and the next message starts it again.`;
}

/** Where a step of the setup stands, beside its name: done (with what shows it), or the one to do next. */
function StepState({ done, next, children }: { done: boolean; next: boolean; children?: string }) {
  if (done)
    return (
      <Badge tone="ok" icon="check">
        {children ?? 'Done'}
      </Badge>
    );
  return next ? <Badge tone="accent">Next</Badge> : null;
}

/** What a key's helper is told about one agent: the program that runs it, the folder it works in, whether it may edit. */
interface Place {
  tool: 'claude' | 'codex';
  folder: string;
  write: boolean;
  /** The name the Square has in that program's MCP settings, as typed here; empty: the one that computer's helper.json
   * already gives the agent, else `square` (QC5-2). */
  server: string;
}
/** An MCP server name as the helper takes it (helper.ps1 mcp_server). */
const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** The two programs the helper can start, each known by its name: an agent called that, or one an app of that name
 * signed in as (Agents › Sign-in for apps), is one it can start. Codex first: "Claude Code" never reads as Codex. */
const RUNNERS: [Place['tool'], RegExp][] = [
  ['codex', /\bcodex\b/i],
  ['claude', /\bclaude[ -]?code\b/i],
];
/** A full Windows path (C:\… or \\server\share\…), as the helper asks for. */
const FULL_PATH = /^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)/;

/** A text as PowerShell takes it between single quotes: each quote character it knows doubled. */
const psQuote = (s: string) => `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;

/** How often the helper's state is read again while this page shows. */
const HELPER_POLL_MS = 10_000;

export function DesktopHelperCard() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  // Read again while the page shows (QC1-7), and as soon as it is returned to: "Waiting for it to call in" ticks once the
  // helper calls in, and "Running now" ends with its run, without a reload.
  const q = useApi<Data>('/helpers', { pollMs: HELPER_POLL_MS });
  const reloadHelpers = q.reload;
  useEffect(() => {
    const back = () => {
      if (document.visibilityState === 'visible') reloadHelpers();
    };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [reloadHelpers]);
  const agents = useApi<{ principals: { id: string; name: string; kind: string; status: string }[] }>('/agents');
  // Which app signed in as which agent: how an agent under another name is known to run in Claude Code or Codex.
  const apps = useApi<{ grants: { principal_id: string; client_name: string }[] }>('/apps');
  const [name, setName] = useState('');
  // The agents the helper can't be known to start are left out, until the owner says one of them runs in a terminal.
  const [anyAgent, setAnyAgent] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  // The key just made, with the helper it was made for as the Square answered (QC4-3): shown at once, whether or not the
  // list read again after it has worked, and kept in that list until a read of it has it.
  const [made, setMade] = useState<{ helper: Helper; key: string; name: string } | null>(null);
  // The key the steps are shown for: the one just made, or one chosen under Helper keys ('new': the steps for a key not
  // made yet). Until either, a lone key whose helper hasn't started is carried on with; otherwise a new one.
  const [chosen, setChosen] = useState<string | null>(null);
  // Where each agent works, by agent: kept on this page only (the Square never stores a folder), until it is copied.
  const [places, setPlaces] = useState<Record<string, Partial<Place>>>({});
  const mine = (agents.data?.principals ?? []).filter((a) => a.kind === 'agent' && a.status === 'active');
  // The program that runs an agent on that computer, if it is one the helper starts (by its name, or its app's).
  const runnerOf = (a: { id: string; name: string }): Place['tool'] | null => {
    const names = [a.name, ...(apps.data?.grants ?? []).filter((g) => g.principal_id === a.id).map((g) => g.client_name)];
    return RUNNERS.find(([, re]) => names.some((n) => re.test(n)))?.[0] ?? null;
  };
  // Offered: the agents it can start. The rest are named with why they aren't, and offered only if the owner says one of
  // them runs in Claude Code or Codex under another name (a Square where none is recognised offers them all, as before).
  const startable = mine.filter((a) => runnerOf(a));
  const others = startable.length ? mine.filter((a) => !runnerOf(a)) : [];
  const offered = startable.length && !anyAgent ? startable : mine;
  // The line uses the address this browser reached the Square by: the one known to work from here. The helper signs in
  // with its key alone, so an address with a sign-in gate in front of it (the public one, on some Squares) can't be used.
  const here = window.location.origin;
  const elsewhere = q.data && q.data.public_url !== here ? q.data.public_url : null;
  // One line to paste; drawn a command to a row, so no word of it is broken or cut off.
  const commands = [`mkdir -Force $env:LOCALAPPDATA\\TensorSquare | Out-Null`, `iwr ${here}/helper.ps1 -OutFile $env:LOCALAPPDATA\\TensorSquare\\helper.ps1`, `powershell -NoProfile -ExecutionPolicy Bypass -File $env:LOCALAPPDATA\\TensorSquare\\helper.ps1`];
  const line = commands.join('; ');
  const copy = (text: string, what: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast('ok', `${what} copied.`),
      () => toast('err', 'Couldn’t copy: select it and copy it yourself.'),
    );
  // Three things, each said by what shows it, key by key: a key made (not revoked), its helper started (it called in, or
  // a run of its own is listed), a run of its own going now.
  const helpers = q.data ? (made && !q.data.helpers.some((h) => h.id === made.helper.id) ? [made.helper, ...q.data.helpers] : q.data.helpers) : [];
  const live = helpers.filter((h) => !h.revoked_at);
  const runs = q.data?.runs ?? [];
  const runsOf = (h: Helper) => runs.filter((r) => r.helper === h.id);
  const runningWith = (h: Helper) => [...new Set(runsOf(h).filter((r) => !r.ended_at && r.open).map((r) => r.agent))];
  const startedAt = (h: Helper) => h.last_seen_at ?? runsOf(h)[0]?.started_at ?? null;
  const running = runs.filter((r) => !r.ended_at && r.open);
  const anyStarted = live.some((h) => startedAt(h));
  const helperName = new Map(helpers.map((h) => [h.id, h.name]));
  const lone = live.length === 1 && !startedAt(live[0]!) ? live[0]!.id : null;
  // A lone key carried on with stays the one shown once its helper calls in, so its step is seen ticked, not folded away.
  useEffect(() => {
    if (chosen === null && lone) setChosen(lone);
  }, [chosen, lone]);
  const key =chosen === 'new' ? null : (live.find((h) => h.id === (chosen ?? lone)) ?? null);
  const keyStarted = key ? startedAt(key) : null;
  const keyRuns = key ? runsOf(key) : [];
  // The steps and their code show for a key being set up; folded while every key's helper has started and none is asked for.
  const folded = !key && anyStarted;

  // The settings file for the chosen key, built from its rows: this Square's address, and one block for each agent.
  // The tick to edit is given for the program shown beside it, and stored with it (QC4-2): what the apps say later (read
  // after the tick, an app signed in as it) never turns a tick given for Claude Code into one for Codex, where it also
  // allows commands. A tick stored without its program is never carried over to Codex.
  const placeOf = (a: { id: string; name: string }): Place => {
    const s = places[a.id];
    const tool = s?.tool ?? runnerOf(a) ?? 'claude';
    return { tool, folder: s?.folder ?? '', write: !!s?.write && (s.tool !== undefined || tool !== 'codex'), server: s?.server ?? '' };
  };
  // Which program runs each agent isn't known until the apps are read: the tick waits for that.
  const runnersKnown = !!apps.data || !!apps.error;
  const setPlace = (id: string, change: Partial<Place>) => setPlaces((p) => ({ ...p, [id]: { ...p[id], ...change } }));
  const rows = (key?.agents ?? []).map((a) => ({ a, p: placeOf(a) }));
  const missing = rows.filter(({ p }) => !FULL_PATH.test(p.folder.trim()));
  // A name for the Square in an agent's MCP settings that the helper would refuse.
  const badName = rows.filter(({ p }) => p.server.trim() && !MCP_NAME.test(p.server.trim()));
  // The MCP name of each agent (QC5-2): the one typed here; otherwise, in the line, the one the helper.json already on that
  // computer gives the agent (an installation that named the Square otherwise keeps working), else `square`, as the
  // setup steps add it. The file shown (and copied instead) can't know that computer's: it says the name typed, or square.
  const settingsWith = (unset: string | null) => ({
    square: here,
    poll_seconds: 5,
    agents: rows.map(({ a, p }) => ({ agent_id: a.id, mcp_server: p.server.trim() || unset, tool: p.tool, folder: p.folder.trim(), write: p.write, minutes: 15, per_hour: 4 })),
  });
  const settingsFile = JSON.stringify(settingsWith('square'), null, 2);
  // The line: an agent left without a name here is written `"mcp_server":null` beside its id, then given the name its
  // entry in the old helper.json has (only a name the helper takes, for an id it takes), and any still unnamed `square`.
  const helperDir = '$env:LOCALAPPDATA\\TensorSquare';
  const settingsLine =
    `mkdir -Force ${helperDir} | Out-Null; $f = "${helperDir}\\helper.json"; $t = ${psQuote(JSON.stringify(settingsWith(null)))}; ` +
    `if (Test-Path -LiteralPath $f) { try { foreach ($a in (Get-Content -Raw -Encoding UTF8 -LiteralPath $f | ConvertFrom-Json).agents) { ` +
    `if ($a.agent_id -cmatch '^prn_[A-Za-z0-9_-]{4,64}$' -and $a.mcp_server -is [string] -and $a.mcp_server -cmatch '^[A-Za-z0-9_-]{1,64}$') { ` +
    `$t = $t.Replace('"agent_id":"' + $a.agent_id + '","mcp_server":null', '"agent_id":"' + $a.agent_id + '","mcp_server":"' + $a.mcp_server + '"') } } } catch {} }; ` +
    `$t = $t.Replace('"mcp_server":null', '"mcp_server":"square"'); Set-Content -Encoding UTF8 -LiteralPath $f -Value $t`;
  const show = (id: string | 'new') => {
    setChosen(id);
    focusWhenDrawn('helper-steps-for');
  };
  const phone = useMedia(PHONE_QUERY);
  const sideFirst = phone && live.length > 0;
  // Helper keys and Recent runs: beside the steps on wide screens; on a phone, once a key exists, before them (what is
  // there comes first, and setting up another computer follows it).
  const side = () => (
          <div className="helper-side">
            <h3 className="helper-list-h">Helper keys</h3>
            {helpers.length === 0 ? <p className="muted small">None yet. Each key you make is listed here, with how far its own helper has got.</p> : null}
            {helpers.map((h) => {
              const now = runningWith(h);
              const at = startedAt(h);
              const n = runsOf(h).length;
              return (
                <div className={key?.id === h.id ? 'helper-key-row helper-key-shown' : 'helper-key-row'} key={h.id} id={`helper-key-${h.id}`}>
                  <div className="helper-key-text">
                    <span className="helper-key-name">
                      {h.name} <span className="muted">· starts {h.agents.map((a) => a.name).join(', ')}</span>
                    </span>
                    <span className="helper-key-state small">
                      {h.revoked_at ? (
                        <Badge tone="neutral">Revoked</Badge>
                      ) : now.length ? (
                        <>
                          <Badge tone="info">Running</Badge> <span className="muted">its helper is running {now.join(', ')} now</span>
                        </>
                      ) : at ? (
                        <>
                          <Badge tone="ok">Started</Badge>{' '}
                          <span className="muted">
                            {h.last_seen_at ? (
                              <>
                                its helper last called in <Time value={h.last_seen_at} />
                              </>
                            ) : (
                              <>
                                its helper last started an agent <Time value={at} />
                              </>
                            )}
                            {n ? ` · ${n} run${n === 1 ? '' : 's'}` : ''}
                          </span>
                        </>
                      ) : (
                        <>
                          <Badge>Key made</Badge> <span className="muted">its helper hasn’t called in yet: steps 2 and 3</span>
                        </>
                      )}
                    </span>
                  </div>
                  {!h.revoked_at ? (
                    <>
                    <span className="helper-key-acts">
                      {key?.id === h.id ? (
                        // A pair that reads as the switch it is: Show steps, then Hide steps, on the same button.
                        <Button size="sm" variant="ghost" aria-expanded={true} aria-controls="helper-steps-for" aria-label={`Hide steps for ${h.name}`} onClick={() => setChosen('new')}>
                          Hide steps
                        </Button>
                      ) : (
                        <Button size="sm" variant={at ? 'ghost' : 'secondary'} aria-expanded={false} aria-controls="helper-steps-for" aria-label={`${at ? 'Show steps' : 'Continue setup'} for ${h.name}`} onClick={() => show(h.id)}>
                          {at ? 'Show steps' : 'Continue setup'}
                        </Button>
                      )}
                    </span>
                    {/* Revoke is on a line of its own, under the key's name at the row's start: never beside Show steps,
                        where a thumb meant for one could land on the other. */}
                    <span className="helper-key-revoke">
                      <Button
                        size="sm"
                        variant="danger"
                        busy={busy === h.id}
                        aria-label={`Revoke ${h.name}’s helper key`}
                        onClick={() =>
                          void run(
                            h.id,
                            async () => {
                              await api.del(`/helpers/${h.id}`);
                              if (key?.id === h.id) setChosen('new');
                              if (made?.helper.id === h.id) setMade(null);
                              q.reload();
                              // Its row stays, now saying Revoked: focus goes to it (the button is gone).
                              focusResult(`helper-key-${h.id}`);
                            },
                            `${h.name}’s helper key is revoked: its helper can’t start anything now.`,
                          )
                        }
                      >
                        Revoke
                      </Button>
                    </span>
                    </>
                  ) : null}
                </div>
              );
            })}
            <h3 className="helper-list-h">Recent runs</h3>
            {runs.length ? (
              <ul className="plain-list small helper-runs">
                {runs.slice(0, 10).map((r, i) => {
                  const next = runNext(r);
                  return (
                    <li key={i}>
                      <span>
                        {r.agent}{' '}
                        <span className="muted">
                          · {r.helper && helperName.get(r.helper) ? `${helperName.get(r.helper)} · ` : ''}started <Time value={r.started_at} />
                        </span>
                      </span>
                      <RunState r={r} />
                      {next ? (
                        <span className="helper-run-next">
                          <Icon name="info" size={13} /> {next}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="muted small">None yet. Each time the helper starts an agent, the run is listed here with how it ended.</p>
            )}
          </div>
  );
  return (
    <section className="card helper" id="desktop-helper">
      <div className="card-head">
        <h2>
          <Icon name="command" /> Desktop helper
        </h2>
        {!q.data ? null : running.length ? (
          <Badge tone="info">Running {[...new Set(running.map((r) => r.agent))].join(', ')} now</Badge>
        ) : anyStarted ? (
          <Badge tone="ok">Set up</Badge>
        ) : live.length ? (
          <Badge tone="warn">Key made, not started yet</Badge>
        ) : (
          <Badge>Not set up</Badge>
        )}
      </div>
      <p className="helper-lead">Starts Claude Code or Codex on your own Windows computer when a message is waiting for it, so you don’t have to.</p>
      <ul className="helper-facts small">
        <li>It runs while its PowerShell window is open, one run per agent at a time.</li>
        <li>It works in the folder you choose, read-only unless you allow more.</li>
        <li>It only ever calls your Square, and hears counts, never messages.</li>
        <li>{TERMINAL_AGENTS_SAY}</li>
      </ul>
      {q.error && !q.data ? <ErrorBox error={q.error} onRetry={q.reload} what="the desktop helper’s keys and runs" /> : null}
      {/* A read again that failed: what shows is the last one that worked, and says so. */}
      {q.error && q.data ? (
        <p className="small muted helper-stale" role="status">
          Couldn’t check the helper just now: what shows may be out of date.{' '}
          <Button size="sm" variant="ghost" onClick={q.reload}>
            Try again
          </Button>
        </p>
      ) : null}
      {!q.data ? (
        q.error ? null : <Skeleton lines={2} />
      ) : (
        <div className="helper-cols">
          {sideFirst ? side() : null}
          <div className="helper-steps">
            {/* Whose steps these are: said above them, and where focus goes when a key's steps are asked for. */}
            <p className="helper-for" id="helper-steps-for">
              {key ? (
                <>
                  <span>
                    Setting up <strong>{key.name}</strong>
                    <span className="muted"> · it may start {key.agents.map((a) => a.name).join(', ')}</span>
                  </span>
                  <Button size="sm" variant="ghost" icon="plus" onClick={() => show('new')}>
                    Make another key
                  </Button>
                </>
              ) : live.length ? (
                <span>
                  <strong>Set up another computer</strong>
                  <span className="muted"> · a key of its own, so each can be revoked alone. The keys you have, and each one’s steps, are under Helper keys.</span>
                </span>
              ) : (
                <span>
                  <strong>Three steps</strong>
                  <span className="muted"> · about five minutes, on the computer where Claude Code or Codex is installed.</span>
                </span>
              )}
            </p>
            <ol className="setup-steps">
              <li>
                {/* A step's name alone is its heading; where it stands is beside it. */}
                <div className="h-row">
                  <h3>Make a helper key</h3>
                  <StepState done={!!key} next={!key}>{key ? `Key made for ${key.name}` : undefined}</StepState>
                </div>
                {key ? (
                  made?.helper.id === key.id ? (
                    <div className="callout tone-ok helper-made" id="helper-key">
                      <Icon name="key" />
                      <div className="callout-body secret-once">
                        <div className="callout-title" role="status">
                          Helper key made for {made.name}: copy it now, it is shown once
                        </div>
                        <div className="small">Nothing runs yet. The helper asks for this key the first time you start it (step 3). Never paste it into a chat.</div>
                        <code>{made.key}</code>
                        <div>
                          <Button size="sm" icon="copy" id="helper-key-copy" onClick={() => void copy(made.key, `${made.name}’s helper key`)}>
                            Copy key
                          </Button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <p className="small muted">Its key was shown once, when you made it. If it is lost, revoke {key.name} under Helper keys and make a new key.</p>
                  )
                ) : (
                  <>
                    <fieldset className="radio-choices helper-agents" aria-describedby="helper-agents-says">
                      <legend>The agents it may start</legend>
                      {/* An agent is who it is in your Square; the helper starts the program that runs it on that computer. */}
                      <p className="small muted helper-agents-says" id="helper-agents-says">
                        The helper starts a program on that computer, Claude Code or Codex, signed in to your Square as the agent: only an agent that runs in one of those two can be started.
                      </p>
                      <div className="checks">
                        {offered.map((a) => (
                          <label key={a.id}>
                            <input type="checkbox" checked={picked.includes(a.id)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, a.id] : p.filter((x) => x !== a.id)))} /> {a.name}
                          </label>
                        ))}
                      </div>
                      {others.length && !anyAgent ? (
                        <p className="small muted helper-others">
                          Not offered: {others.map((a) => a.name).join(', ')}. {others.length === 1 ? 'It runs in its own app' : 'They run in their own apps'}, which the helper can’t start.{' '}
                          <button type="button" className="helper-others-all" onClick={() => setAnyAgent(true)}>
                            One of them runs in a terminal: offer them too
                          </button>
                        </p>
                      ) : null}
                    </fieldset>
                    <div className="composer-row">
                      <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} aria-label="Helper name" placeholder="Its name, like My PC" />
                      <Button
                        variant="primary"
                        icon="key"
                        disabled={!picked.length}
                        aria-describedby={!picked.length ? 'helper-make-hint' : undefined}
                        busy={busy === 'make'}
                        onClick={() =>
                          void run('make', async () => {
                            const called = name.trim() || 'My PC';
                            const out = await api.post<{ key: string; helper: Helper }>('/helpers', { name: called, agent_ids: picked });
                            setMade({ helper: out.helper, key: out.key, name: called });
                            // The steps are now this key's own.
                            setChosen(out.helper.id);
                            setPicked([]);
                            setName('');
                            q.reload();
                            // The key is shown once: it is brought to the middle of the screen, and focus goes to its
                            // Copy key button (the one thing to press next, with its ring showing).
                            focusWhenDrawn('helper-key-copy', (el) => {
                              document.getElementById('helper-key')?.scrollIntoView({ block: 'center' });
                              markFocus(el);
                            });
                          })
                        }
                      >
                        Make a helper key
                      </Button>
                    </div>
                    <p className="field-hint helper-hint" id="helper-make-hint">
                      {picked.length ? 'Making a key asks you to confirm it’s you. The next two steps are then shown for it.' : 'Tick at least one agent first. Making a key asks you to confirm it’s you.'}
                    </p>
                  </>
                )}
              </li>
              <li>
                <div className="h-row">
                  <h3>Say where each agent works</h3>
                  <StepState done={!!keyStarted} next={!!key && !keyStarted} />
                </div>
                {!key ? (
                  <p className="small muted">{folded ? 'Shown for the key you make: a folder for each agent it may start.' : 'Once the key is made: a folder for each agent it may start. The page writes the helper’s settings for you, so there is no file to edit by hand.'}</p>
                ) : (
                  <>
                    <p className="small muted">The folder each agent works in on that computer. They stay on this page and that computer: your Square never stores them.</p>
                    <ul className="helper-places">
                      {rows.map(({ a, p }) => {
                        const wrong = p.folder.trim() && !FULL_PATH.test(p.folder.trim());
                        return (
                          <li key={a.id}>
                            <span className="helper-place-name">{a.name}</span>
                            {/* The program that runs it there, named for what it does: the agent is started with it. */}
                            <label className="helper-place-tool">
                              <span className="helper-place-label">
                                Started with<span className="sr-only"> ({a.name})</span>
                              </span>
                              {/* Switching to Codex clears the tick: for Codex it also allows commands, so it is given again knowing that. */}
                              <select value={p.tool} onChange={(e) => setPlace(a.id, e.target.value === 'codex' && p.tool !== 'codex' ? { tool: 'codex', write: false } : { tool: e.target.value as Place['tool'] })}>
                                <option value="claude">Claude Code</option>
                                <option value="codex">Codex</option>
                              </select>
                            </label>
                            <label className="helper-place-folder">
                              <span className="sr-only">Folder for {a.name}</span>
                              <input
                                value={p.folder}
                                maxLength={240}
                                spellCheck={false}
                                aria-invalid={wrong ? true : undefined}
                                aria-describedby={wrong ? `helper-folder-${a.id}` : undefined}
                                onChange={(e) => setPlace(a.id, { folder: e.target.value })}
                                placeholder="C:\Users\you\projects\website"
                              />
                            </label>
                            {/* Codex edits files (and reads them) by running commands: the tick that lets it edit also lets it run
                                commands there, unasked (helper.ps1: workspace-write, its command tool kept), and says so. */}
                            <label className="helper-place-write">
                              <input
                                type="checkbox"
                                checked={p.write}
                                disabled={!runnersKnown && !p.write}
                                aria-describedby={p.tool === 'codex' ? `helper-codex-${a.id}` : undefined}
                                onChange={(e) => setPlace(a.id, { tool: p.tool, write: e.target.checked })}
                              />{' '}
                              {p.tool === 'codex' ? 'may edit files and run commands there' : 'may edit files there'}
                            </label>
                            {p.tool === 'codex' ? (
                              <p className="small muted helper-place-note" id={`helper-codex-${a.id}`}>
                                {p.write
                                  ? 'Codex edits files by running commands, so it may also run commands there, without asking you.'
                                  : 'Codex reads files by running commands, so without this it reads none there and runs no commands: it has only your Square’s tools.'}
                              </p>
                            ) : null}
                            {wrong ? (
                              <p className="field-error helper-place-wrong" id={`helper-folder-${a.id}`} role="alert">
                                <Icon name="alert" size={13} /> Give the folder’s full path, starting with its drive, like C:\Users\you\projects\website.
                              </p>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                    {/* The name the Square has in each program's MCP settings (QC5-2): square unless it was added otherwise,
                        and then kept from the settings already on that computer, or given here. */}
                    <details className="helper-more">
                      <summary>
                        <Icon name="chevron" size={13} className="nav-caret" />
                        If you added your Square to Claude Code or Codex under another name
                      </summary>
                      <p className="small muted">
                        The setup steps add your Square as <code>square</code> (<code>claude mcp list</code> or <code>codex mcp list</code> on that computer shows the name). Left empty, the line keeps the name that
                        computer’s helper settings already give the agent, or uses <code>square</code>.
                      </p>
                      <ul className="helper-places">
                        {rows.map(({ a, p }) => {
                          const wrongName = p.server.trim() && !MCP_NAME.test(p.server.trim());
                          return (
                            <li key={a.id}>
                              <span className="helper-place-name">{a.name}</span>
                              <span className="helper-place-label">{p.tool === 'codex' ? 'Codex' : 'Claude Code'}</span>
                              <label className="helper-place-folder">
                                <span className="sr-only">
                                  Your Square’s name in {p.tool === 'codex' ? 'Codex' : 'Claude Code'}’s MCP settings, for {a.name}
                                </span>
                                <input
                                  value={p.server}
                                  maxLength={64}
                                  spellCheck={false}
                                  aria-invalid={wrongName ? true : undefined}
                                  aria-describedby={wrongName ? `helper-server-${a.id}` : undefined}
                                  onChange={(e) => setPlace(a.id, { server: e.target.value })}
                                  placeholder="square"
                                />
                              </label>
                              {wrongName ? (
                                <p className="field-error helper-place-wrong" id={`helper-server-${a.id}`} role="alert">
                                  <Icon name="alert" size={13} /> Letters, digits, - and _ only, as the name shows in its MCP settings.
                                </p>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    </details>
                    <div className="composer-row helper-copy">
                      <Button size="sm" variant={keyStarted ? 'secondary' : 'primary'} icon="copy" disabled={missing.length > 0 || badName.length > 0} aria-describedby="helper-settings-says" onClick={() => void copy(settingsLine, `${key.name}’s settings line`)}>
                        Copy my settings line
                      </Button>
                      <span className="small muted" id="helper-settings-says">
                        {missing.length ? (
                          `Give ${missing.length === rows.length ? (rows.length === 1 ? 'the agent' : 'each agent') : missing.map(({ a }) => a.name).join(' and ')} a folder first.`
                        ) : badName.length ? (
                          `Fix the MCP name for ${badName.map(({ a }) => a.name).join(' and ')} first.`
                        ) : (
                          <>
                            On that computer, open PowerShell (press the Windows key, type <strong>PowerShell</strong>, press Enter) and paste it. It saves these settings where the helper reads them.
                          </>
                        )}
                      </span>
                    </div>
                    <details className="helper-more">
                      <summary>
                        <Icon name="chevron" size={13} className="nav-caret" />
                        See the settings file it saves
                      </summary>
                      <p className="small muted">
                        The line saves this as <code>helper.json</code> beside the helper (in <code>%LOCALAPPDATA%\TensorSquare</code>). <code>minutes</code> is how long one run may last, <code>per_hour</code> how many it may
                        start in an hour; <code>mcp_server</code> is the name your Square has in that program’s MCP settings (<code>square</code>, as the setup steps add it, unless you gave another above). Copied as
                        a file, it says that name; the line instead keeps a name the settings already on that computer give.
                      </p>
                      <pre className="cmd helper-json" tabIndex={0} role="region" aria-label={`The settings file for ${key.name}`}>
                        {settingsFile}
                      </pre>
                      <Button size="sm" icon="copy" disabled={missing.length > 0 || badName.length > 0} onClick={() => void copy(settingsFile, 'The settings file')}>
                        Copy the file instead
                      </Button>
                    </details>
                  </>
                )}
              </li>
              <li>
                <div className="h-row">
                  <h3>Start it on that computer</h3>
                  {key ? keyStarted ? <StepState done next={false}>{runningWith(key).length ? `Running ${runningWith(key).join(', ')} now` : 'Started'}</StepState> : <Badge>Waiting for it to call in</Badge> : null}
                </div>
                {!key ? (
                  <p className="small muted">{folded ? 'Shown for the key you make: one line to paste into PowerShell.' : 'One line to paste into PowerShell there. It asks for the key once, then runs while its window stays open.'}</p>
                ) : (
                  <>
                    <p className="small muted">
                      {keyStarted ? (
                        <>
                          {key.name}’s helper {key.last_seen_at ? <>last called in <Time value={key.last_seen_at} /></> : <>has started agents</>}
                          {keyRuns.length ? `, and has started an agent ${keyRuns.length === 1 ? 'once' : `${keyRuns.length} times`}` : ''}. To start it again after closing its window, paste the same line.
                        </>
                      ) : (
                        'In the same PowerShell window, paste this line. The first time, it asks for the key from step 1; then it runs while the window stays open. This step is ticked here once it calls in.'
                      )}
                    </p>
                    {/* The whole line, a command to a row: wrapped at its spaces, never cut off; a word is kept whole where it
                        fits (a flag isn't split after its hyphen), and one longer than the row breaks after a slash. */}
                    <pre className="cmd helper-cmd">
                      {commands.map((c, i) => (
                        <span key={i}>
                          {c.split(' ').map((word, j, words) => (
                            <Fragment key={j}>
                              {j ? ' ' : null}
                              <span className="helper-cmd-word">
                                {word.split(/(?<=[\\/])/).map((part, k) => (
                                  <Fragment key={k}>
                                    {k ? <wbr /> : null}
                                    {part}
                                  </Fragment>
                                ))}
                                {j === words.length - 1 && i < commands.length - 1 ? ';' : ''}
                              </span>
                            </Fragment>
                          ))}
                        </span>
                      ))}
                    </pre>
                    <div className="composer-row helper-copy">
                      <Button size="sm" icon="copy" onClick={() => void copy(line, 'Start line')}>
                        Copy start line
                      </Button>
                      <span className="small muted">
                        Paste it as one line. It uses the address you have open now, <code>{here}</code>.
                      </span>
                    </div>
                    <details className="helper-more">
                      <summary>
                        <Icon name="chevron" size={13} className="nav-caret" />
                        If your Square has a sign-in page in front of it
                      </summary>
                      <p className="small muted">
                        The helper signs in with its key alone, so it can’t get past a sign-in page put in front of your Square (an access gate)
                        {elsewhere ? (
                          <>
                            , as its public address (<code>{elsewhere}</code>) may have
                          </>
                        ) : null}
                        . Open your Square by an address that reaches it directly and copy both lines there: they carry that address.
                      </p>
                    </details>
                  </>
                )}
              </li>
            </ol>
          </div>
          {sideFirst ? null : side()}
        </div>
      )}
    </section>
  );
}
