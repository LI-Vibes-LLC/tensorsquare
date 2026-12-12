import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import * as z from 'zod';
import { sha256hex } from './util.js';

// Playbooks are versioned Markdown files: playbooks/<task>.md with YAML frontmatter.
// They shape model behaviour only. Permissions, budgets and output validation are enforced in code.
const Frontmatter = z.object({
  task: z.string().regex(/^[a-z0-9-]+$/),
  version: z.number().int().positive(),
  title: z.string().min(1),
  models: z.array(z.string()).default([]),
  effort: z.enum(['low', 'medium', 'high']).default('medium'),
  token_budget: z.number().int().min(1000).max(200_000),
  max_items: z.number().int().min(1).max(10),
});

export interface Playbook {
  task: string;
  version: number;
  title: string;
  models: string[];
  effort: 'low' | 'medium' | 'high';
  tokenBudget: number;
  maxItems: number;
  instructions: string;
  sha256: string;
  file: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parsePlaybook(text: string, file: string): Playbook {
  const m = FRONTMATTER_RE.exec(text);
  if (!m) throw new Error(`${file}: missing frontmatter`);
  const fm = Frontmatter.parse(parseYaml(m[1]!));
  return {
    task: fm.task,
    version: fm.version,
    title: fm.title,
    models: fm.models,
    effort: fm.effort,
    tokenBudget: fm.token_budget,
    maxItems: fm.max_items,
    instructions: m[2]!.trim(),
    sha256: sha256hex(text),
    file,
  };
}

/**
 * Where promoted playbook versions come from (evals.ts: the owner's candidates, promoted after an evaluation; kept in the
 * database, so backups carry them). Set once at startup (main.ts); none in tools that only read the files.
 */
let promotedText: ((task: string) => string | null) | null = null;

export function setPromotedPlaybooks(source: ((task: string) => string | null) | null): void {
  promotedText = source;
}

/** The repository's playbook file for a task, as written. */
export function loadPlaybookFile(dir: string, task: string): Playbook {
  if (!/^[a-z0-9-]+$/.test(task)) throw new Error('invalid task name');
  const file = path.join(dir, `${task}.md`);
  const pb = parsePlaybook(fs.readFileSync(file, 'utf8'), file);
  if (pb.task !== task) throw new Error(`${file}: frontmatter task "${pb.task}" does not match file name`);
  return pb;
}

/**
 * The playbook in use for a task: a version promoted from an evaluation while it is newer than the repository's file
 * (a later file version, from an update, takes over again), else the file. Read fresh on every call so an edited or
 * promoted playbook takes effect without a restart.
 */
export function loadPlaybook(dir: string, task: string): Playbook {
  const pb = loadPlaybookFile(dir, task);
  const text = promotedText?.(task);
  if (!text) return pb;
  try {
    const promoted = parsePlaybook(text, `promoted:${task}`);
    return promoted.task === task && promoted.version > pb.version ? promoted : pb;
  } catch {
    return pb; // a promoted text that no longer parses (a newer frontmatter rule): the file
  }
}

export function listPlaybookTasks(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^[a-z0-9-]+\.md$/.test(f))
    .map((f) => f.slice(0, -3))
    .sort();
}
