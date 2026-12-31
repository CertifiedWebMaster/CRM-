import { Fragment, useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  MessageSquare,
  PhoneIncoming,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  twilioVoiceClient,
  type TwilioWebhookCategory,
  type TwilioWebhookEvent,
  type TwilioWebhookLogsResponse,
} from '../lib/twilioVoice';

const CATEGORY_META: Record<
  TwilioWebhookCategory,
  { label: string; badgeCls: string; icon: typeof PhoneIncoming }
> = {
  voice: {
    label: 'Voice Call',
    badgeCls: 'bg-[#8BF000]/15 text-[#8BF000] border-[#8BF000]/30',
    icon: PhoneIncoming,
  },
  voice_status: {
    label: 'Voice Status',
    badgeCls: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
    icon: Activity,
  },
  sms_inbound: {
    label: 'SMS Inbound',
    badgeCls: 'bg-teal-500/15 text-teal-400 border-teal-500/30',
    icon: MessageSquare,
  },
  sms_status: {
    label: 'SMS Status',
    badgeCls: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
    icon: Activity,
  },
};

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function getHttpBadgeCls(statusCode: number): string {
  if (statusCode >= 500) return 'bg-rose-500/20 text-rose-300 border-rose-500/35';
  if (statusCode >= 400) return 'bg-rose-500/15 text-rose-400 border-rose-500/30';
  if (statusCode >= 300) return 'bg-amber-500/15 text-amber-400 border-amber-500/30';
  return 'bg-[#8BF000]/15 text-[#8BF000] border-[#8BF000]/30';
}

export function TwilioWebhookLogsPanel() {
  const [data, setData] = useState<TwilioWebhookLogsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const [category, setCategory] = useState<'all' | TwilioWebhookCategory>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'ok' | 'error'>('all');
  const [search, setSearch] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  const loadLogs = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) setRefreshing(true);
      try {
        const res = await twilioVoiceClient.fetchWebhookLogs({
          category,
          status: statusFilter,
          q: search,
          limit: 150,
        });
        setData(res);
        setError('');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load Twilio webhook logs.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [category, search, statusFilter]
  );

  useEffect(() => {
    void loadLogs({ silent: Boolean(data) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, statusFilter, search]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      void loadLogs({ silent: true });
    }, 5000);
    return () => window.clearInterval(id);
  }, [autoRefresh, loadLogs]);

  const handleCopy = async (key: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      toast.success(`Copied ${label}`);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      toast.error('Clipboard copy was blocked by your browser.');
    }
  };

  const handleClear = async () => {
    setClearing(true);
    try {
      const count = await twilioVoiceClient.clearWebhookLogs();
      setConfirmClear(false);
      setExpandedId(null);
      toast.success(`Cleared ${count} webhook log event${count === 1 ? '' : 's'}.`);
      await loadLogs({ silent: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to clear webhook logs.');
    } finally {
      setClearing(false);
    }
  };

  const events: TwilioWebhookEvent[] = data?.events || [];
  const counts = data?.counts || {
    voice: 0,
    voiceStatus: 0,
    smsInbound: 0,
    smsStatus: 0,
    errors: 0,
  };

  const webhookUrls = [
    { key: 'voice', label: 'Voice Request URL (POST/GET)', url: data?.urls.voice || '' },
    { key: 'voiceStatus', label: 'Voice Status Callback (POST)', url: data?.urls.voiceStatus || '' },
    { key: 'smsInbound', label: 'Inbound SMS URL (POST)', url: data?.urls.smsInbound || '' },
    { key: 'smsStatus', label: 'SMS Status Callback (POST)', url: data?.urls.smsStatus || '' },
  ];

  return (
    <div className="space-y-5">
      {/* Header & Live Endpoints */}
      <section className="surface-panel p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-lg font-bold text-[var(--text-primary)]">
              Twilio Incoming Call &amp; SMS Webhook Logs
            </h2>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5">
              Live server feed of incoming Twilio voice calls, call status callbacks, inbound SMS,
              and delivery updates with HTTP status codes, signature verification, and sanitized
              payloads (retains the latest 200 events in memory).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer select-none px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="accent-[#8BF000] h-3.5 w-3.5"
              />
              <span>Auto-refresh (5s)</span>
            </label>
            <button
              type="button"
              onClick={() => void loadLogs()}
              disabled={refreshing}
              className="btn-secondary text-xs !py-1.5"
            >
              <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} />
              Refresh
            </button>
            {!confirmClear ? (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                disabled={events.length === 0 && (data?.total || 0) === 0}
                className="btn-secondary text-xs !py-1.5 hover:!border-rose-500/50 hover:!text-rose-400"
              >
                <Trash2 size={13} />
                Clear
              </button>
            ) : (
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleClear()}
                  disabled={clearing}
                  className="px-3 py-1.5 rounded-lg bg-rose-500 text-white text-xs font-bold hover:bg-rose-400 disabled:opacity-60 inline-flex items-center gap-1"
                >
                  {clearing && <Loader2 size={12} className="animate-spin" />}
                  Confirm Clear
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  className="btn-secondary text-xs !py-1.5"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Copyable Webhook Endpoints */}
        <div className="grid md:grid-cols-2 gap-2.5 pt-2 border-t border-[var(--border-subtle)]">
          {webhookUrls.map((item) => (
            <div
              key={item.key}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 flex items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  {item.label}
                </div>
                <div className="font-mono text-[11px] text-[var(--text-primary)] truncate">
                  {item.url || 'Loading...'}
                </div>
              </div>
              <button
                type="button"
                disabled={!item.url}
                onClick={() => void handleCopy(item.key, item.url, item.label)}
                className="shrink-0 inline-flex items-center gap-1 text-[11px] font-semibold text-[#8BF000] hover:underline disabled:opacity-40"
              >
                {copiedKey === item.key ? <Check size={12} /> : <Copy size={12} />}
                {copiedKey === item.key ? 'Copied' : 'Copy'}
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* Summary Counters */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        {[
          { label: 'Total Events', value: data?.total ?? 0, accent: 'text-[var(--text-primary)]' },
          { label: 'Voice Requests', value: counts.voice, accent: 'text-[#8BF000]' },
          { label: 'Voice Status', value: counts.voiceStatus, accent: 'text-sky-400' },
          {
            label: 'SMS Events',
            value: counts.smsInbound + counts.smsStatus,
            accent: 'text-teal-400',
          },
          {
            label: 'HTTP Errors (4xx/5xx)',
            value: counts.errors,
            accent: counts.errors > 0 ? 'text-rose-400' : 'text-[var(--text-muted)]',
          },
        ].map((stat) => (
          <div key={stat.label} className="surface-panel px-4 py-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
              {stat.label}
            </div>
            <div className={`font-display text-2xl font-extrabold mt-0.5 tabular-nums ${stat.accent}`}>
              {stat.value}
            </div>
          </div>
        ))}
      </div>

      {/* Filters */}
      <section className="surface-panel p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search
            size={14}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)] pointer-events-none"
          />
          <input
            type="text"
            className="field-input pl-9 text-xs"
            placeholder="Filter by CallSid, MessageSid, phone number, or payload text..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <select
          className="field-input text-xs w-auto min-w-[155px]"
          value={category}
          onChange={(e) => setCategory(e.target.value as 'all' | TwilioWebhookCategory)}
          aria-label="Filter by event type"
        >
          <option value="all">All Event Types</option>
          <option value="voice">Voice Call</option>
          <option value="voice_status">Voice Status</option>
          <option value="sms_inbound">SMS Inbound</option>
          <option value="sms_status">SMS Status</option>
        </select>

        <select
          className="field-input text-xs w-auto min-w-[140px]"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as 'all' | 'ok' | 'error')}
          aria-label="Filter by HTTP status"
        >
          <option value="all">All Statuses</option>
          <option value="ok">2xx Success</option>
          <option value="error">4xx / 5xx Errors</option>
        </select>
      </section>

      {error && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-300 flex items-center gap-2">
          <XCircle size={15} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Logs Table */}
      <section className="surface-panel overflow-hidden">
        {loading ? (
          <div className="p-10 flex items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
            <Loader2 size={15} className="animate-spin text-[#8BF000]" />
            Loading live Twilio webhook events...
          </div>
        ) : events.length === 0 ? (
          <div className="p-10 text-center space-y-1.5">
            <div className="text-sm font-semibold text-[var(--text-primary)]">
              No Twilio webhook events recorded yet
            </div>
            <p className="text-xs text-[var(--text-muted)] max-w-md mx-auto">
              Place a test outbound call or send an SMS to your Twilio number configured with the
              URLs above—every incoming voice, SMS, status callback, and signature check appears
              here live.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[var(--bg-elevated)] text-[10px] uppercase tracking-wider text-[var(--text-muted)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2.5 pl-4 pr-2 w-8" />
                  <th className="py-2.5 pr-3">Time</th>
                  <th className="py-2.5 pr-3">Type</th>
                  <th className="py-2.5 pr-3">Status</th>
                  <th className="py-2.5 pr-3">Signature</th>
                  <th className="py-2.5 pr-3">From → To</th>
                  <th className="py-2.5 pr-4">Summary &amp; SID</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {events.map((ev) => {
                  const meta = CATEGORY_META[ev.category];
                  const Icon = meta.icon;
                  const expanded = expandedId === ev.id;
                  const sid = ev.callSid || ev.messageSid;
                  const payloadJson = JSON.stringify(ev.payload, null, 2);

                  return (
                    <Fragment key={ev.id}>
                      <tr
                        onClick={() => setExpandedId(expanded ? null : ev.id)}
                        className="hover:bg-[var(--bg-elevated)]/60 cursor-pointer transition-colors"
                      >
                        <td className="py-3 pl-4 pr-2 text-[var(--text-muted)]">
                          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </td>
                        <td className="py-3 pr-3 whitespace-nowrap font-mono text-[11px] text-[var(--text-secondary)]">
                          {formatTime(ev.timestamp)}
                        </td>
                        <td className="py-3 pr-3 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${meta.badgeCls}`}
                          >
                            <Icon size={11} />
                            {meta.label}
                          </span>
                        </td>
                        <td className="py-3 pr-3 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[11px] font-bold border ${getHttpBadgeCls(
                              ev.statusCode
                            )}`}
                          >
                            <span>{ev.method}</span>
                            <span>{ev.statusCode}</span>
                          </span>
                        </td>
                        <td className="py-3 pr-3 whitespace-nowrap">
                          {ev.signatureValid === true ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#8BF000]">
                              <ShieldCheck size={12} />
                              Verified
                            </span>
                          ) : ev.signatureValid === false ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-400">
                              <ShieldAlert size={12} />
                              Failed
                            </span>
                          ) : (
                            <span className="text-[11px] text-[var(--text-muted)]">Unset</span>
                          )}
                        </td>
                        <td className="py-3 pr-3 font-mono text-[11px] text-[var(--text-secondary)] whitespace-nowrap">
                          {ev.from || ev.to ? `${ev.from || '—'} → ${ev.to || '—'}` : '—'}
                        </td>
                        <td className="py-3 pr-4 min-w-[220px]">
                          <div className="text-[var(--text-primary)] font-medium truncate max-w-[340px]">
                            {ev.summary}
                          </div>
                          {sid && (
                            <div className="font-mono text-[10px] text-[var(--text-muted)] mt-0.5">
                              {sid}
                            </div>
                          )}
                        </td>
                      </tr>
                      {expanded && (
                        <tr key={`${ev.id}-payload`} className="bg-[#070A05]/70">
                          <td colSpan={7} className="px-6 py-4 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="text-[11px] font-mono text-[var(--text-muted)]">
                                Path: <span className="text-[var(--text-primary)]">{ev.path}</span>
                                {ev.eventStatus && (
                                  <>
                                    <span className="mx-2">·</span>
                                    Event Status:{' '}
                                    <span className="text-[#8BF000]">{ev.eventStatus}</span>
                                  </>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleCopy(`payload-${ev.id}`, payloadJson, 'payload JSON');
                                }}
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#8BF000] hover:underline"
                              >
                                {copiedKey === `payload-${ev.id}` ? (
                                  <Check size={12} />
                                ) : (
                                  <Copy size={12} />
                                )}
                                {copiedKey === `payload-${ev.id}` ? 'Copied' : 'Copy Payload JSON'}
                              </button>
                            </div>
                            <pre className="rounded-xl bg-[#070A05] border border-[var(--border-subtle)] p-3.5 text-[11px] font-mono text-slate-200 overflow-x-auto max-h-80 leading-relaxed">
                              {payloadJson}
                            </pre>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
