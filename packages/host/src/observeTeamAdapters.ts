import type { TeamRuntime, TeamTarget } from '@extalia/platform';
import { parseAntigravityModelVariant, buildAntigravityModelCatalog, resolveAntigravityVariant } from './antigravityModels.js';
import { ObserveClaude } from './observeClaude.js';
import { ObserveTeamCli } from './observeTeamCli.js';

/** Keep provider routing host-owned. Only a verified inventory entry can address an adapter. */
export function observeTeamAdapters(options: { env: NodeJS.ProcessEnv; homeDirectory: string }) {
  const local = new ObserveTeamCli(options);
  const claude = new ObserveClaude(options);
  let variants: Map<string, string> = new Map();
  let routes = new Map<string, TeamRuntime>();
  return {
    async discover() {
      const [localProbe, claudeProbe] = await Promise.allSettled([local.discover(), claude.discover()]);
      const base = localProbe.status === 'fulfilled' ? localProbe.value : [];
      const extra = claudeProbe.status === 'fulfilled' ? claudeProbe.value : [];
      const partial = localProbe.status === 'rejected' || claudeProbe.status === 'rejected';
      if (partial && ![...base, ...extra].some(entry => !entry.issue && entry.models.length)) {
        routes.clear();
        variants.clear();
        throw new Error('Team runtime discovery failed');
      }
      const entries = [...base.filter(item => !extra.length || !/^claude/i.test(item.name)), ...extra];
      const next = new Map<string, string>();
      const nextRoutes = new Map<string, TeamRuntime>();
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
      for (const entry of entries) if (!entry.issue && entry.models.length) {
        if (nextRoutes.has(entry.id)) {
          routes.clear();
          variants.clear();
          throw new Error('Ambiguous team runtime');
        }
        nextRoutes.set(entry.id, entry);
      }
      variants = next;
      routes = nextRoutes;
      return { runtimes: entries, partial };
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
