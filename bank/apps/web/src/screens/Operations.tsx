import { Fragment, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Markdown } from '../components/Markdown';
import { Icon } from '../components/Icon';
import { Badge, Button, Empty, ErrorBox, GroupedTabs, Skeleton, Time, useToast } from '../components/ui';
import { OPS_GROUPS, OPS_TABS, REVEAL_TOP, opsGroupOf, reveal, type OpsTab } from '../destinations';
import { api } from '../api';
import { bytes, plural, shortId } from '../format';
import { PHONE_QUERY, useApi, useMedia } from '../hooks';
import { Link, navigate, useLocation, withQuery } from '../router';
import type { AuditEvent, OpsCheck, PlaybookInfo, Submission, SystemInfo, WorkItem } from '../types';
import { GraphHealth } from './GraphHealth';
import { describeEvent } from './Overview';
import { Restore } from './Restore';
import { SQUARE, SquareRestoreNote } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)
import { Retention } from './Retention';
import { Workers } from './Workers';
import { Yield } from './Yield';
import { ModelLab } from './ModelLab';
import { Schedules } from './Schedules';
import { Handoffs } from './Handoffs';
import { Jobs } from './Jobs';

type Tab = OpsTab;

// The few words under each tab's name say what it is for; its tooltip says what you find and do there (shown above the
// panel once the tab is open, so the open tab has none).
const TAB_GROUPS = OPS_GROUPS.map((g) => ({ ...g, tabs: g.tabs.map((t) => ({ ...t, tip: t.detail })) }));

/** Arrow keys, Home and End across a row of tabs (each row its own tab list): the tab reached opens and takes focus. */
function rowKeys<T>(items: T[], at: number, open: (t: T) => void, focus: (t: T) => void) {
  return (e: KeyboardEvent) => {
    const n = items.length;
    const to =
      e.key === 'ArrowRight' ? (at + 1) % n : e.key === 'ArrowLeft' ? (at - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    open(items[to]!);
    focus(items[to]!);
  };
}

/**
 * Operations on a phone, in two short rows that say where you are and what is around it: the five groups, the open one
 * marked (choosing another opens its first tab, as the sidebar's group links do); then the open group's own tabs, every
 * one in full view, never faded or scrolled away. The open tab's few words follow, with All tabs beside them: every group
 * with its tabs and their few words in one view, so what Quality or Health holds is a look away, and any tab one choice.
 * A screen reader hears each group's tabs as its description ("Workers, Schedules, Jobs") and each tab's few words as
 * its own.
 */
function PhoneOpsNav({ tab, onChange }: { tab: Tab; onChange: (t: Tab) => void }) {
  const group = opsGroupOf(tab);
  const info = OPS_TABS.find((t) => t.id === tab)!;
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const focus = (id: string) => window.setTimeout(() => refs.current.get(id)?.focus(), 0);
  const [all, setAll] = useState(false);
  const allBtn = useRef<HTMLButtonElement>(null);
  // Choosing in All tabs opens the tab and folds the view; focus goes to the tab in the row above.
  const pick = (t: Tab) => {
    setAll(false);
    onChange(t);
    focus(t);
  };
  return (
    <nav
      className="ops-pick"
      aria-label="Operations sections"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !all) return;
        setAll(false);
        allBtn.current?.focus();
      }}
    >
      <div className="ops-pick-groups" role="tablist" aria-label="Operations groups">
        {OPS_GROUPS.map((g, i) => {
          const on = g.id === group.id;
          return (
            <button
              key={g.id}
              ref={(el) => {
                if (el) refs.current.set(`g:${g.id}`, el);
                else refs.current.delete(`g:${g.id}`);
              }}
              type="button"
              role="tab"
              id={`ops-grouptab-${g.id}`}
              aria-selected={on}
              aria-controls="ops-pick-tabs"
              aria-describedby={`ops-has-${g.id}`}
              tabIndex={on ? 0 : -1}
              className={on ? 'ops-pick-group on' : 'ops-pick-group'}
              onClick={() => !on && onChange(g.tabs[0]!.id)}
              onKeyDown={rowKeys(OPS_GROUPS, i, (x) => onChange(x.tabs[0]!.id), (x) => focus(`g:${x.id}`))}
            >
              {g.label}
            </button>
          );
        })}
      </div>
      <div className="ops-pick-tabs" role="tablist" id="ops-pick-tabs" aria-labelledby={`ops-grouptab-${group.id}`}>
        {group.tabs.map((t, i) => {
          const on = t.id === tab;
          return (
            <button
              key={t.id}
              ref={(el) => {
                if (el) refs.current.set(t.id, el);
                else refs.current.delete(t.id);
              }}
              type="button"
              role="tab"
              id={`ops-tab-${t.id}`}
              aria-selected={on}
              aria-controls="ops-panel"
              aria-describedby={`ops-short-${t.id}`}
              tabIndex={on ? 0 : -1}
              className={on ? 'ops-pick-tab on' : 'ops-pick-tab'}
              onClick={() => onChange(t.id)}
              onKeyDown={rowKeys(group.tabs, i, (x) => onChange(x.id), (x) => focus(x.id))}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      <div className="ops-pick-foot">
        {/* The open tab's few words, under its row (the tab is described by them). */}
        <p className="ops-now" aria-hidden="true">
          {info.short}
        </p>
        <button ref={allBtn} type="button" className="ops-all-btn" aria-expanded={all ? 'true' : 'false'} aria-controls="ops-all" onClick={() => setAll(!all)}>
          All {OPS_TABS.length} tabs
          <Icon name="chevron" size={13} className={all ? 'nav-caret open' : 'nav-caret'} />
        </button>
      </div>
      {all ? (
        <div className="ops-all" id="ops-all">
          {OPS_GROUPS.map((g) => (
            <div key={g.id}>
              <p className="ops-all-group-name" id={`ops-all-${g.id}`}>
                {g.label}
              </p>
              <ul aria-labelledby={`ops-all-${g.id}`}>
                {g.tabs.map((t) => (
                  <li key={t.id}>
                    <button type="button" className="ops-all-tab" aria-current={t.id === tab ? 'page' : undefined} onClick={() => pick(t.id)}>
                      <span className="ops-all-tab-name">{t.label}</span>
                      <span className="ops-all-tab-short">{t.short}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <div id="ops-all" hidden />
      )}
      {/* Heard, not seen: what each group holds, and each tab's few words (the open tab's are shown under the rows). */}
      <div hidden>
        {OPS_GROUPS.map((g) => (
          <span key={g.id} id={`ops-has-${g.id}`}>
            {g.tabs.map((t) => t.label).join(', ')}
          </span>
        ))}
        {group.tabs.map((t) => (
          <span key={t.id} id={`ops-short-${t.id}`}>
            {t.short}
          </span>
        ))}
      </div>
    </nav>
  );
}

export function Operations() {
  const loc = useLocation();
  const raw = loc.query.get('tab');
  const info = OPS_TABS.find((t) => t.id === raw) ?? OPS_TABS[0]!;
  const tab: Tab = info.id;
  const group = opsGroupOf(tab);
  // Wide screens list every group with its tabs, each described, down the side of the panel; a phone has the two short
  // rows above (PhoneOpsNav), then the open tab's few words.
  const phone = useMedia(PHONE_QUERY);
  const choose = (t: Tab) => navigate(withQuery(loc, { tab: t }), { replace: true });
  const layout = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // A tab chosen further down the page opens with its panel in view, under the bar that names it (App.tsx, PlaceBar).
    const main = document.getElementById('main');
    const lay = layout.current;
    if (!main || !lay) return;
    const above = lay.getBoundingClientRect().top - main.getBoundingClientRect().top;
    if (above < 0) main.scrollTop += above - REVEAL_TOP;
  }, [tab]);
  return (
    <div className="page ops-page">
      <header className="page-head">
        <div>
          {/* Says where you are, by the same path as the palette, the top bar and Today: "Operations › Automation › Workers"
              (the separators are drawn; screen readers hear "Operations: Automation: Workers"). A place chosen in the
              palette lands here (destinations.ts, land). */}
          <h1 className="crumbs">
            <span className="crumb crumb-up">
              Operations<span className="sr-only">: </span>
            </span>
            <span className="crumb crumb-up crumb-group">
              {group.label}
              <span className="sr-only">: </span>
            </span>
            <span className="crumb">{info.label}</span>
          </h1>
          {/* On a phone the five groups are named right under it, in the row that chooses them. */}
          <p className="muted">
            {phone
              ? 'Everything that runs behind the scenes, in five groups.'
              : `Everything that runs behind the scenes, in five groups: ${OPS_GROUPS.map((g) => g.label).join(', ').replace(/, ([^,]*)$/, ' and $1')}.`}
          </p>
        </div>
      </header>
      <div className="ops-layout" ref={layout}>
      {phone ? (
        <PhoneOpsNav tab={tab} onChange={choose} />
      ) : (
        <nav className="ops-nav" aria-label="Operations sections">
          <GroupedTabs<Tab> label="Operations sections" idPrefix="ops" id="ops-tab-groups" className="ops-tabs" groups={TAB_GROUPS} value={tab} onChange={choose} />
        </nav>
      )}
      <div className="tab-panel" role="tabpanel" id="ops-panel" aria-labelledby={`ops-tab-${tab}`}>
        <div className="tab-intro">
          <p className="tab-intro-desc">{info.detail}</p>
          {info.sections?.length ? (
            <p className="tab-intro-jump">
              <span className="tab-intro-key">Jump to:</span>
              {info.sections.map(([label, heading, query], i) => (
                <Fragment key={heading}>
                  {i ? (
                    <span className="jump-sep" aria-hidden="true">
                      ·
                    </span>
                  ) : null}
                  {/* A card under one of the tab's own tabs opens that tab first (the shell then shows the card). */}
                  <button type="button" className="jump" onClick={() => (query ? navigate(withQuery(loc, { ...query, show: heading }), { replace: true }) : reveal(heading))}>
                    <span className="jump-text">{label}</span>
                    <Icon name="arrow-down" size={12} />
                  </button>
                </Fragment>
              ))}
              {info.elsewhere?.map(([label, other, heading]) => (
                <Fragment key={heading}>
                  <span className="jump-sep" aria-hidden="true">
                    ·
                  </span>
                  {/* One link, one underline: the card and the tab it is on. */}
                  <Link className="jump jump-away" to={withQuery(loc, { tab: other, show: heading })}>
                    <span className="jump-text">
                      {label} <span className="jump-where">in {OPS_TABS.find((t) => t.id === other)!.label}</span>
                    </span>
                    <Icon name="arrow-right" size={12} />
                  </Link>
                </Fragment>
              ))}
            </p>
          ) : null}
        </div>
        {tab === 'queue' || tab === 'submissions' ? <Work tab={tab} /> : null}
        {tab === 'yield' ? <Yield /> : null}
        {tab === 'lab' ? <ModelLab /> : null}
        {tab === 'workers' ? <Workers /> : null}
        {tab === 'schedules' ? <Schedules /> : null}
        {tab === 'jobs' ? <Jobs /> : null}
        {tab === 'handoffs' ? <Handoffs /> : null}
        {tab === 'activity' ? <Activity /> : null}
        {tab === 'playbooks' ? <Playbooks /> : null}
        {tab === 'retention' ? <Retention /> : null}
        {tab === 'graph' ? <GraphHealth /> : null}
        {tab === 'system' ? <System /> : null}
        {tab === 'restore' ? (
          <>
            <BackupsCard />
            {SQUARE ? <SquareRestoreNote /> : <Restore />} {/* TensorSquare fork (docs/fork-ledger.md) */}
          </>
        ) : null}
      </div>
      </div>
    </div>
  );
}

interface HeldItem {
  id: string;
  task: string;
  created_at: string;
  held_until: string;
  hold_reason: string | null;
  hold_count: number;
  held_by_name: string | null;
  waits_for_owner: boolean;
  active: boolean;
}

/** Items a worker set aside (it couldn't do them properly), with why; Return to queue puts one back. */
function HeldWork({ held, onChanged }: { held: HeldItem[]; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const shown = held.filter((h) => h.active);
  if (!shown.length) return null;
  const back = async (id: string) => {
    setBusy(id);
    try {
      await api.post(`/work/${encodeURIComponent(id)}/return`, {});
      toast('ok', 'Back in the queue.');
      onChanged();
    } catch (e) {
      toast('err', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="card held-work">
      <div className="card-head">
        <h2>Set aside by workers</h2>
        <Badge tone="warn">{shown.length}</Badge>
      </div>
      <p className="muted small">A worker couldn't do these properly and set them aside, so the rest of the queue keeps moving. Each comes back on its own after a day; set aside three times, it waits for you.</p>
      <ul className="plain-list">
        {shown.map((h) => (
          <li key={h.id} className="held-row">
            <div className="row-gap">
              <code title={h.id}>{shortId(h.id)}</code>
              <span>{h.task}</span>
              {h.waits_for_owner ? <Badge tone="err">waits for you</Badge> : <span className="muted small">back <Time value={h.held_until} /></span>}
              <span className="muted small">{h.held_by_name ?? 'a worker'} · {h.hold_count}x</span>
              <span className="grow" />
              <Button size="sm" variant="ghost" icon="refresh" busy={busy === h.id} onClick={() => void back(h.id)}>
                Return to queue
              </Button>
            </div>
            {h.hold_reason ? <div className="small">Why: {h.hold_reason}</div> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Work({ tab }: { tab: 'queue' | 'submissions' }) {
  const q = useApi<{ items: WorkItem[]; submissions: Submission[]; held?: HeldItem[] }>('/work');
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={6} height={28} />;
  if (tab === 'queue') {
    if (!q.data.items.length) {
      return <Empty icon="queue" title="No AI work yet">Work items appear when TensorBank queues something for ChatGPT, e.g. <code>tensorbank fixtures:seed</code>.</Empty>;
    }
    return (
      <>
      <HeldWork held={q.data.held ?? []} onChanged={q.reload} />
      <table className="table">
        <thead>
          <tr>
            <th>Item</th>
            <th>Task</th>
            <th>Status</th>
            <th className="num">Records</th>
            <th className="num">Rejected</th>
            <th>Queued</th>
            <th>Result</th>
          </tr>
        </thead>
        <tbody>
          {q.data.items.map((w) => (
            <tr key={w.id}>
              <td>
                <code title={w.id}>{shortId(w.id)}</code> {w.is_fixture ? <Badge tone="info">fixture</Badge> : null}
              </td>
              <td>{w.task}</td>
              <td>
                <Badge tone={w.status === 'done' ? 'ok' : w.status === 'pending' ? 'warn' : 'neutral'}>{w.status}</Badge>
              </td>
              <td className="num">{w.input_count}</td>
              <td className={w.rejected_submissions ? 'num warn' : 'num'}>{w.rejected_submissions}</td>
              <td>
                <Time value={w.created_at} />
              </td>
              <td className="ellipsis-cell">
                {w.result_record_id ? <Link to={`/library?r=${encodeURIComponent(w.result_record_id)}`}>{w.result_title ?? shortId(w.result_record_id)}</Link> : <span className="muted">—</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </>
    );
  }
  if (!q.data.submissions.length) return <Empty icon="sparkles" title="No submissions yet">Results ChatGPT sends with tensorbank_submit_result show up here, including rejected ones and why.</Empty>;
  return (
    <ul className="subs">
      {q.data.submissions.map((s) => (
        <li key={s.id} className="card sub">
          <div className="sub-head">
            <Badge tone={s.outcome === 'accepted' ? 'ok' : s.outcome === 'rejected' ? 'err' : 'neutral'}>{s.outcome}</Badge>
            <span>
              <strong>{s.principal_name}</strong> · work item <code>{shortId(s.work_item_id)}</code>
            </span>
            <span className="grow" />
            <Time value={s.created_at} />
          </div>
          {s.errors.length ? (
            <ul className="sub-errors">
              {s.errors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function Activity() {
  const [pages, setPages] = useState<AuditEvent[][]>([]);
  const first = useApi<{ events: AuditEvent[] }>('/audit?limit=100');
  const [busy, setBusy] = useState(false);
  if (first.error) return <ErrorBox error={first.error} onRetry={first.reload} />;
  if (!first.data) return <Skeleton lines={8} />;
  const events = [...first.data.events, ...pages.flat()];
  const more = async () => {
    setBusy(true);
    try {
      const last = events.at(-1);
      const out = await api.get<{ events: AuditEvent[] }>(`/audit?limit=100&before=${last?.id ?? 0}`);
      setPages((p) => [...p, out.events]);
    } finally {
      setBusy(false);
    }
  };
  if (!events.length) return <Empty icon="history" title="No activity yet" />;
  const lastPage = pages.at(-1) ?? first.data.events;
  return (
    <>
      <table className="table">
        <thead>
          <tr>
            <th>When</th>
            <th>Who</th>
            <th>What</th>
            <th>Outcome</th>
            <th>Target</th>
            <th>IP</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.id}>
              <td>
                <Time value={e.at} abs />
              </td>
              <td>{e.actor_name === 'owner' ? 'You' : e.actor_name}</td>
              <td title={e.action}>{describeEvent(e)}</td>
              <td>
                <Badge tone={e.outcome === 'ok' ? 'ok' : e.outcome === 'rejected' ? 'warn' : 'err'}>{e.outcome}</Badge>
              </td>
              <td className="ellipsis-cell">
                {e.target?.startsWith('rec_') ? <Link to={`/library?r=${encodeURIComponent(e.target)}`}>{shortId(e.target)}</Link> : e.target ? <code title={e.target}>{e.target.length > 28 ? shortId(e.target) : e.target}</code> : '—'}
              </td>
              <td className="muted">{e.ip ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {lastPage.length === 100 ? (
        <div className="load-more">
          <Button variant="ghost" busy={busy} onClick={() => void more()}>
            Older events
          </Button>
        </div>
      ) : null}
    </>
  );
}

function Playbooks() {
  const q = useApi<{ playbooks: PlaybookInfo[] }>('/playbooks');
  const [open, setOpen] = useState<string | null>(null);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={4} height={28} />;
  if (!q.data.playbooks.length) return <Empty icon="file" title="No playbooks">Add Markdown playbooks under playbooks/ on the server.</Empty>;
  return (
    <div className="playbooks">
      <p className="muted small">Playbooks shape what models do. Permissions, budgets and output checks are enforced in code and can’t be changed by a playbook. Edits take effect on the next call.</p>
      {q.data.playbooks.map((p) => (
        <section key={p.task} className="card">
          <div className="card-head">
            <h2>
              {p.title ?? p.task} <span className="muted small">· {p.task}</span>
            </h2>
            {p.ok ? <Badge tone="accent">v{p.version}</Badge> : <Badge tone="err">invalid</Badge>}
            {p.promoted ? <Badge tone="ok">promoted</Badge> : null}
          </div>
          {p.ok ? (
            <>
              <dl className="conn-grid">
                <div>
                  <dt>Effort</dt>
                  <dd>{p.effort}</dd>
                </div>
                <div>
                  <dt>Token budget</dt>
                  <dd>{p.token_budget?.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Items per call</dt>
                  <dd>{p.max_items}</dd>
                </div>
                <div>
                  <dt>Models</dt>
                  <dd>{p.models?.length ? p.models.join(', ') : 'any'}</dd>
                </div>
                <div className="wide">
                  <dt>SHA-256</dt>
                  <dd>
                    <code>{p.sha256}</code>
                  </dd>
                </div>
              </dl>
              <div className="row-gap">
                <Button size="sm" variant="ghost" icon="eye" onClick={() => setOpen(open === p.task ? null : p.task)}>
                  {open === p.task ? 'Hide instructions' : 'Show instructions'}
                </Button>
                {p.evaluable ? (
                  <Button size="sm" variant="ghost" icon="sparkles" onClick={() => navigate(`/evals/${p.task}`)}>
                    Evaluate
                  </Button>
                ) : null}
              </div>
              {open === p.task ? (
                <div className="playbook-body">
                  <Markdown text={p.instructions ?? ''} />
                </div>
              ) : null}
            </>
          ) : (
            <div className="form-error">{p.error}</div>
          )}
        </section>
      ))}
    </div>
  );
}

interface Tuning {
  minSim: number;
  meaningOnlyMin: number;
  relDrop: number;
  meaningWeight: number;
}
interface EvalRow {
  tuning: Tuning;
  paraphraseHits: number;
  keywordFirst: number;
  nonsenseResults: number;
  unrelatedResults: number;
}
interface EvalReport {
  model: string;
  ran_at: string;
  counts: { paraphrase: number; keyword: number; nonsense: number; unrelated: number };
  bestSims: Record<'paraphrase' | 'keyword' | 'nonsense' | 'unrelated', number[]>;
  rows: EvalRow[];
  recommended: Tuning;
  current: EvalRow | null;
}

/** How well search by meaning separates real matches from noise, on a fictional corpus (search/eval.ts). */
function SearchQuality() {
  const q = useApi<{ tuning: Tuning; report: EvalReport | null; running: boolean }>('/search/eval');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      await api.post('/search/eval', {});
      // About ten seconds; then show the new report.
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const s = await api.get<{ running: boolean }>('/search/eval');
        if (!s.running) break;
      }
      q.reload();
    } finally {
      setBusy(false);
    }
  };
  const t = q.data?.tuning;
  const r = q.data?.report;
  const rec = r ? r.rows.find((x) => JSON.stringify(x.tuning) === JSON.stringify(r.recommended)) : undefined;
  const same = (a: Tuning, b: Tuning) => a.minSim === b.minSim && a.meaningOnlyMin === b.meaningOnlyMin && a.relDrop === b.relDrop && a.meaningWeight === b.meaningWeight;
  const row = (label: string, x: EvalRow | null | undefined) =>
    x && r ? (
      <tr>
        <td>{label}</td>
        <td>
          {x.tuning.minSim.toFixed(2)} · {x.tuning.meaningOnlyMin.toFixed(2)} · {x.tuning.relDrop} · {x.tuning.meaningWeight}
        </td>
        <td>
          {x.paraphraseHits}/{r.counts.paraphrase}
        </td>
        <td>
          {x.keywordFirst}/{r.counts.keyword}
        </td>
        <td className={x.nonsenseResults ? 'warn' : ''}>{x.nonsenseResults}</td>
        <td className={x.unrelatedResults > 1 ? 'warn' : ''}>{x.unrelatedResults}</td>
      </tr>
    ) : null;
  return (
    <section className="card span-2">
      <div className="card-head">
        <h2>Search quality</h2>
        <Button size="sm" icon="refresh" busy={busy || !!q.data?.running} onClick={() => void run()}>
          Run evaluation
        </Button>
      </div>
      {t ? (
        <p className="muted small">
          In use: meaning matches below <strong>{t.minSim}</strong> are ignored; a record found by meaning alone must be at least <strong>{t.meaningOnlyMin}</strong> similar and within <strong>{t.relDrop}</strong> of the best match;
          meaning counts <strong>{t.meaningWeight}</strong> against keywords' 1. The evaluation indexes a small fictional corpus with the installed model and asks
          paraphrases (no words in common), keyword questions, nonsense and unrelated topics.
        </p>
      ) : null}
      {r ? (
        <>
          <table className="table">
            <thead>
              <tr>
                <th>Tuning</th>
                <th>Floor · meaning-only min · drop · weight</th>
                <th>Paraphrases found</th>
                <th>Keyword first</th>
                <th>Nonsense results</th>
                <th>Unrelated per query</th>
              </tr>
            </thead>
            <tbody>
              {row('In use', r.current)}
              {rec && !(r.current && same(r.current.tuning, rec.tuning)) ? row('Recommended', rec) : null}
            </tbody>
          </table>
          <p className="muted small">
            {r.model} · run <Time value={r.ran_at} /> · best meaning match: paraphrases {Math.min(...r.bestSims.paraphrase).toFixed(2)}–{Math.max(...r.bestSims.paraphrase).toFixed(2)},
            unrelated up to {Math.max(...r.bestSims.unrelated).toFixed(2)}, nonsense up to {Math.max(...r.bestSims.nonsense).toFixed(2)}.
            {rec && r.current && !same(r.current.tuning, rec.tuning) ? (
              <>
                {' '}
                To use the recommendation, set <code>TB_VECTOR_MIN_SIM={rec.tuning.minSim}</code> <code>TB_SEARCH_MEANING_ONLY_MIN={rec.tuning.meaningOnlyMin}</code> <code>TB_SEARCH_REL_DROP={rec.tuning.relDrop}</code>{' '}
                <code>TB_SEARCH_MEANING_WEIGHT={rec.tuning.meaningWeight}</code> in the server's tensorbank.env and restart.
              </>
            ) : null}
          </p>
        </>
      ) : (
        <p className="muted small">No evaluation yet. Run one to see how well search separates real matches from noise.</p>
      )}
    </section>
  );
}

function CheckLine({ label, check, none }: { label: string; check: OpsCheck | null; none: string }) {
  const problems = (check?.detail?.problems as string[] | undefined) ?? [];
  const repaired = (check?.detail?.repaired as string[] | undefined) ?? [];
  return (
    <div className="kv">
      <dt>{label}</dt>
      <dd>
        {check ? (
          <>
            <Badge tone={check.outcome === 'ok' ? (repaired.length ? 'warn' : 'ok') : 'err'}>{check.outcome === 'ok' ? (repaired.length ? 'passed after a repair' : 'passed') : 'failed'}</Badge>{' '}
            <Time value={check.finished_at ?? check.started_at} />
            {problems.length ? <span className="err"> · {problems.join('; ')}</span> : null}
            {repaired.length ? <span className="muted"> · repaired: {repaired.join('; ')}</span> : null}
          </>
        ) : (
          <span className="muted">{none}</span>
        )}
      </dd>
    </div>
  );
}

function System() {
  const q = useApi<SystemInfo>('/system');
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={6} />;
  const s = q.data;
  const v = s.search.vectors;
  const up = s.uptime_sec < 3600 ? `${Math.round(s.uptime_sec / 60)} min` : s.uptime_sec < 86400 ? `${(s.uptime_sec / 3600).toFixed(1)} h` : `${(s.uptime_sec / 86400).toFixed(1)} days`;
  return (
    <div className="grid-2">
      <section className="card">
        <div className="card-head">
          <h2>Service</h2>
        </div>
        <dl className="kv-list">
          <div className="kv"><dt>Version</dt><dd>{s.version}</dd></div>
          <div className="kv"><dt>Schema</dt><dd>v{s.schema_version}</dd></div>
          <div className="kv"><dt>Public MCP</dt><dd><code>{s.mcp_resource}</code></dd></div>
          <div className="kv"><dt>Admin GUI</dt><dd><code>{s.admin}</code> (loopback only)</dd></div>
          <div className="kv"><dt>Uptime</dt><dd>{up}</dd></div>
          <div className="kv"><dt>Memory</dt><dd>{bytes(s.memory_rss)} of the 8 GB cap</dd></div>
          <div className="kv"><dt>Runtime</dt><dd>Node {s.node} · SQLite {s.sqlite}</dd></div>
          {/* The service's own checks (Today's signposts about them open this card). */}
          <CheckLine label="Integrity check" check={s.checks.integrity} none="not run yet (the service runs it daily)" />
          {s.checks.disk ? (
            <div className="kv"><dt>Disk</dt><dd>{bytes(s.checks.disk.free)} free of {bytes(s.checks.disk.total)}</dd></div>
          ) : null}
        </dl>
      </section>
      <section className="card">
        <div className="card-head">
          <h2>Search</h2>
        </div>
        <dl className="kv-list">
          <div className="kv"><dt>Engine</dt><dd>{s.search.engine}</dd></div>
          <div className="kv">
            <dt>By meaning</dt>
            <dd>
              {v ? (
                <>
                  <Badge tone={v.state === 'ready' ? 'ok' : v.state === 'error' ? 'err' : 'warn'}>{v.state}</Badge> {v.model ?? ''}
                </>
              ) : (
                <Badge tone="neutral">off</Badge>
              )}
            </dd>
          </div>
          {v ? (
            <div className="kv">
              <dt>Indexed</dt>
              <dd>
                {plural(v.records, 'record')} in {plural(v.chunks, 'passage')}
                {v.pending ? <span className="muted"> · {v.pending} waiting</span> : null}
              </dd>
            </div>
          ) : null}
          {v?.error ? (
            <div className="kv"><dt>Problem</dt><dd className="err">{v.error}</dd></div>
          ) : null}
        </dl>
        <p className="muted small">
          The embedding model runs on the server and only finds related passages. Answers and summaries are written by ChatGPT through your
          subscription.
        </p>
      </section>
      <SearchQuality />

    </div>
  );
}

/** Operations › Backups: every backup and whether it worked, above restoring one (Restore). */
function BackupsCard() {
  const q = useApi<SystemInfo>('/system');
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={4} />;
  const s = q.data;
  const b = s.backups;
  return (
    <div className="backups-stack">
    <section className="card span-2">
      <div className="card-head">
        <h2>Backups</h2>
        <span className="muted small">{b.schedule} · keeps {b.keep} on the server · encrypted</span>
      </div>
      <dl className="kv-list">
        <div className="kv">
          <dt>Last good backup</dt>
          <dd>{b.last_ok ? <><Time value={b.last_ok.finished_at} /> · {bytes(b.last_ok.bytes)}</> : <span className="muted">none yet</span>}</dd>
        </div>
        <div className="kv">
          <dt>Copy off this server</dt>
          <dd>{b.last_pulled_at ? <Time value={b.last_pulled_at} /> : <Badge tone="warn">none reported</Badge>}</dd>
        </div>
        {b.last_error && (!b.last_ok || b.last_error.finished_at > b.last_ok.finished_at) ? (
          <div className="kv"><dt>Last run</dt><dd className="err">failed: {b.last_error.error}</dd></div>
        ) : null}
        <CheckLine label="Restore drill" check={s.checks.drill} none="none yet (the backup job runs one monthly)" />
      </dl>
      {b.runs.length ? (
        <table className="table">
          <thead>
            <tr>
              <th>Started</th>
              <th>Outcome</th>
              <th>File</th>
              <th className="num">Size</th>
              <th>On PC</th>
            </tr>
          </thead>
          <tbody>
            {b.runs.slice(0, 10).map((r) => (
              <tr key={r.id}>
                <td><Time value={r.started_at} abs /></td>
                <td><Badge tone={r.outcome === 'ok' ? 'ok' : r.outcome === 'error' ? 'err' : 'warn'}>{r.outcome}</Badge></td>
                <td><code>{r.file ?? '—'}</code></td>
                <td className="num">{r.bytes ? bytes(r.bytes) : '—'}</td>
                <td>{r.pulled_at ? <Time value={r.pulled_at} /> : <span className="muted">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <p className="muted small">
        The backup job restores the new backup into a private temporary folder once a month and checks it (database, counts, originals). Run one now with{' '}
        <code>sudo systemctl start tensorbank-backup</code> after a failure, or see <code>docs/runbook.md</code>. To put a backup back in place, use Restore from a backup below.
      </p>
    </section>
    </div>
  );
}
