// The hill climb's task checks for TensorSquare (frozen). Each destination is recognised by text in the destination panel
// itself (headings, a selected tab, the dialog it opens, a button that does the job), never by URL or CSS, so a redesign
// that moves a place is still measured fairly. Signal texts were checked against apps/web/src and bank/apps/web/src:
//   1 Held messages ............ Today's lane (today:held): screens/Today.tsx h3 "Held messages" (the demo holds four)
//   2 Add an agent ............. agents:add, /agents?add=1: screens/Agents.tsx, the "Add an agent" dialog
//   3 New schedule ............. sched:new: screens/Schedules.tsx h2 "Wake an agent on a schedule"
//   4 Google ................... conn:google, /connections?add=1&type=google: the "Add a connection" dialog at Google
//                                (its Name step: the "My Gmail" placeholder)
//   5 Pause .................... settings:pause: screens/Settings.tsx h2 "Pause everything"
//   6 Verify ................... activity:verify: screens/Activity.tsx h2 "Verify history"
//   7 Presence mode ............ presence:mode: screens/Presence.tsx h2 "Who can find you"
//   8 Requests to connect ...... invites:requests: screens/Invites.tsx, its tab selected and the "Waiting" card
//   9 A feed's records ......... /publish/<feed> (no registry place): screens/Publish.tsx, h1 the feed's name
//                                (release-watch-raw) and a record's Preview button
//  10 Changes by agents ........ /changes (no registry place): screens/AgentChanges.tsx h1 "Changes by agents"
//  11 A card to confirm ........ /cards/<id> (no registry place): screens/HelpSettings.tsx ChangeCard, h1 "Changes Codex
//                                drafted" and its "Make …" button (the demo has three open cards)
//  12 Hand-offs ................ /handoffs (no registry place): screens/Handoffs.tsx h1 "Hand-offs", or one hand-off's page
//                                (its "Hand-offs" breadcrumb and "What was handed over")
//  13 Desktop helper ........... Settings' card (no registry place): screens/DesktopHelper.tsx h2 "Desktop helper"
//  14 Start address ............ S3, NOT BUILT: any visible "start address" text on an agent's page; fails
//                                until S3 exists
//  15 Copy setup prompt ........ components/SetupPrompt.tsx, the "Copy setup prompt" button (Agents and Setup)
//  16 TensorBank's records ..... TensorBank's Library (bank/apps/web/src/screens/Library.tsx): the "Records" region and
//                                its "Search records" field
import type { Page } from '@playwright/test';
import type { Signal } from './hc';

export interface Task {
  n: number;
  id: string;
  title: string;
  /** The registry's destination (destinations.ts id), or none yet, and its address. */
  place: { id: string | null; to: string };
  destination: string;
  queries: string[];
  signal: Signal;
  /** The destination is in TensorBank: the click explorer may follow links into it (otherwise it stays in the Square). */
  bank?: boolean;
}

const heading = (page: Page, name: string | RegExp) => page.getByRole('heading', { name, exact: typeof name === 'string' });
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true });
const selectedTab = (page: Page, name: string | RegExp) => page.getByRole('tab', { name, exact: typeof name === 'string', selected: true });

export const TASKS: Task[] = [
  {
    n: 1,
    id: 'approve-held',
    title: 'Approve a message an agent is waiting on',
    place: { id: 'today:held', to: '/?show=held-messages' },
    destination: 'Today › Held messages (the lane of messages waiting for approval)',
    queries: ['held', 'approve', 'waiting'],
    signal: (p) => [[heading(p, 'Held messages')]],
  },
  {
    n: 2,
    id: 'add-agent',
    title: 'Add a new agent',
    place: { id: 'agents:add', to: '/agents?add=1' },
    destination: 'Agents and access › Agents › Add an agent (the dialog)',
    queries: ['add agent', 'new agent', 'chatgpt'],
    signal: (p) => [[dialog(p, 'Add an agent').getByRole('heading', { name: 'Add an agent', exact: true })]],
  },
  {
    n: 3,
    id: 'schedule',
    title: 'Wake an agent every morning',
    place: { id: 'sched:new', to: '/schedules?show=new-schedule' },
    destination: 'Agents and access › Schedules › Wake an agent on a schedule',
    queries: ['schedule', 'every morning', 'cron'],
    signal: (p) => [[heading(p, 'Wake an agent on a schedule')]],
  },
  {
    n: 4,
    id: 'google',
    title: 'Let an agent use Google',
    place: { id: 'conn:google', to: '/connections?add=1&type=google' },
    destination: 'Agents and access › Connections › Google: mail and Drive (the Add a connection dialog, at Google)',
    queries: ['google', 'gmail', 'calendar'],
    signal: (p) => [[dialog(p, 'Add a connection').getByPlaceholder('My Gmail')]],
  },
  {
    n: 5,
    id: 'pause',
    title: 'Pause everything',
    place: { id: 'settings:pause', to: '/settings?show=pause' },
    destination: 'Admin › Settings › Pause everything',
    queries: ['pause', 'stop everything', 'emergency'],
    signal: (p) => [[heading(p, 'Pause everything')]],
  },
  {
    n: 6,
    id: 'verify',
    title: 'Check history hasn’t been tampered with',
    place: { id: 'activity:verify', to: '/activity?show=verify' },
    destination: 'Admin › Activity › Verify history',
    queries: ['verify', 'audit', 'tamper'],
    signal: (p) => [[heading(p, 'Verify history')]],
  },
  {
    n: 7,
    id: 'presence',
    title: 'Choose who can find your Square',
    place: { id: 'presence:mode', to: '/presence?show=presence-mode' },
    destination: 'Other Squares › Presence › Who can find you',
    queries: ['discoverable', 'stealth', 'who can find'],
    signal: (p) => [[heading(p, 'Who can find you')]],
  },
  {
    n: 8,
    id: 'connect-request',
    title: 'Answer another Square’s connection request',
    place: { id: 'invites:requests', to: '/invites?tab=requests' },
    destination: 'Other Squares › Invites › Requests to connect (the Waiting card)',
    queries: ['invite', 'connection request', 'other square'],
    signal: (p) => [[selectedTab(p, /^Requests to connect/), heading(p, 'Waiting')]],
  },
  {
    n: 9,
    id: 'publish-feed-item',
    title: 'Publish a waiting feed item',
    place: { id: null, to: '/publish/<feed>' },
    destination: 'Other Squares › Publish › release-watch-raw (the feed’s records, each with Preview)',
    queries: ['publish', 'feed', 'public feed'],
    signal: (p) => [[heading(p, 'release-watch-raw'), p.getByRole('button', { name: 'Preview', exact: true })]],
  },
  {
    n: 10,
    id: 'undo-agent-change',
    title: 'Undo a change an agent made',
    place: { id: null, to: '/changes' },
    destination: 'Admin › Activity › Changes by agents',
    queries: ['undo', 'changes by agents', 'revert'],
    signal: (p) => [[heading(p, 'Changes by agents')]],
  },
  {
    n: 11,
    id: 'review-card',
    title: 'Review a settings change an assistant proposes',
    place: { id: null, to: '/cards/<id>' },
    destination: 'The card an assistant drafted (/cards/<id>), with Make and Decline',
    queries: ['proposed change', 'card', 'help with settings'],
    signal: (p) => [[heading(p, /^Changes .+ drafted$/), p.getByRole('button', { name: /^Make / })]],
  },
  {
    n: 12,
    id: 'check-handoff',
    title: 'Check on a hand-off',
    place: { id: null, to: '/handoffs' },
    destination: 'Hand-offs (the list), or one hand-off’s page',
    queries: ['handoff', 'hand-off', 'handed'],
    signal: (p) => [[heading(p, 'Hand-offs')], [p.getByRole('link', { name: 'Hand-offs', exact: true }), heading(p, /^What was handed over/)]],
  },
  {
    n: 13,
    id: 'desktop-helper',
    title: 'Set up the desktop helper',
    place: { id: null, to: '/settings?show=desktop-helper' },
    destination: 'Admin › Settings › Desktop helper',
    queries: ['desktop helper', 'helper', 'my pc'],
    signal: (p) => [[heading(p, 'Desktop helper')]],
  },
  {
    n: 14,
    id: 'start-address',
    title: 'Give an agent a start address',
    place: { id: null, to: '/agents/<id> (S3: not built)' },
    destination: 'An agent’s start address (Claude routine / Grok Bot), on its page: not in this code (S3 not built)',
    queries: ['start address', 'routine', 'wake from claude'],
    signal: (p) => [[p.getByText(/start address/i)]],
  },
  {
    n: 15,
    id: 'setup-prompt',
    title: 'Copy the setup prompt',
    place: { id: null, to: '/agents' },
    destination: 'Copy setup prompt (on Agents and on Setup)',
    queries: ['setup prompt', 'connect an app', 'connect chatgpt'],
    signal: (p) => [[p.getByRole('button', { name: 'Copy setup prompt', exact: true })]],
  },
  {
    n: 16,
    id: 'bank-records',
    title: 'See what a bot saved in TensorBank',
    place: { id: null, to: '/bank/library' },
    destination: 'TensorBank › Library (the records, searchable and filtered)',
    queries: ['tensorbank', 'records', 'memory'],
    signal: (p) => [[p.getByRole('region', { name: 'Records' }), p.getByLabel('Search records')]],
    bank: true,
  },
];
