// The pilot's frozen tasks. Each destination is recognised by what the owner would see there (headings, buttons, a
// selected tab), never by URL or CSS, so a redesign that moves a screen is still measured fairly.
// Signal texts were checked against apps/web/src at v0.7.0:
//   Wake a worker / Add a trigger ............ components/TriggersCard.tsx (Operations → Workers)
//   New press / Presses ...................... screens/DocPress.tsx (New press shows only once GitHub is connected; the
//                                              demo has no GitHub token, so the Presses card is the destination there)
//   Work queue ............................... screens/Operations.tsx tab (default tab)
//   New trial / Results by task, model ... ... screens/ModelLab.tsx
//   Handoffs / Hand work to an agent ......... screens/Handoffs.tsx
//   Restore from a backup .................... screens/Restore.tsx
//   Schedules + Morning briefing row ......... screens/Schedules.tsx (+ sys.briefing-morning from DEMO_SCHEDULES)
//   GitHub ................................... screens/GitHubCard.tsx on Import
import type { Page } from '@playwright/test';
import type { Signal } from './hc';

export interface Task {
  n: number;
  id: string;
  title: string;
  destination: string;
  queries: string[];
  signal: Signal;
}

const heading = (page: Page, name: string | RegExp) => page.getByRole('heading', { name, exact: typeof name === 'string' });
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const selectedTab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true, selected: true });

export const TASKS: Task[] = [
  {
    n: 1,
    id: 'webhook',
    title: 'Add a webhook that wakes a worker',
    destination: 'Operations → Workers: the "Wake a worker" card ("Add a trigger")',
    queries: ['webhook', 'wake a worker', 'trigger'],
    signal: (p) => [[heading(p, 'Wake a worker')], [button(p, 'Add a trigger')]],
  },
  {
    n: 2,
    id: 'docpress',
    title: 'Start keeping a document up to date with a repository',
    destination: 'Doc Press: "New press" (the Presses card while GitHub is not connected)',
    queries: ['doc press', 'document', 'release notes'],
    signal: (p) => [[button(p, 'New press')], [heading(p, 'Presses')]],
  },
  {
    n: 3,
    id: 'work-queue',
    title: 'See the AI work waiting to be done',
    destination: 'Operations → Work queue',
    queries: ['work queue', 'pending work', 'queue'],
    signal: (p) => [[selectedTab(p, 'Work queue')], [heading(p, /^(ai )?work queue$/i)]],
  },
  {
    n: 4,
    id: 'model-lab',
    title: 'Compare models on recent work',
    destination: 'Operations → Model Lab',
    queries: ['model lab', 'compare models', 'trial'],
    signal: (p) => [[heading(p, 'New trial')], [heading(p, 'Results by task, model and effort')], [selectedTab(p, 'Model Lab')]],
  },
  {
    n: 5,
    id: 'handoffs',
    title: 'See work handed between assistants',
    destination: 'Operations → Handoffs',
    queries: ['handoffs', 'handed'],
    signal: (p) => [[heading(p, 'Handoffs')], [button(p, 'Hand work to an agent')]],
  },
  {
    n: 6,
    id: 'restore',
    title: 'Restore a backup',
    destination: 'Operations → Restore',
    queries: ['restore', 'backup'],
    signal: (p) => [[heading(p, 'Restore from a backup')]],
  },
  {
    n: 7,
    id: 'schedules',
    title: 'Change when the morning briefing runs',
    destination: 'Operations → Schedules (the Morning briefing schedule)',
    queries: ['schedules', 'briefing time', 'morning briefing'],
    signal: (p) => [[heading(p, 'Schedules'), p.getByText('Morning briefing', { exact: true })]],
  },
  {
    n: 8,
    id: 'github',
    title: 'Connect GitHub',
    destination: 'Import → the GitHub card',
    queries: ['github', 'connect github'],
    signal: (p) => [[heading(p, 'GitHub')]],
  },
];
