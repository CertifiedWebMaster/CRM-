import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Circle,
  Phone,
  Sparkles,
  Plus,
  Trash2,
  Loader2,
  Wrench,
  ShieldCheck,
  Building2,
  KeyRound,
  RefreshCw,
  Copy,
  Check,
  ArrowUpRight,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { useAuth } from '../lib/auth';
import { isAdminUser } from '../lib/rbac';
import { DEFAULT_COMPLIANCE, useWorkspace } from '../lib/workspace';
import { ALL_TRADES, type TradeId } from '../lib/trades';
import { fetchWorkspaceSettings, saveWorkspaceSettings } from '../lib/db';
import { fetchAiStatus, fetchTwilioStatus, type TwilioStatusResponse } from '../lib/ai';
import { fetchIntegrationEnvStatus } from '../lib/integrations';
import { twilioVoiceClient, type TwilioSetupVerification } from '../lib/twilioVoice';
import type {
  AiProviderStyle,
  ComplianceSettings,
  IntegrationEnvStatus,
  WorkspaceSetting,
} from '../types';
import { PageHeader } from '../components/PageHeader';

const AI_OPTIONS: Array<{
  key: AiProviderStyle;
  label: string;
  description: string;
}> = [
  {
    key: 'gemini_conversational',
    label: 'Gemini · Conversational coach',
    description:
      'Natural, warm homeowner talking points, detailed note cleanup, and contextual outcome matching.',
  },
  {
    key: 'gemini_concise',
    label: 'Gemini · Rapid-scan cold call',
    description:
      'Ultra-short bullet talking points (<14 words) tuned for high-velocity multi-line power dialing.',
  },
];

export function Settings() {
  const { profile } = useAuth();
  const { setLocalSettings } = useWorkspace();
  const [settings, setSettings] = useState<WorkspaceSetting | null>(null);
  const [twilio, setTwilio] = useState<TwilioStatusResponse | null>(null);
  const [twilioVerify, setTwilioVerify] = useState<TwilioSetupVerification | null>(null);
  const [verifyingTwilio, setVerifyingTwilio] = useState(false);
  const [syncingTwimlApp, setSyncingTwimlApp] = useState(false);
  const [syncingNumberWebhooks, setSyncingNumberWebhooks] = useState(false);
  const [testCallTo, setTestCallTo] = useState('');
  const [testingCall, setTestingCall] = useState(false);
  const [aiConfigured, setAiConfigured] = useState<boolean | null>(null);
  const [integrationEnv, setIntegrationEnv] = useState<IntegrationEnvStatus | null>(null);
  const [refreshingSecrets, setRefreshingSecrets] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState<string | null>(null);
  const [companyName, setCompanyName] = useState('Renova Restoration & Roofing');
  const [newNumber, setNewNumber] = useState('');
  const [saving, setSaving] = useState(false);

  const handleVerifyTwilioSetup = async () => {
    setVerifyingTwilio(true);
    try {
      const res = await twilioVoiceClient.verifySetup();
      setTwilioVerify(res);
      if (res.ok) {
        toast.success('Twilio live outbound calling verified.');
      } else {
        toast.warning('One or more Twilio calling checks need attention.');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to verify Twilio setup.');
    } finally {
      setVerifyingTwilio(false);
    }
  };

  const handleSyncTwimlApp = async () => {
    setSyncingTwimlApp(true);
    try {
      const updated = await twilioVoiceClient.syncTwimlApp();
      toast.success(`Updated TwiML App (${updated.friendlyName}) Voice & Status Callback URLs.`);
      await handleVerifyTwilioSetup();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to update TwiML App URLs.');
    } finally {
      setSyncingTwimlApp(false);
    }
  };

  const handleSyncNumberWebhooks = async () => {
    setSyncingNumberWebhooks(true);
    try {
      const updated = await twilioVoiceClient.syncNumberSmsWebhooks();
      const nums = updated.updated.map((u) => u.number).join(', ');
      toast.success(
        `Updated SMS webhook (POST) & cleared fallback on ${updated.updated.length} number(s): ${nums}.`
      );
      await handleVerifyTwilioSetup();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to update SMS webhooks.');
    } finally {
      setSyncingNumberWebhooks(false);
    }
  };

  const handleSendTestCall = async (e: React.FormEvent) => {
    e.preventDefault();
    if (testCallTo.replace(/\D/g, '').length < 10) {
      toast.error('Enter a 10+ digit phone number to receive the test call.');
      return;
    }
    setTestingCall(true);
    try {
      const res = await twilioVoiceClient.placeTestCall(testCallTo);
      toast.success(`Test call placed (${res.from} -> ${res.to}, status: ${res.status}).`);
      void handleVerifyTwilioSetup();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Test call failed.');
    } finally {
      setTestingCall(false);
    }
  };

  const loadSecretStatuses = async () => {
    const [twRes, aiRes, intRes] = await Promise.allSettled([
      fetchTwilioStatus(),
      fetchAiStatus(),
      fetchIntegrationEnvStatus(),
    ]);
    if (twRes.status === 'fulfilled') setTwilio(twRes.value);
    if (aiRes.status === 'fulfilled') setAiConfigured(aiRes.value.configured);
    if (intRes.status === 'fulfilled') setIntegrationEnv(intRes.value);
  };

  useEffect(() => {
    if (!isAdminUser(profile)) return;
    fetchWorkspaceSettings()
      .then((ws) => {
        setSettings(ws);
        setCompanyName(
          ws.companyName &&
            ws.companyName !== 'AutoDialer Pro Services' &&
            ws.companyName !== 'Florida Roof Advisors'
            ? ws.companyName
            : 'Renova Restoration & Roofing'
        );
      })
      .catch((err) => toast.error(err instanceof Error ? err.message : 'Unable to load settings.'));
    void loadSecretStatuses();
  }, [profile]);

  const handleRefreshSecrets = async () => {
    setRefreshingSecrets(true);
    try {
      await loadSecretStatuses();
      toast.success('Secret status refreshed.');
    } finally {
      setRefreshingSecrets(false);
    }
  };

  const handleCopySecretName = async (envName: string) => {
    try {
      await navigator.clipboard.writeText(envName);
      setCopiedSecret(envName);
      toast.success(`Copied ${envName}`);
      window.setTimeout(() => setCopiedSecret((prev) => (prev === envName ? null : prev)), 1800);
    } catch {
      toast.error('Clipboard copy blocked.');
    }
  };

  if (!isAdminUser(profile)) {
    return (
      <div className="surface-panel p-8 text-center text-sm text-[var(--text-secondary)]">
        Administrator permissions are required to update workspace settings.
      </div>
    );
  }

  const persist = async (next: {
    aiProvider: AiProviderStyle;
    defaultCallerId: string;
    callerIds: string[];
    tradeId?: TradeId;
    companyName?: string;
    compliance?: ComplianceSettings;
  }) => {
    if (!profile) return;
    setSaving(true);
    try {
      const saved = await saveWorkspaceSettings(profile, {
        ...next,
        tradeId: next.tradeId || settings?.tradeId || 'roofing_solar',
        companyName: next.companyName ?? companyName,
        compliance: next.compliance || settings?.compliance || DEFAULT_COMPLIANCE,
      });
      setSettings(saved);
      setLocalSettings(saved);
      toast.success('Workspace settings saved.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleAddCallerId = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    const cleaned = newNumber.trim();
    if (cleaned.length < 7) {
      toast.error('Enter a valid phone number (e.g. +1 (813) 555-0199).');
      return;
    }
    const nextIds = Array.from(new Set([...settings.callerIds, cleaned]));
    await persist({
      ...settings,
      defaultCallerId: settings.defaultCallerId || cleaned,
      callerIds: nextIds,
    });
    setNewNumber('');
  };

  const handleRemoveCallerId = async (num: string) => {
    if (!settings) return;
    const nextIds = settings.callerIds.filter((c) => c !== num);
    const nextDefault =
      settings.defaultCallerId === num ? nextIds[0] || '' : settings.defaultCallerId;
    await persist({
      ...settings,
      defaultCallerId: nextDefault,
      callerIds: nextIds,
    });
  };

  const compliance = settings?.compliance || DEFAULT_COMPLIANCE;

  return (
    <div className="space-y-6 max-w-5xl">
      <PageHeader
        title="Trade Setup & Compliance"
        subtitle="Switch your business trade module, configure company branding, caller IDs, compliance guardrails, and AI voice coaching."
      />

      {/* Core Trades Business Module Switcher */}
      <section className="surface-panel p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Wrench size={18} className="text-[#8BF000]" />
            <div>
              <h2 className="font-display text-lg font-bold text-[var(--text-primary)]">
                Business Trade Module ({ALL_TRADES.length} Core Trades)
              </h2>
              <p className="text-xs text-[var(--text-secondary)]">
                Automatically adapts call scripts, qualification questions, estimate templates, job
                checklists, and dashboard KPIs.
              </p>
            </div>
          </div>
        </div>

        <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          {ALL_TRADES.map((t) => {
            const active =
              (ALL_TRADES.some((item) => item.id === settings?.tradeId)
                ? settings?.tradeId
                : 'roofing_solar') === t.id;
            return (
              <button
                key={t.id}
                type="button"
                disabled={saving || !settings}
                onClick={() => settings && void persist({ ...settings, tradeId: t.id })}
                className={`rounded-xl border p-3.5 text-left transition-all ${
                  active
                    ? 'bg-[#8BF000] text-[#070A05] border-[#8BF000]'
                    : 'bg-[var(--bg-elevated)] border-[var(--border-subtle)] hover:border-[#8BF000]/50 text-[var(--text-primary)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-display text-sm font-bold truncate">{t.name}</span>
                  <span
                    className={`text-[10px] font-mono font-bold ${
                      active ? 'text-[#070A05]' : 'text-[#8BF000]'
                    }`}
                  >
                    {t.defaultCommissionRate}%
                  </span>
                </div>
                <p
                  className={`text-[11px] mt-1 line-clamp-2 ${
                    active ? 'text-[#070A05]/80' : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {t.tagline}
                </p>
              </button>
            );
          })}
        </div>

        {/* Company Brand Name */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (settings) void persist({ ...settings, companyName });
          }}
          className="pt-3 border-t border-[var(--border-subtle)] flex flex-wrap items-end gap-3"
        >
          <div className="flex-1 min-w-[240px]">
            <label className="field-label flex items-center gap-1.5">
              <Building2 size={13} className="text-[#8BF000]" />
              Company Name (used in scripts, SMS &amp; voicemail drops)
            </label>
            <input
              type="text"
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              className="field-input"
            />
          </div>
          <button type="submit" disabled={saving || !settings} className="btn-primary text-xs">
            Save Brand Name
          </button>
        </form>
      </section>

      {/* Compliance & Calling Controls */}
      <section className="surface-panel p-6 space-y-4">
        <div className="flex items-center gap-2.5">
          <ShieldCheck size={18} className="text-[#8BF000]" />
          <h2 className="font-display text-lg font-bold text-[var(--text-primary)]">
            Compliance &amp; Outbound Controls
          </h2>
        </div>

        {settings && (
          <div className="grid sm:grid-cols-2 gap-4">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="field-label">Calling Hours Start</label>
                <input
                  type="time"
                  value={compliance.callingHoursStart}
                  onChange={(e) =>
                    void persist({
                      ...settings,
                      compliance: { ...compliance, callingHoursStart: e.target.value },
                    })
                  }
                  className="field-input font-mono"
                />
              </div>
              <div>
                <label className="field-label">Calling Hours End</label>
                <input
                  type="time"
                  value={compliance.callingHoursEnd}
                  onChange={(e) =>
                    void persist({
                      ...settings,
                      compliance: { ...compliance, callingHoursEnd: e.target.value },
                    })
                  }
                  className="field-input font-mono"
                />
              </div>
            </div>

            <div className="space-y-2.5">
              {[
                ['enforceDnc', 'Enforce Do-Not-Call (DNC) automatic suppression'] as const,
                ['requireRecordingConsent', 'Show call recording disclosure reminder on connect'] as const,
                ['smsOptOutFooter', 'Require "Reply STOP to opt out" on Mass SMS blasts'] as const,
              ].map(([key, label]) => (
                <label
                  key={key}
                  className="flex items-center gap-2.5 p-2.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] cursor-pointer text-xs text-[var(--text-primary)]"
                >
                  <input
                    type="checkbox"
                    checked={Boolean(compliance[key])}
                    onChange={(e) =>
                      void persist({
                        ...settings,
                        compliance: { ...compliance, [key]: e.target.checked },
                      })
                    }
                    className="accent-[#8BF000] h-4 w-4"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </div>
        )}
      </section>

      <div className="grid lg:grid-cols-2 gap-5">
        {/* Outbound Caller IDs */}
        <section className="surface-panel p-6 space-y-4">
          <div>
            <h2 className="font-display text-lg font-bold text-[var(--text-primary)]">
              Outbound Caller IDs
            </h2>
            <p className="text-xs text-[var(--text-secondary)] mt-1">
              Numbers available to reps in the Multi-Line Power Dialer &amp; Mass Text sender.
            </p>
          </div>

          <form onSubmit={handleAddCallerId} className="flex flex-wrap gap-2">
            <input
              type="tel"
              className="field-input flex-1 min-w-[180px] font-mono text-xs"
              placeholder="+1 (813) 555-0199"
              value={newNumber}
              onChange={(e) => setNewNumber(e.target.value)}
            />
            <button type="submit" disabled={saving} className="btn-primary text-xs">
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
              Add
            </button>
          </form>

          {settings && (
            <ul className="divide-y divide-[var(--border-subtle)] border border-[var(--border-subtle)] rounded-xl overflow-hidden bg-[var(--bg-elevated)]">
              {settings.callerIds.map((num) => {
                const isDefault = settings.defaultCallerId === num;
                return (
                  <li
                    key={num}
                    className="flex items-center justify-between gap-3 px-4 py-3 text-sm"
                  >
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-[var(--text-primary)] tabular-nums text-xs">
                        {num}
                      </span>
                      {isDefault && (
                        <span className="text-[11px] text-[#8BF000] font-bold">Default</span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {!isDefault && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void persist({ ...settings, defaultCallerId: num })}
                          className="btn-secondary !py-1 !px-2.5 text-xs"
                        >
                          Set default
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={saving || settings.callerIds.length <= 1}
                        onClick={() => void handleRemoveCallerId(num)}
                        className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-rose-400 hover:bg-rose-500/10 disabled:opacity-40"
                        title="Remove number"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Voice Engine Status */}
        <section className="surface-panel p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Phone size={17} className="text-[#8BF000]" />
              <h2 className="font-display text-lg font-bold text-[var(--text-primary)]">
                Voice Calling Engine
              </h2>
            </div>
            <span className="text-xs font-bold text-[#8BF000]">
              {twilio?.configured ? 'Twilio Live' : 'Browser Softphone'}
            </span>
          </div>

          {twilio && (
            <>
              <div className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
                {[
                  ['Twilio Account SID', twilio.checks.accountSid],
                  ['Twilio Auth Token', twilio.checks.authToken],
                  ['Twilio API Key & Secret', twilio.checks.apiKey],
                  ['TwiML Voice App SID', twilio.checks.twimlApp],
                  ['Default Twilio Caller ID', twilio.checks.callerId],
                  ['Domain Verification File', Boolean(twilio.domainVerified)],
                ].map(([label, ok]) => (
                  <div key={String(label)} className="flex items-center justify-between py-2.5 text-xs">
                    <span className="flex items-center gap-2 text-[var(--text-primary)]">
                      {ok ? (
                        <CheckCircle2 size={14} className="text-[#8BF000]" />
                      ) : (
                        <Circle size={14} className="text-[var(--text-muted)]" />
                      )}
                      {label}
                    </span>
                    <span className={ok ? 'text-[#8BF000] font-semibold' : 'text-[var(--text-muted)]'}>
                      {ok ? (label === 'Domain Verification File' ? 'Ready' : 'Configured') : 'Optional'}
                    </span>
                  </div>
                ))}
              </div>

              <div className="space-y-2.5 pt-2 border-t border-[var(--border-subtle)] text-[11px]">
                <div className="space-y-1">
                  <div className="font-semibold text-[var(--text-secondary)]">
                    TwiML App Voice Request URL (HTTP POST)
                  </div>
                  <code className="block px-3 py-2 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] font-mono text-[var(--text-primary)] break-all select-all">
                    {twilio.voiceWebhookUrl}
                  </code>
                </div>
                <div className="space-y-1">
                  <div className="font-semibold text-[var(--text-secondary)]">
                    TwiML App Status Callback URL (HTTP POST)
                  </div>
                  <code className="block px-3 py-2 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] font-mono text-[var(--text-primary)] break-all select-all">
                    {twilio.statusCallbackUrl}
                  </code>
                </div>
                {twilio.smsInboundWebhookUrl && (
                  <div className="space-y-1">
                    <div className="font-semibold text-[var(--text-secondary)]">
                      Phone Number Messaging Webhook URL (HTTP POST)
                    </div>
                    <code className="block px-3 py-2 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] font-mono text-[var(--text-primary)] break-all select-all">
                      {twilio.smsInboundWebhookUrl}
                    </code>
                  </div>
                )}
                {twilio.smsStatusCallbackUrl && (
                  <div className="space-y-1">
                    <div className="font-semibold text-[var(--text-secondary)]">
                      SMS Status Callback URL (HTTP POST)
                    </div>
                    <code className="block px-3 py-2 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] font-mono text-[var(--text-primary)] break-all select-all">
                      {twilio.smsStatusCallbackUrl}
                    </code>
                  </div>
                )}
                {twilio.domainVerificationUrl && (
                  <div className="space-y-1">
                    <div className="font-semibold text-[var(--text-secondary)]">
                      Twilio Domain Verification URL
                    </div>
                    <code className="block px-3 py-2 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] font-mono text-[var(--text-primary)] break-all select-all">
                      {twilio.domainVerificationUrl}
                    </code>
                  </div>
                )}
              </div>

              <div className="pt-2 border-t border-[var(--border-subtle)] space-y-3">
                <div className="grid sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => void handleVerifyTwilioSetup()}
                    disabled={verifyingTwilio || !twilio.configured}
                    className="btn-secondary w-full text-xs justify-center"
                  >
                    {verifyingTwilio ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <ShieldCheck size={14} className="text-[#8BF000]" />
                    )}
                    Verify Live Calling
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSyncTwimlApp()}
                    disabled={syncingTwimlApp || !twilio.configured}
                    className="btn-primary w-full text-xs justify-center"
                  >
                    {syncingTwimlApp ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <RefreshCw size={14} />
                    )}
                    Auto-Fix TwiML App URLs
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => void handleSyncNumberWebhooks()}
                  disabled={syncingNumberWebhooks || !twilio.configured}
                  className="btn-secondary w-full text-xs justify-center"
                >
                  {syncingNumberWebhooks ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <RefreshCw size={14} className="text-[#8BF000]" />
                  )}
                  Auto-Fix Number SMS Webhooks
                </button>

                <form onSubmit={handleSendTestCall} className="flex flex-wrap gap-2">
                  <input
                    type="tel"
                    value={testCallTo}
                    onChange={(e) => setTestCallTo(e.target.value)}
                    placeholder="Test call to your phone: +1 (555) 234-5678"
                    className="field-input flex-1 min-w-[180px] font-mono text-xs"
                  />
                  <button
                    type="submit"
                    disabled={testingCall || !twilio.configured}
                    className="btn-secondary text-xs shrink-0"
                  >
                    {testingCall ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Phone size={14} className="text-[#8BF000]" />
                    )}
                    Send Test Call
                  </button>
                </form>

                {twilioVerify && (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5 space-y-2.5 text-[11px]">
                    {[
                      { label: 'Twilio Account', item: twilioVerify.account },
                      { label: 'API Key & Secret', item: twilioVerify.apiKey },
                      { label: 'TwiML App Voice URL', item: twilioVerify.twimlApp },
                      { label: 'Verified Caller ID', item: twilioVerify.callerId },
                      ...(twilioVerify.smsWebhook
                        ? [{ label: 'SMS Inbound Webhook', item: twilioVerify.smsWebhook }]
                        : []),
                    ].map(({ label, item }) => (
                      <div key={label} className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-semibold text-[var(--text-primary)]">{label}</div>
                          <div className="text-[var(--text-muted)] break-all">{item.message}</div>
                        </div>
                        <span
                          className={`shrink-0 font-bold ${
                            item.ok ? 'text-[#8BF000]' : 'text-amber-400'
                          }`}
                        >
                          {item.ok ? 'Pass' : 'Check'}
                        </span>
                      </div>
                    ))}

                    {twilioVerify.smsWebhook?.numbers && twilioVerify.smsWebhook.numbers.length > 0 && (
                      <div className="pt-2 border-t border-[var(--border-subtle)] space-y-1.5">
                        <div className="font-semibold text-[var(--text-primary)]">
                          Twilio Number SMS Status ({twilioVerify.smsWebhook.numbers.length})
                        </div>
                        {twilioVerify.smsWebhook.numbers.map((num) => (
                          <div key={num.sid || num.number} className="flex items-start justify-between gap-2 text-[10px]">
                            <div className="min-w-0">
                              <div className="font-mono font-semibold text-[var(--text-primary)]">
                                {num.number}
                              </div>
                              <div className="text-[var(--text-muted)] break-all">
                                {num.ok
                                  ? `${num.smsUrl} (${num.smsMethod})`
                                  : num.issue}
                              </div>
                            </div>
                            <span
                              className={`shrink-0 font-bold ${
                                num.ok ? 'text-[#8BF000]' : 'text-amber-400'
                              }`}
                            >
                              {num.ok ? 'Pass' : 'Fix'}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {twilioVerify.recentAlerts && twilioVerify.recentAlerts.length > 0 && (
                      <div className="pt-2 border-t border-[var(--border-subtle)] space-y-1.5">
                        <div className="font-semibold text-amber-400">
                          Recent Twilio Debugger Alerts ({twilioVerify.recentAlerts.length})
                        </div>
                        {twilioVerify.recentAlerts.map((alert, idx) => (
                          <div
                            key={`${alert.errorCode}-${idx}`}
                            className="rounded-lg bg-amber-500/10 border border-amber-500/25 px-2.5 py-1.5 space-y-0.5"
                          >
                            <div className="flex items-center justify-between gap-2 font-mono">
                              <span className="font-bold text-amber-300">
                                Error {alert.errorCode || 'N/A'}
                              </span>
                              <span className="text-[10px] text-[var(--text-muted)]">
                                {alert.dateGenerated}
                              </span>
                            </div>
                            <div className="text-[var(--text-primary)] break-words">
                              {alert.alertText || 'No alert text provided.'}
                            </div>
                            {alert.requestUrl && (
                              <div className="font-mono text-[10px] text-[var(--text-muted)] break-all">
                                {alert.requestUrl}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {twilioVerify.recentCalls && twilioVerify.recentCalls.length > 0 && (
                      <div className="pt-2 border-t border-[var(--border-subtle)] space-y-1.5">
                        <div className="font-semibold text-[var(--text-primary)]">
                          Recent Twilio Calls ({twilioVerify.recentCalls.length})
                        </div>
                        {twilioVerify.recentCalls.map((call) => (
                          <div
                            key={call.sid}
                            className="flex items-center justify-between gap-2 font-mono text-[10px] text-[var(--text-secondary)]"
                          >
                            <span className="truncate">
                              {call.from || 'client'} → {call.to || 'unknown'}
                            </span>
                            <span className="shrink-0 text-[var(--text-primary)] font-semibold">
                              {call.status} ({call.duration}s)
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Server Secrets & API Key Readiness */}
      <section className="surface-panel p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <KeyRound size={18} className="text-[#8BF000] mt-0.5 shrink-0" />
            <div>
              <h2 className="font-display text-lg font-bold text-[var(--text-primary)]">
                API &amp; Twilio Credentials (Server Secrets)
              </h2>
              <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                For security, raw API keys and Twilio auth tokens are stored only in{' '}
                <strong>Settings &gt; Secrets</strong> — never entered in this web form or saved in
                the database. Click any name below to copy it.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleRefreshSecrets()}
            disabled={refreshingSecrets}
            className="btn-secondary text-xs !py-1.5"
          >
            {refreshingSecrets ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <RefreshCw size={13} />
            )}
            Refresh Status
          </button>
        </div>

        <div className="grid md:grid-cols-3 gap-4">
          {[
            {
              group: 'Twilio Voice & SMS',
              hint: 'Live calling, TwiML webhooks & Mass SMS',
              rows: [
                { name: 'TWILIO_ACCOUNT_SID', ok: Boolean(twilio?.checks.accountSid) },
                { name: 'TWILIO_AUTH_TOKEN', ok: Boolean(twilio?.checks.authToken) },
                { name: 'TWILIO_API_KEY', ok: Boolean(twilio?.checks.apiKey) },
                { name: 'TWILIO_API_SECRET', ok: Boolean(twilio?.checks.apiKey) },
                { name: 'TWILIO_TWIML_APP_SID', ok: Boolean(twilio?.checks.twimlApp) },
                { name: 'TWILIO_CALLER_ID', ok: Boolean(twilio?.checks.callerId) },
              ],
            },
            {
              group: 'AI & Google Maps',
              hint: 'AI Jarvis, talking points & live map pins',
              rows: [
                { name: 'GEMINI_API_KEY', ok: Boolean(aiConfigured) },
                {
                  name: 'VITE_GOOGLE_MAPS_API_KEY',
                  ok: Boolean(import.meta.env.VITE_GOOGLE_MAPS_API_KEY),
                },
              ],
            },
            {
              group: 'CRM & Canvassing APIs',
              hint: 'External webhook auth & outbound sync',
              linkTo: '/integrations?tab=crm',
              linkLabel: 'Open API Hub',
              rows: [
                { name: 'CRM_API_KEY', ok: Boolean(integrationEnv?.crm.apiKeyConfigured) },
                {
                  name: 'CRM_WEBHOOK_SECRET',
                  ok: Boolean(integrationEnv?.crm.webhookSecretConfigured),
                },
                {
                  name: 'CANVASSING_API_KEY',
                  ok: Boolean(integrationEnv?.canvassing.apiKeyConfigured),
                },
                {
                  name: 'CANVASSING_WEBHOOK_SECRET',
                  ok: Boolean(integrationEnv?.canvassing.webhookSecretConfigured),
                },
              ],
            },
          ].map((section) => (
            <div
              key={section.group}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="font-display text-sm font-bold text-[var(--text-primary)]">
                    {section.group}
                  </h3>
                  <p className="text-[11px] text-[var(--text-muted)]">{section.hint}</p>
                </div>
                {section.linkTo && (
                  <Link
                    to={section.linkTo}
                    className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-[#8BF000] hover:underline shrink-0"
                  >
                    {section.linkLabel}
                    <ArrowUpRight size={12} />
                  </Link>
                )}
              </div>

              <ul className="divide-y divide-[var(--border-subtle)]">
                {section.rows.map((row) => (
                  <li
                    key={row.name}
                    className="flex items-center justify-between gap-2 py-2 text-[11px]"
                  >
                    <button
                      type="button"
                      onClick={() => void handleCopySecretName(row.name)}
                      className="inline-flex items-center gap-1.5 font-mono text-[var(--text-primary)] hover:text-[#8BF000] truncate text-left"
                      title={`Copy ${row.name}`}
                    >
                      {copiedSecret === row.name ? (
                        <Check size={12} className="text-[#8BF000] shrink-0" />
                      ) : (
                        <Copy size={11} className="text-[var(--text-muted)] shrink-0" />
                      )}
                      <span className="truncate">{row.name}</span>
                    </button>
                    <span
                      className={`shrink-0 font-semibold ${
                        row.ok ? 'text-[#8BF000]' : 'text-amber-400'
                      }`}
                    >
                      {row.ok ? 'Set' : 'Not set'}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>

      {/* AI Assistant Settings */}
      <section className="surface-panel p-6 space-y-4">
        <div className="flex items-center gap-2">
          <Sparkles size={17} className="text-[#8BF000]" />
          <h2 className="font-display text-lg font-bold text-[var(--text-primary)]">
            AI Call Assistant Style
          </h2>
        </div>

        {settings && (
          <div className="grid sm:grid-cols-2 gap-3">
            {AI_OPTIONS.map((opt) => {
              const active = settings.aiProvider === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  disabled={saving}
                  onClick={() => void persist({ ...settings, aiProvider: opt.key })}
                  className={`rounded-xl border p-4 text-left transition-colors ${
                    active
                      ? 'border-[#8BF000] bg-[#8BF000]/10'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[#8BF000]/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-sm text-[var(--text-primary)]">
                      {opt.label}
                    </span>
                    {active && <span className="text-xs text-[#8BF000] font-bold">Active</span>}
                  </div>
                  <p className="mt-1.5 text-xs text-[var(--text-secondary)] leading-relaxed">
                    {opt.description}
                  </p>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
