import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { sealKey } from '../google/index.js';
import {
  clearKey,
  currentMonth,
  modelFor,
  modelPrices,
  monthSpend,
  OpenRouterError,
  openRouterRun,
  openRouterRunning,
  openRouterSettings,
  openRouterTasks,
  keyGeneration,
  saveKey,
  saveSettings,
  validKey,
} from '../openrouter.js';
import { loadPlaybook } from '../playbooks.js';
import { RecordError } from '../records.js';
import { safeErrorText } from '../secrets.js';

// Operations → Workers → OpenRouter: the API key (write-only), the monthly cap, the model per task,
// this month's spend and the latest calls.

const Settings = z.object({
  enabled: z.boolean().optional(),
  monthly_cap_usd: z.number().optional(),
  default_model: z.string().max(140).optional(),
  task_models: z.record(z.string().max(40), z.string().max(140)).optional(),
  no_data_retention: z.boolean().optional(),
  every_minutes: z.number().int().optional(),
});

export function openRouterRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  const fetchImpl = deps.fetch ?? fetch;
  const invalid = (err: unknown) => {
    if (err instanceof OpenRouterError) return new RecordError(err.message, 'invalid');
    return err;
  };

  r.get('/openrouter', (_req, res) => {
    const s = openRouterSettings(db);
    const month = currentMonth();
    const tasks = openRouterTasks(config.playbooksDir).map((task) => {
      let title = task;
      try {
        title = loadPlaybook(config.playbooksDir, task).title;
      } catch {
        // shown by its task name
      }
      return { task, title, model: s.task_models[task] ?? '', effective: modelFor(s, task) };
    });
    const calls = db
      .prepare('SELECT at, task, model, outcome, COALESCE(cost_usd, reserved_usd) AS usd, cost_usd IS NULL AS estimated, prompt_tokens, completion_tokens, error FROM openrouter_calls ORDER BY at DESC, rowid DESC LIMIT 25')
      .all();
    res.json({ settings: s, month, spent_usd: monthSpend(db, month), tasks, calls, running: openRouterRunning() });
  });

  r.get('/openrouter/models', async (_req, res) => {
    try {
      const prices = await modelPrices(fetchImpl);
      res.json({
        models: [...prices.values()]
          .map((m) => ({ id: m.id, name: m.name, prompt_per_m: m.prompt * 1e6, completion_per_m: m.completion * 1e6, context_length: m.context_length }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      });
    } catch (err) {
      res.status(502).json({ error: { code: 'upstream', message: safeErrorText(err) } });
    }
  });

  r.put('/openrouter/key', async (req, res) => {
    const key = z.object({ key: z.string().max(300) }).parse(req.body).key.trim();
    if (!validKey(key)) throw new RecordError('That does not look like an OpenRouter API key (sk-or-…).', 'invalid');
    // Checked with OpenRouter before it is kept; the key and its reply's label are never echoed or logged.
    let limit: number | null = null;
    const gen = keyGeneration(db);
    try {
      const check = await fetchImpl('https://openrouter.ai/api/v1/key', { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) });
      if (check.status === 401 || check.status === 403) throw new RecordError('OpenRouter refused that key.', 'invalid');
      // Only a key OpenRouter confirmed is saved: anything else (rate limit, outage) leaves the saved key as it is.
      if (!check.ok) throw new RecordError(`OpenRouter couldn't check the key right now (HTTP ${check.status}); the saved key is unchanged. Try again shortly.`, 'invalid');
      {
        const j = (await check.json()) as { data?: { limit?: unknown } };
        limit = typeof j.data?.limit === 'number' ? j.data.limit : null;
      }
    } catch (err) {
      if (err instanceof RecordError) throw err;
      throw new RecordError('OpenRouter could not be reached to check the key; try again.', 'invalid');
    }
    try {
      const p = saveKey(db, sealKey(config), key, gen);
      audit(db, { actor: 'owner', action: 'openrouter.key', target: p.id, outcome: 'ok', ip: req.ip ?? null });
      res.json({ ok: true, key_limit_usd: limit, settings: openRouterSettings(db) });
    } catch (err) {
      throw invalid(err);
    }
  });

  r.delete('/openrouter/key', (req, res) => {
    clearKey(db);
    audit(db, { actor: 'owner', action: 'openrouter.key_removed', outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true, settings: openRouterSettings(db) });
  });

  r.put('/openrouter', (req, res) => {
    const b = Settings.parse(req.body);
    try {
      const s = saveSettings(db, b, openRouterTasks(config.playbooksDir));
      audit(db, {
        actor: 'owner',
        action: 'openrouter.settings',
        outcome: 'ok',
        detail: { enabled: s.enabled, monthly_cap_usd: s.monthly_cap_usd, default_model: s.default_model, task_models: s.task_models, no_data_retention: s.no_data_retention, every_minutes: s.every_minutes },
        ip: req.ip ?? null,
      });
      res.json(s);
    } catch (err) {
      throw invalid(err);
    }
  });

  // Runs in the background (a run may take many minutes); the page shows its calls as they settle.
  r.post('/openrouter/run', (_req, res) => {
    const s = openRouterSettings(db);
    if (!s.enabled) throw new RecordError('Turn the OpenRouter worker on first.', 'invalid');
    void openRouterRun(db, { sealKey: () => sealKey(config), playbooksDir: config.playbooksDir, fetchImpl, force: true, onAccepted: () => deps.vectors?.nudge() }).catch(() => {});
    res.status(202).json({ started: true });
  });
}
