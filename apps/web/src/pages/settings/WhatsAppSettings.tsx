import type { Workspace } from '@extalia/core';
import type { AgentHostApi, WhatsAppConfigInput, WhatsAppOverview } from '@extalia/platform';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { Messages } from '../../i18n';
import { GatewaySelect } from './GatewaySelect';
import './whatsappSettings.css';

interface Props { agents: AgentHostApi; t: Messages; workspaces: Workspace[] }

export function WhatsAppSettings({ agents, t, workspaces }: Props) {
  const { whatsapp: d, companions: copy } = t.gatewaySettings;
  const heading = useId();
  const [view, setView] = useState<WhatsAppOverview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [removed, setRemoved] = useState(false);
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
    setRemoved(false);
    try {
      setView(await (input ? agents.configureWhatsApp!(input) : agents.whatsAppOverview!()));
      setConfirm(false);
      setRemoved(input?.enabled === false);
    } catch { setError(true); }
    finally { active.current--; setBusy(false); }
  }

  const pending = view?.status === 'pending';
  const warning = view && ['stale', 'error', 'revoked'].includes(view.status);
  return <section className="card settings-section gateway-provider wa-settings" aria-labelledby={heading} aria-busy={busy}>
    <div className="section-head">
      <h2 id={heading}>{d.title} {view && <span role="status" className={'badge ' + (view.status === 'active' ? 'ok' : warning ? 'warn' : 'subtle')}>{d.status[view.status]}</span>}</h2>
      <button type="button" className="button small" disabled={busy || (!view && !error)} onClick={() => void update()}>{pending ? copy.reviewVerification : t.gatewaySettings.refresh}</button>
    </div>
    <p className="muted small">{d.lead}</p>
    {!view && !error && <p role="status" className="muted small">{t.gatewaySettings.loading}</p>}
    {error && <p className="form-error" role="alert">{d.error}</p>}
    {removed && <p role="status" className="wa-saved small">{copy.removedAccount}</p>}
    {view?.status === 'disabled' && (workspaces.length
      ? <WhatsAppForm t={t} workspaces={workspaces} busy={busy} onSave={input => void update(input)} />
      : <p>{d.noWorkspace}</p>)}
    {view && view.status !== 'disabled' && <>
      <div className="wa-destination">
        <strong>{workspaces.find(item => item.id === view.workspaceId)?.name ?? d.status.stale}</strong>
        {view.recipientSuffix && <span>•••• {view.recipientSuffix}</span>}
      </div>
      {view.challenge && <div className="wa-opt-in">
        <h3>{copy.waiting}</h3><p className="small">{d.optin}</p><code>{view.challenge}</code>
      </div>}
      {view.callback && <details className="gateway-guide" open={pending || view.status === 'error'}>
        <summary>{copy.verifyHelp}</summary>
        <p className="muted small">{d.callback}</p>
        <code>{view.callback}</code>
      </details>}
      {view.status === 'active' && <p className="small">{view.windowOpen ? d.open : d.closed} {view.template}</p>}
      <h3>{copy.reserved}</h3>
      <div className="wa-grid">
        <BudgetMeter label={d.monthly} value={view.monthlyReserved} limit={view.monthlyLimit} />
        <BudgetMeter label={d.local} value={view.workspaceReserved} limit={view.workspaceLimit} />
      </div>
      <h3>{d.receipts}</h3>
      {!view.receipts.length && <p className="muted small">{d.noReceipts}</p>}
      <div className="wa-history">
        {view.receipts.map((item, i) => <div className="wa-receipt" key={i}>
          <time className="muted" dateTime={item.at}>{new Date(item.at).toLocaleString()}</time>
          <span data-state={item.state}>{d.states[item.state]} {item.reason && '· ' + d.reasons[item.reason]}</span>
        </div>)}
      </div>
      <p className="muted small">{d.reconnect}</p>
      {confirm ? <div className="wa-confirm">
        <p className="small" role="alert">{copy.disconnect}</p>
        <div className="actions">
          <button className="button small" type="button" disabled={busy} onClick={() => setConfirm(false)}>{t.common.cancel}</button>
          <button className="button danger small" type="button" disabled={busy} onClick={() => void update({ enabled: false })}>{d.disable}</button>
        </div>
      </div> : <div className="actions">
        <button className="button small" type="button" disabled={busy} onClick={() => setConfirm(true)}>{d.disable}</button>
      </div>}
    </>}
  </section>;
}

function BudgetMeter({ label, value, limit }: { label: string; value?: number; limit?: number }) {
  if (value === undefined || !limit) return <span className="muted small">{label} · —</span>;
  return <div className="wa-meter small">
    <span>{label}</span>
    <strong>{value.toLocaleString()} / {limit.toLocaleString()}</strong>
    <progress aria-label={label} max={limit} value={value} />
  </div>;
}

export function exceedsAlertBudget(cost: number, monthly: number, local: number) {
  return (monthly > 0 && cost > monthly) || (local > 0 && cost > local);
}

export function WhatsAppForm({ t, workspaces, busy, onSave }: Omit<Props, 'agents'> & {
  busy: boolean;
  onSave: (input: WhatsAppConfigInput) => void;
}) {
  const { whatsapp: d, companions: copy } = t.gatewaySettings;
  const [selected, setSelected] = useState('');
  const budgetId = useId();
  const [budget, setBudget] = useState({ cost: '', monthly: '', local: '' });
  const overLimit = exceedsAlertBudget(Number(budget.cost), Number(budget.monthly), Number(budget.local));
  const [template, setTemplate] = useState(false);
  const workspaceId = workspaces.find(item => item.id === selected)?.id ?? '';
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!workspaceId || busy || overLimit) return;
    const form = new FormData(event.currentTarget);
    const get = (key: string) => String(form.get(key) ?? '').trim();
    if (get('consent') !== 'on' || exceedsAlertBudget(Number(get('cost')), Number(get('monthly')), Number(get('local')))) return;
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
  return <form className="wa-setup" onSubmit={submit} autoComplete="off">
    <fieldset disabled={busy}>
      <legend>{copy.recipient}</legend>
      <div className="wa-grid">
        <GatewaySelect t={t} label={d.workspace} disabled={busy} value={workspaceId} placeholder={d.choose} onChange={setSelected}
          options={workspaces.map(item => ({ value: item.id, label: item.name, description: item.projectLocation }))} />
        <label>{d.recipient}<input type="text" inputMode="tel" name="recipient" pattern="[1-9][0-9]{6,14}" required /></label>
      </div>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>{copy.business}</legend>
      <div className="wa-grid">
        {(['account', 'phone'] as const).map(name => <label key={name}>{d[name]}
          <input type="text" name={name} inputMode="numeric" pattern="[0-9]{1,24}" required />
        </label>)}
        {(['token', 'appSecret'] as const).map(name => <label key={name}>{d[name]}
          <input type="password" name={name} autoComplete="new-password" required />
        </label>)}
      </div>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>{copy.verify}</legend>
      <div className="wa-grid">
        <p className="muted small">{d.callback}</p>
        <label>{d.verify}<input type="password" name="verify" autoComplete="new-password" minLength={16} required /></label>
        <label>{d.port}<input type="number" name="port" min={1024} max={65535} defaultValue={18762} required /></label>
      </div>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>{copy.limits}</legend>
      <div className="wa-grid wa-budget">
        <p className="muted small">{d.budget}</p>
        {(['cost', 'monthly', 'local'] as const).map(name => <label key={name}>{d[name]}
          <input type="number" name={name} min={1} max={1_000_000_000_000} step={1} required
            aria-invalid={overLimit || undefined} aria-describedby={overLimit ? budgetId : undefined}
            value={budget[name]} onChange={event => setBudget({ ...budget, [name]: event.currentTarget.value })} />
        </label>)}
        {overLimit && <p id={budgetId} role="alert" className="form-error">{copy.pricingError}</p>}
      </div>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>{copy.approval}</legend>
      <div className="wa-grid">
        <label className="wa-checkbox"><input type="checkbox" checked={template} onChange={event => setTemplate(event.currentTarget.checked)} />{d.template}</label>
        <p className="muted small">{d.templateHelp}</p>
        {template && <>
          <label>{d.template}<input type="text" name="template" pattern="[a-z0-9_]+" maxLength={128} required /></label>
          <label>{d.language}<input type="text" name="language" pattern="[a-z]{2,3}(_[A-Z]{2})?" required /></label>
        </>}
        <label className="wa-signoff">{d.signoff}<input type="text" name="signoff" maxLength={96} required /></label>
        <label className="wa-checkbox"><input type="checkbox" name="consent" required />{d.consent}</label>
      </div>
    </fieldset>
    <div className="actions">
      <button className="button primary" type="submit" disabled={!workspaceId || busy || overLimit}>{d.save}</button>
    </div>
  </form>;
}
