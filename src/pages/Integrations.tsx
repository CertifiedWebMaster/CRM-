import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  PhoneCall,
  MapPin,
  Sparkles,
  CalendarDays,
  FileSpreadsheet,
  CreditCard,
  CheckCircle2,
  ArrowUpRight,
  Table2,
  Building2,
  MapPinned,
  PlugZap,
  Loader2,
  Activity,
} from 'lucide-react';
import { fetchTwilioStatus, type TwilioStatusResponse } from '../lib/ai';
import { useAuth } from '../lib/auth';
import {
  fetchExternalIntegrations,
  fetchIntegrationSyncLogs,
  fetchLists,
} from '../lib/db';
import { getWorkspaceAccessToken } from '../lib/firebase';
import { fetchIntegrationEnvStatus } from '../lib/integrations';
import {
  buildDefaultIntegration,
  type DialList,
  type ExternalIntegration,
  type IntegrationEnvStatus,
  type IntegrationSyncLog,
} from '../types';
import { PageHeader } from '../components/PageHeader';
import { ApiIntegrationPanel } from '../components/ApiIntegrationPanel';
import { TwilioWebhookLogsPanel } from '../components/TwilioWebhookLogsPanel';

type IntegrationsTab = 'services' | 'crm' | 'canvassing' | 'twilio_logs';

function parseTab(value: string | null): IntegrationsTab {
  if (value === 'crm' || value === 'canvassing' || value === 'twilio_logs') return value;
  return 'services';
}

export function Integrations() {
  const navigate = useNavigate();
  const { profile } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = parseTab(searchParams.get('tab'));

  const [twilio, setTwilio] = useState<TwilioStatusResponse | null>(null);
  const [crmConfig, setCrmConfig] = useState<ExternalIntegration>(() =>
    buildDefaultIntegration('crm')
  );
  const [canvConfig, setCanvConfig] = useState<ExternalIntegration>(() =>
    buildDefaultIntegration('canvassing')
  );
  const [envStatus, setEnvStatus] = useState<IntegrationEnvStatus | null>(null);
  const [logs, setLogs] = useState<IntegrationSyncLog[]>([]);
  const [lists, setLists] = useState<DialList[]>([]);
  const [loadingApis, setLoadingApis] = useState(true);

  useEffect(() => {
    fetchTwilioStatus()
      .then(setTwilio)
      .catch(() => setTwilio(null));
  }, []);

  useEffect(() => {
    if (!profile) return;
    let active = true;
    setLoadingApis(true);
    Promise.allSettled([
      fetchExternalIntegrations(),
      fetchIntegrationEnvStatus(),
      fetchIntegrationSyncLogs(undefined, 60),
      fetchLists(profile),
    ]).then(([configsRes, envRes, logsRes, listsRes]) => {
      if (!active) return;
      if (configsRes.status === 'fulfilled') {
        setCrmConfig(configsRes.value.crm);
        setCanvConfig(configsRes.value.canvassing);
      }
      if (envRes.status === 'fulfilled') {
        setEnvStatus(envRes.value);
      }
      if (logsRes.status === 'fulfilled') {
        setLogs(logsRes.value);
      }
      if (listsRes.status === 'fulfilled') {
        setLists(listsRes.value);
      }
      setLoadingApis(false);
    });
    return () => {
      active = false;
    };
  }, [profile]);

  const setActiveTab = (tab: IntegrationsTab) => {
    const next = new URLSearchParams(searchParams);
    if (tab === 'services') {
      next.delete('tab');
    } else {
      next.set('tab', tab);
    }
    setSearchParams(next, { replace: true });
  };

  const hasMapsKey = Boolean(import.meta.env.VITE_GOOGLE_MAPS_API_KEY);
  const hasSheetsToken = Boolean(getWorkspaceAccessToken());

  const cards = [
    {
      name: 'External CRM API',
      category: 'Bi-Directional CRM Sync',
      status: crmConfig.enabled ? `${crmConfig.providerName} Active` : 'Configure API',
      active: crmConfig.enabled,
      description:
        'Connect JobNimbus, AccuLynx, GoHighLevel, HubSpot, Salesforce, or any REST CRM webhook with field mapping and payload import.',
      icon: Building2,
      actionLabel: 'Open CRM API Tab',
      onClick: () => setActiveTab('crm'),
    },
    {
      name: 'Canvassing Tool API',
      category: 'Field Door-Knock Sync',
      status: canvConfig.enabled ? `${canvConfig.providerName} Active` : 'Configure API',
      active: canvConfig.enabled,
      description:
        'Ingest SalesRabbit, SPOTIO, Knockio, Badger Maps, or custom door-knock pins with GPS coords and disposition filters.',
      icon: MapPinned,
      actionLabel: 'Open Canvassing API Tab',
      onClick: () => setActiveTab('canvassing'),
    },
    {
      name: 'Google Sheets & Drive',
      category: 'Spreadsheet Sync',
      status: hasSheetsToken ? 'Connected' : 'Click to Connect',
      active: hasSheetsToken,
      description:
        'Browse Drive spreadsheets, import leads and calling lists directly into the dialer, and export CRM data with confirmation.',
      icon: Table2,
      actionLabel: 'Open Google Sheets',
      onClick: () => navigate('/google-sheets'),
    },
    {
      name: 'Twilio Voice & Mass SMS',
      category: 'Telephony & Messaging',
      status: twilio?.configured ? 'Connected (Live)' : 'Built-In Softphone Active',
      active: true,
      description:
        'Multi-line outbound voice dialing, TwiML webhooks, voicemail drop, and bulk SMS marketing delivery.',
      icon: PhoneCall,
      actionLabel: 'Configure Caller IDs',
      onClick: () => navigate('/settings'),
    },
    {
      name: 'Google Maps Platform',
      category: 'Satellite & Territory Intel',
      status: hasMapsKey ? 'Connected' : 'Pending Key',
      active: hasMapsKey,
      description:
        'Interactive satellite property pins, address geocoding, roof/property dossiers, and territory coverage.',
      icon: MapPin,
      actionLabel: 'Open Live Map',
      onClick: () => navigate('/map'),
    },
    {
      name: 'Gemini AI Jarvis & Call Coach',
      category: 'Sales Intelligence',
      status: 'Active',
      active: true,
      description:
        'Live talking points, real-time objection rebuttals, automated call summaries, SMS copywriter, and Jarvis Q&A.',
      icon: Sparkles,
      actionLabel: 'Open AI Jarvis',
      onClick: () => navigate('/jarvis'),
    },
    {
      name: 'Google & Apple Calendar (.ICS)',
      category: 'Scheduling & Dispatch',
      status: 'Ready',
      active: true,
      description:
        'One-click .ICS export for appointments, callbacks, and crew field dispatches directly from Calendar.',
      icon: CalendarDays,
      actionLabel: 'Open Calendar',
      onClick: () => navigate('/calendar'),
    },
    {
      name: 'CSV Lead Lists & CRM Sync',
      category: 'Data Pipeline',
      status: 'Active',
      active: true,
      description:
        'Bulk upload homeowner CSV lists with automatic phone normalization, geocoding, and property detail mapping.',
      icon: FileSpreadsheet,
      actionLabel: 'Manage Lists',
      onClick: () => navigate('/lists'),
    },
    {
      name: 'Deposits, Invoicing & Payouts',
      category: 'Billing & Commissions',
      status: 'Built-In Tracker',
      active: true,
      description:
        'Track proposal deposits, paid job invoices, and rep commission payouts across every trade workflow.',
      icon: CreditCard,
      actionLabel: 'Open Estimates',
      onClick: () => navigate('/estimates'),
    },
  ];

  const tabs: Array<{
    id: IntegrationsTab;
    label: string;
    icon: typeof PlugZap;
    badge?: string;
    badgeActive?: boolean;
  }> = [
    { id: 'services', label: 'Connected Services', icon: PlugZap },
    {
      id: 'crm',
      label: 'CRM API',
      icon: Building2,
      badge: crmConfig.enabled ? 'ON' : undefined,
      badgeActive: crmConfig.enabled,
    },
    {
      id: 'canvassing',
      label: 'Canvassing Tool API',
      icon: MapPinned,
      badge: canvConfig.enabled ? 'ON' : undefined,
      badgeActive: canvConfig.enabled,
    },
    {
      id: 'twilio_logs',
      label: 'Twilio Webhooks',
      icon: Activity,
      badge: twilio?.configured ? 'LIVE' : undefined,
      badgeActive: Boolean(twilio?.configured),
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Integrations & API Hub"
        subtitle="Manage connected modules, external CRM webhooks, and field canvassing tool APIs."
      />

      {/* Tabs */}
      <div
        role="tablist"
        aria-label="Integrations sections"
        className="flex flex-wrap gap-2 border-b border-[var(--border-subtle)] pb-3"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all border ${
                isActive
                  ? 'bg-[#8BF000] text-[#070A05] border-[#8BF000]'
                  : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:border-[#8BF000]/45 hover:text-[var(--text-primary)]'
              }`}
            >
              <Icon size={14} />
              <span>{tab.label}</span>
              {tab.badge && (
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                    isActive
                      ? 'bg-[#070A05]/15 text-[#070A05]'
                      : tab.badgeActive
                        ? 'bg-[#8BF000]/15 text-[#8BF000]'
                        : 'bg-slate-500/20 text-[var(--text-muted)]'
                  }`}
                >
                  {tab.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {activeTab === 'services' && (
        <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-4">
          {cards.map((item) => {
            const Icon = item.icon;
            return (
              <article
                key={item.name}
                className="surface-panel p-5 flex flex-col justify-between gap-4"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <span className="h-10 w-10 rounded-xl bg-[#8BF000] text-[#070A05] flex items-center justify-center shrink-0">
                      <Icon size={18} />
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 text-[11px] font-bold px-2.5 py-1 rounded-full ${
                        item.active
                          ? 'bg-[#8BF000]/15 text-[#8BF000]'
                          : 'bg-amber-500/15 text-amber-400'
                      }`}
                    >
                      <CheckCircle2 size={12} />
                      {item.status}
                    </span>
                  </div>
                  <div>
                    <div className="text-[11px] font-semibold text-[var(--text-muted)]">
                      {item.category}
                    </div>
                    <h3 className="font-display text-base font-bold text-[var(--text-primary)] mt-0.5">
                      {item.name}
                    </h3>
                    <p className="text-xs text-[var(--text-secondary)] mt-1.5 leading-relaxed">
                      {item.description}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={item.onClick}
                  className="btn-secondary w-full text-xs !py-2 justify-between"
                >
                  <span>{item.actionLabel}</span>
                  <ArrowUpRight size={14} className="text-[#8BF000]" />
                </button>
              </article>
            );
          })}
        </div>
      )}

      {activeTab === 'twilio_logs' && <TwilioWebhookLogsPanel />}

      {(activeTab === 'crm' || activeTab === 'canvassing') &&
        (loadingApis || !profile ? (
          <div className="surface-panel p-10 flex items-center justify-center gap-2 text-sm text-[var(--text-secondary)]">
            <Loader2 size={16} className="animate-spin text-[#8BF000]" />
            Loading {activeTab === 'crm' ? 'CRM' : 'Canvassing Tool'} API configuration...
          </div>
        ) : (
          <ApiIntegrationPanel
            kind={activeTab}
            profile={profile}
            config={activeTab === 'crm' ? crmConfig : canvConfig}
            envStatus={envStatus}
            lists={lists}
            logs={logs.filter((l) => l.category === activeTab)}
            onConfigSaved={(next) => {
              if (next.category === 'crm') setCrmConfig(next);
              else setCanvConfig(next);
            }}
            onLogAdded={(log) => setLogs((prev) => [log, ...prev])}
          />
        ))}
    </div>
  );
}
