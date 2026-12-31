import type { OperatingProfile, Workspace } from '@extalia/core';
import { suggestDiscordProject, type DiscordMapping } from '@extalia/platform';
import { randomUUID } from 'node:crypto';
import type { DiscordDestination, DiscordRest } from './discordTransport.js';

export interface IncomingPrompt extends DiscordDestination {
  userId: string;
  priorRevision?: string;
  language: 'en' | 'id';
  text: string;
}

interface Interaction {
  type: number;
  id: string;
  token: string;
  guild_id: string;
  channel_id: string;
  member?: { user?: { id: string; bot?: boolean } };
  data?: { custom_id?: string; values?: string[] };
}

type Step = 'profile' | 'workspace' | 'project' | 'confirm';
interface Choice { label: string; id?: string; description?: string }
interface Pending {
  prompt: IncomingPrompt;
  expires: number;
  step: Step;
  page: number;
  choices: Choice[];
  profile?: string;
  workspace?: string;
  project?: string;
  revision: number;
}
const PAGE = 25;
const label = (value: string) => value.replace(/\p{Cc}/gu, ' ').trim().slice(0, 95) || '—';
const folder = (value: string) => value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
const row = (...components: unknown[]) => ({ type: 1, components });
const button = (custom_id: string, text: string, style = 2) => ({ type: 2, custom_id, label: text, style });

/** Public buttons carry only a nonce. Only the requesting owner sees the names,
 * in ephemeral responses. The original prompt never goes to the mapping store. */
export class DiscordPicker {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly rest: DiscordRest,
    private readonly profiles: () => readonly OperatingProfile[],
    private readonly workspaces: () => readonly Workspace[],
    private readonly superseded: (prompt: IncomingPrompt) => boolean,
    private readonly commit: (prompt: IncomingPrompt, route: DiscordMapping) => Promise<void>,
  ) {}

  async ask(prompt: IncomingPrompt) {
    const copy = discordMessages[prompt.language];
    if (!this.profiles().length) return this.rest.bot(prompt.target, copy.create);
    const nonce = randomUUID();
    for (const [key, item] of this.pending) {
      if (item.expires < Date.now() || (item.prompt.userId === prompt.userId && item.prompt.target === prompt.target)) this.pending.delete(key);
    }
    if (this.pending.size >= 128) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(nonce, { prompt, expires: Date.now() + 10 * 60_000, step: 'profile', page: 0, choices: [], revision: 0 });
    try {
      await this.rest.bot(prompt.target, copy.ask, [
        row(button(`ext:${nonce}:0:open`, copy.choose, 1)),
      ]);
    } catch (error) {
      this.pending.delete(nonce);
      throw error;
    }
  }

  async handle(raw: unknown, authorized: (id: string) => boolean) {
    const input = raw as Interaction;
    const key = input?.data?.custom_id;
    if (input?.type !== 3 || typeof key !== 'string' || !key.startsWith('ext:')) return;
    const parts = key.split(':');
    if (parts.length !== 4) return;
    const [, nonce, revision, action] = parts;
    const item = this.pending.get(nonce!);
    const copy = discordMessages[item?.prompt.language ?? 'en'];
    const user = input.member?.user?.id;
    const respond = (text: string, components: unknown[] = [], update = false) =>
      this.rest.respond(input.id, input.token, text, components, update);
    if (item && (item.expires <= Date.now() || this.superseded(item.prompt))) {
      this.pending.delete(nonce!);
      return respond(copy.unknown);
    }
    if (!user || input.member?.user?.bot || !authorized(user) || !item || item.prompt.userId !== user
      || input.guild_id !== item.prompt.guildId || input.channel_id !== item.prompt.target
      || String(item.revision) !== revision) {
      return respond(copy.unknown);
    }
    const roots = (space: Workspace) => [space.projectLocation, ...space.additionalProjectLocations ?? []].filter((r): r is string => !!r);
    const spaces = this.workspaces().filter(w => w.mode !== 'observe' && w.runtimeId !== 'hermes' && roots(w).length > 0);
    const suggested = suggestDiscordProject(item.prompt.channelName, spaces);
    if (action === 'pick') {
      const index = Number(input.data?.values?.[0]);
      const choice = item.choices[index];
      if (!choice || !Number.isInteger(index) || Math.floor(index / PAGE) !== item.page) return respond(copy.invalid);
      item.page = 0;
      if (item.step === 'profile') {
        item.profile = choice.id;
        item.step = 'workspace';
      } else if (item.step === 'workspace') {
        item.workspace = choice.id;
        const space = spaces.find(w => w.id === choice.id);
        item.step = space && roots(space).length ? 'project' : 'confirm';
      } else if (item.step === 'project') {
        item.project = choice.id;
        item.step = 'confirm';
      } else return;
    } else if (action === 'prev' && item.page > 0) item.page--;
    else if (action === 'next' && (item.page + 1) * PAGE < item.choices.length) item.page++;
    else if (action === 'cancel') {
      this.pending.delete(nonce!);
      return respond(copy.cancelled, [], true);
    } else if (action === 'open') {
      if (item.revision !== 0) return;
    } else if (action === 'confirm') {
      if (item.step !== 'confirm') return;
    } else return;

    const prefix = `ext:${nonce}:${++item.revision}:`;
    const update = action !== 'open';
    const profile = this.profiles().find(p => p.id === item.profile);
    const workspace = spaces.find(w => w.id === item.workspace);
    if ((item.profile && !profile) || (item.workspace && !workspace)
      || (item.project && (!workspace || !roots(workspace).includes(item.project)))
      || (item.workspace && !item.project && item.step === 'confirm' && !workspace?.projectLocation)) {
      this.pending.delete(nonce!);
      return respond(copy.changed, [], update);
    }
    if (item.step === 'confirm' && profile) {
      if (action === 'confirm') {
        this.pending.delete(nonce!);
        await respond(item.prompt.text ? copy.saving : copy.mapping, [], true);
        return this.commit(item.prompt, {
          guildId: item.prompt.guildId, channelId: item.prompt.channelId, operatingProfileId: profile.id,
          ...(workspace ? { workspaceId: workspace.id } : {}), ...(item.project ? { projectLocation: item.project } : {}),
        });
      }
      const summary = [label(profile.name), workspace ? label(workspace.name) : copy.without, item.project && label(folder(item.project))].filter(Boolean).join(' → ');
      return respond(`${summary}\n${copy.confirmRoute(item.prompt.channelId)}`,
        [row(button(prefix + 'confirm', item.prompt.text ? copy.confirm : copy.apply, 1), button(prefix + 'cancel', copy.cancel))], update);
    }

    let title: string;
    if (item.step === 'profile') {
      title = copy.profile;
      item.choices = this.profiles().map(p => ({ id: p.id, label: p.name }));
    } else if (item.step === 'workspace') {
      title = copy.workspace;
      item.choices = [{ label: copy.chat }, ...spaces.map(w => ({
        id: w.id, label: w.name, description: suggested?.workspaceId === w.id ? copy.suggest : undefined,
      }))];
    } else if (workspace) {
      title = copy.project;
      item.choices = [
        ...(workspace.projectLocation ? [{ label: copy.defaultFolder }] : []),
        ...roots(workspace).map(id => ({
          id, label: folder(id), description: suggested?.projectLocation === id ? copy.suggest : undefined,
        })),
      ];
    } else return;
    if (!item.choices.length) return respond(copy.empty, [], update);
    item.page = Math.min(item.page, Math.floor((item.choices.length - 1) / PAGE));
    const start = item.page * PAGE;
    const options = item.choices.slice(start, start + PAGE).map((entry, i) => ({
      label: label(entry.label), value: String(start + i), description: entry.description,
    }));
    const actions = [button(prefix + 'cancel', copy.cancel)];
    if (start) actions.unshift(button(prefix + 'prev', copy.previous));
    if (start + PAGE < item.choices.length) actions.unshift(button(prefix + 'next', copy.next));
    return respond(title, [row({ type: 3, custom_id: prefix + 'pick', options }), row(...actions)], update);
  }
}


// Discord controls are created by the host even when no renderer is open.
export const discordMessages = {
  en: {
    create: 'Create an agent profile in Extalia, then send your prompt again.',
    ask: 'Which Extalia team should work in this channel and its threads?',
    choose: 'Choose a team',
    unknown: 'This selection is unavailable. Send a new prompt from a trusted account.',
    invalid: 'Choose a listed option.',
    cancelled: 'Cancelled. No prompt sent.',
    changed: 'Settings changed. Send your prompt again.',
    help: 'Mention me with a prompt. Use !team to choose a team for this channel and its threads, or !new to start fresh in this conversation. Approve actions in Extalia.',
    reset: 'Your next prompt starts a new conversation here. The team stays assigned and previous sessions remain in Extalia.',
    apply: 'Save mapping',
    mapping: 'Applying this channel mapping…',
    saving: 'Saving this channel and starting your prompt…',
    without: 'No workspace',
    confirm: 'Save and send',
    cancel: 'Cancel',
    profile: 'Choose the team profile',
    workspace: 'Choose the workspace',
    chat: 'Chat without a workspace',
    suggest: 'Suggested by the channel name',
    project: 'Choose a registered project folder',
    defaultFolder: 'Use workspace default',
    empty: 'No available profiles. Check Extalia settings.',
    previous: 'Previous',
    next: 'Next',
    review: 'This channel needs a new mapping. Review its profile, workspace and folder in Extalia.',
    busy: 'This session is busy. Send your prompt again when it finishes.',
    error: 'Extalia could not start this prompt. Review the session and channel settings in Extalia.',
    approval: 'This action needs your approval in Extalia.',
    done: 'Turn complete. Review the session in Extalia.',
    failed: 'The turn stopped. Review the session in Extalia.',
    confirmRoute: (id: string) => `Use these settings for <#${id}> and all its threads? Replies are visible to everyone in the originating conversation.`,
  },
  id: {
    create: 'Buat profil agent di Extalia, lalu kirim ulang pesan Anda.',
    ask: 'Tim Extalia mana yang akan bekerja di kanal ini beserta thread-nya?',
    choose: 'Pilih tim',
    unknown: 'Pilihan tidak tersedia. Kirim pesan baru dari akun tepercaya.',
    invalid: 'Pilih salah satu opsi yang tersedia.',
    cancelled: 'Dibatalkan. Pesan belum dikirim.',
    changed: 'Pengaturan berubah. Kirim ulang pesan Anda.',
    help: 'Sebut bot saat mengirim pesan. Gunakan !team untuk memilih tim kanal beserta thread-nya, atau !new untuk memulai sesi baru di percakapan ini. Tinjau tindakan di Extalia.',
    reset: 'Pesan berikutnya akan membuka sesi baru di sini. Tim tetap sama dan sesi lama tetap tersedia di Extalia.',
    apply: 'Simpan pemetaan',
    mapping: 'Menerapkan pemetaan kanal…',
    saving: 'Menyimpan pengaturan kanal dan memulai tugas…',
    without: 'Tanpa workspace',
    confirm: 'Simpan dan kirim',
    cancel: 'Batal',
    profile: 'Pilih profil tim',
    workspace: 'Pilih workspace',
    chat: 'Chat tanpa workspace',
    suggest: 'Sesuai dengan nama kanal',
    project: 'Pilih folder project yang sudah terdaftar',
    defaultFolder: 'Gunakan folder utama workspace',
    empty: 'Profil tidak tersedia. Periksa pengaturan Extalia.',
    previous: 'Sebelumnya',
    next: 'Berikutnya',
    review: 'Kanal ini perlu dipetakan ulang. Periksa profil, workspace, dan folder di Extalia.',
    busy: 'Sesi ini sedang bekerja. Kirim ulang pesan setelah tugasnya selesai.',
    error: 'Extalia tidak dapat memulai tugas. Periksa sesi dan pengaturan kanal di Extalia.',
    approval: 'Tindakan ini memerlukan persetujuan Anda di Extalia.',
    done: 'Tugas selesai. Periksa hasilnya di Extalia.',
    failed: 'Tugas terhenti. Periksa sesi di Extalia.',
    confirmRoute: (id: string) => `Terapkan pengaturan ini untuk <#${id}> beserta semua thread-nya? Semua pembaca percakapan asal bisa melihat balasan.`,
  },
};
