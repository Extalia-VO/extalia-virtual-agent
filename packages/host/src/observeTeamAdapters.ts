import type { TeamRuntime, TeamTarget } from '@extalia/platform';
import { parseAntigravityModelVariant, buildAntigravityModelCatalog, resolveAntigravityVariant } from './antigravityModels.js';
import { ObserveClaude } from './observeClaude.js';
import { ObserveTeamCli } from './observeTeamCli.js';

/** Keep provider routing host-owned. Only a verified inventory entry can address an adapter. */
export function observeTeamAdapters(options: { env: NodeJS.ProcessEnv; homeDirectory: string }) {
  const local = new ObserveTeamCli(options);
  const claude = new ObserveClaude(options);
  let variants: Map<string, string> = new Map();
  const routes = new Map<string, TeamRuntime>();
  return {
    async discover(): Promise<TeamRuntime[]> {
      const [base, extra] = await Promise.all([local.discover(), claude.discover().catch((): TeamRuntime[] => [])]);
      const entries = [...base.filter(item => !extra.length || !/^claude/i.test(item.name)), ...extra];
      const next = new Map<string, string>();
      for (const entry of entries) if (entry.name === 'Antigravity') {
        if (entry.pausedModels) entry.pausedModels = [...new Set(entry.pausedModels.map(id => parseAntigravityModelVariant(id).baseModel))];
        if (entry.issue) continue;
        const catalog = buildAntigravityModelCatalog({ clientModelConfigs: entry.models.map(modelId => ({ modelId })) });
        for (const model of catalog.models) {
          const variant = resolveAntigravityVariant(catalog, model);
          if (variant && variant.baseModel === model) next.set(model, variant.modelId);
        }
        entry.models = [...next.keys()];
        if (entry.pausedModels) entry.pausedModels = entry.pausedModels.filter(id => !next.has(id));
        if (!entry.models.length) entry.issue = 'unavailable';
      }
      variants = next;
      routes.clear();
      for (const entry of entries) if (!entry.issue && entry.models.length) {
        if (routes.has(entry.id)) throw new Error('Ambiguous team runtime');
        routes.set(entry.id, entry);
      }
      return entries;
    },
    async ask(target: TeamTarget, prompt: string, signal: AbortSignal) {
      const entry = routes.get(target.id);
      if (!entry?.models.includes(target.model) || signal.aborted) throw new Error('Team runtime unavailable');
      if (entry.name === 'Claude Code') return claude.ask(target, prompt, signal);
      const model = entry.name === 'Antigravity' ? variants.get(target.model) : target.model;
      if (!model) throw new Error('Model unavailable');
      return local.ask({ id: target.id, model }, prompt, signal);
    },
  };
}
