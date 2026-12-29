import type { Workspace } from '@extalia/core';
import type { AgentHostApi, WhatsAppConfigInput, WhatsAppOverview } from '@extalia/platform';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { Messages } from '../../i18n';
import { Select } from '../../ui/Select';
import './whatsappSettings.css';

interface Props { agents: AgentHostApi; t: Messages; workspaces: Workspace[] }

export function WhatsAppSettings({ agents, t, workspaces }: Props) {
  const d = t.gatewaySettings.whatsapp;
  const heading = useId();
  const [view, setView] = useState<WhatsAppOverview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const active = useRef(0);

  useEffect(() => {
    let live = true;
    if (agents.whatsAppOverview) {
      void agents.whatsAppOverview().then(value => { if (live) setView(value); }, () => { if (live) setError(true); });
    }
    return () => { live = false; };
  }, [agents]);

  if (!agents.whatsAppOverview || !agents.configureWhatsApp) return null;
  async function update(input?: WhatsAppConfigInput) {
    if (active.current) return;
    active.current++;
    setBusy(true);
    setError(false);
    try {
      setView(await (input ? agents.configureWhatsApp!(input) : agents.whatsAppOverview!()));
    } catch { setError(true); }
    finally { active.current--; setBusy(false); }
  }

  return <section className="card settings-section wa-settings" aria-labelledby={heading} aria-busy={busy}>
    <div className="section-head">
      <h2 id={heading}>{d.title} {view && <span role="status" className={'badge ' + (view.status === 'active' ? 'ok' : 'subtle')}>{d.status[view.status]}</span>}</h2>
      <button type="button" className="button small" disabled={busy || (!view && !error)} onClick={() => void update()}>{t.gatewaySettings.refresh}</button>
    </div>
    <p className="muted small">{d.lead}</p>
    {error && <p role="alert">{d.error}</p>}
    {view?.status === 'disabled' && (workspaces.length
      ? <WhatsAppForm t={t} workspaces={workspaces} busy={busy} onSave={input => void update(input)} />
      : <p>{d.noWorkspace}</p>)}
    {view && view.status !== 'disabled' && <>
      <strong>{workspaces.find(item => item.id === view.workspaceId)?.name ?? d.status.stale} · •••• {view.recipientSuffix}</strong>
      <p className="muted small">{d.callback}</p>
      <code>{view.callback}</code>
      {view.challenge && <div className="wa-opt-in"><p>{d.optin}</p><code>{view.challenge}</code></div>}
      {view.status === 'active' && <p>{view.windowOpen ? d.open : d.closed} {view.template}</p>}
      <div className="wa-grid">
        <span>{d.monthly} · {view.monthlyReserved} / {view.monthlyLimit}</span>
        <span>{d.local} · {view.workspaceReserved} / {view.workspaceLimit}</span>
      </div>
      <h3>{d.receipts}</h3>
      {!view.receipts.length && <p className="muted small">{d.noReceipts}</p>}
      {view.receipts.map((item, i) => <div className="wa-receipt" key={i}>
        <time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time>
        <span>{d.states[item.state]} {item.reason && '· ' + d.reasons[item.reason]}</span>
      </div>)}
      <p className="muted small">{d.reconnect}</p>
      <button className="button small" type="button" disabled={busy} onClick={() => void update({ enabled: false })}>{d.disable}</button>
    </>}
  </section>;
}

export function WhatsAppForm({ t, workspaces, busy, onSave }: Omit<Props, 'agents'> & {
  busy: boolean;
  onSave: (input: WhatsAppConfigInput) => void;
}) {
  const d = t.gatewaySettings.whatsapp;
  const [selected, setSelected] = useState('');
  const [template, setTemplate] = useState(false);
  const workspaceId = workspaces.find(item => item.id === selected)?.id ?? '';
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!workspaceId || busy) return;
    const form = new FormData(event.currentTarget);
    const get = (key: string) => String(form.get(key) ?? '').trim();
    if (get('consent') !== 'on') return;
    onSave({
      enabled: true, workspaceId, consent: true,
      businessAccountId: get('account'), phoneNumberId: get('phone'), recipient: get('recipient'),
      accessToken: get('token'), appSecret: get('appSecret'), verifyToken: get('verify'),
      complianceSignOffId: get('signoff'), port: Number(get('port')),
      monthlyBudgetLimit: Number(get('monthly')), workspaceBudgetLimit: Number(get('local')),
      estimatedCost: Number(get('cost')),
      ...(template ? { template: { name: get('template'), language: get('language') } } : {}),
    });
  }
  return <form onSubmit={submit} autoComplete="off">
    <fieldset disabled={busy} className="wa-grid">
      <Select label={d.workspace} disabled={busy} value={workspaceId} placeholder={d.choose} onChange={setSelected}
        options={workspaces.map(item => ({ value: item.id, label: item.name }))} />
      <label>{d.recipient}<input type="tel" name="recipient" pattern="[1-9][0-9]{6,14}" required /></label>
      {(['account', 'phone'] as const).map(name => <label key={name}>{d[name]}
        <input name={name} inputMode="numeric" pattern="[0-9]{1,24}" required />
      </label>)}
      {(['token', 'appSecret', 'verify'] as const).map(name => <label key={name}>{d[name]}
        <input type="password" name={name} autoComplete="new-password" minLength={name === 'verify' ? 16 : 1} required />
      </label>)}
      <label>{d.port}<input type="number" name="port" min={1024} max={65535} defaultValue={18762} required /></label>
      <p className="muted small">{d.callback}</p>
      <p className="muted small">{d.budget}</p>
      {(['cost', 'monthly', 'local'] as const).map(name => <label key={name}>{d[name]}
        <input type="number" name={name} min={1} step={1} required />
      </label>)}
      <label>{d.signoff}<input name="signoff" maxLength={96} required /></label>
      <label className="wa-checkbox"><input type="checkbox" checked={template} onChange={event => setTemplate(event.currentTarget.checked)} />{d.template}</label>
      <p className="muted small">{d.templateHelp}</p>
      {template && <>
        <label>{d.template}<input name="template" pattern="[a-z0-9_]+" required /></label>
        <label>{d.language}<input name="language" required /></label>
      </>}
      <label className="wa-checkbox"><input type="checkbox" name="consent" required />{d.consent}</label>
    </fieldset>
    <button className="button primary" type="submit" disabled={!workspaceId || busy}>{d.save}</button>
  </form>;
}
