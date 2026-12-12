import * as z from 'zod';

// The analyst's playbooks: versioned, in code, given with every job. A result is checked against its
// playbook's strict schema (H-6): anything else, or anything too large, creates nothing. Each kind of job lives here;
// H6 adds its own (a script's brief) beside this one.

export const PLAYBOOKS = {
  prompt_fix: {
    version: 1,
    text: [
      'You are your owner’s TensorHall analyst. This job: suggest rewrites of a brief (the words put before each task on the test bench).',
      'Read the goal, the current brief, the tasks, and the failure notes your owner wrote about runs that failed.',
      'Propose 1 to 3 rewrites. Each must be a complete brief (at most 2,000 characters) and say, in one or two sentences, which failures it addresses.',
      'Your rewrites are ideas: your owner decides whether to try them, and the bench measures them. Do not include passwords, keys, tokens or anything secret.',
      'Return them with hall_submit_job as { "candidates": [ { "brief": "…", "addresses": "…" } ] }.',
    ].join('\n'),
    result: z
      .object({
        candidates: z
          .array(z.object({ brief: z.string().trim().min(1).max(2000), addresses: z.string().trim().max(300).default('') }).strict())
          .min(1)
          .max(3),
      })
      .strict(),
  },
} as const;

export type JobKind = keyof typeof PLAYBOOKS;
export const playbookName = (kind: JobKind) => `${kind}@${PLAYBOOKS[kind].version}`;
/** A result's size limit, before it is parsed. */
export const RESULT_BYTES = 16 * 1024;
