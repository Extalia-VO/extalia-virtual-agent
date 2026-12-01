import { describe, expect, it } from 'vitest';
import { buildSystemPrompt, type PromptContext } from '../src/prompt.js';

const base: PromptContext = {
  workspace: { name: 'Example', root: '/projects/example' },
  workspaceFolders: [{ workspaceId: 'w1', path: '/projects/example', primary: true, access: 'read-write' }],
  platform: { os: 'Linux', shell: 'sh' },
};

describe('command guidance in the system prompt', () => {
  it('says commands are unavailable until a sandbox is verified', () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain('Arbitrary commands are unavailable until a verified workspace-isolated executor exists.');
    expect(prompt).not.toContain('verified OS sandbox');
  });

  it('states the real sandbox limits once the host verified it', () => {
    const prompt = buildSystemPrompt({ ...base, commands: 'sandboxed' });
    expect(prompt).toContain('verified OS sandbox');
    expect(prompt).toContain('no network access by default');
    expect(prompt).toContain('approves that exact call every time');
    expect(prompt).not.toContain('Arbitrary commands are unavailable');
  });
});
