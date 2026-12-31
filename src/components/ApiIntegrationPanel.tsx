import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Copy,
  Database,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  Trash2,
  Upload,
  Webhook,
  XCircle,
  AlertTriangle,
} from 'lucide-react';
import {
  CANVASSING_PROVIDER_PRESETS,
  CRM_PROVIDER_PRESETS,
  DEFAULT_CANVASSING_EVENTS,
  DEFAULT_CRM_EVENTS,
  DEFAULT_QUALIFIED_DISPOSITIONS,
  type DialList,
  type ExternalIntegration,
  type ExternalIntegrationKind,
  type IntegrationAuthType,
  type IntegrationEnvStatus,
  type IntegrationProviderPreset,
  type IntegrationSyncLog,
  type IntegrationSyncMode,
  type PipelineStage,
  type UserProfile,
} from '../types';
import {
  addContactToList,
  createIntegrationSyncLog,
  createLead,
  saveExternalIntegration,
} from '../lib/db';
import {
  mapExternalPayload,
  pushExternalWebhookTest,
  testExternalIntegration,
  type NormalizedExternalRecord,
} from '../lib/integrations';
import { PIPELINE_STAGES } from '../lib/rbac';

interface ApiIntegrationPanelProps {
  kind: ExternalIntegrationKind;
  profile: UserProfile;
  config: ExternalIntegration;
  envStatus: IntegrationEnvStatus | null;
  lists: DialList[];
  logs: IntegrationSyncLog[];
  onConfigSaved: (next: ExternalIntegration) => void;
  onLogAdded: (log: IntegrationSyncLog) => void;
}

type ImportDestination = 'leads' | 'list' | 'both';

function formatDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function buildSamplePayload(kind: ExternalIntegrationKind, providerId: string): string {
  if (kind === 'canvassing') {
    const sample =
      providerId === 'salesrabbit'
        ? [
            {
              firstName: 'Marcus Delgado',
              phonePrimary: '(386) 555-0148',
              email: 'marcus.delgado@example.com',
              street1: '412 Ridgewood Ave, Edgewater, FL 32132',
              latitude: 28.9888,
              longitude: -80.9022,
              notes: 'Visible lifted shingles on south slope, asked for free inspection.',
              status: 'appointment_set',
              userName: 'Jordan Fields',
              appointment: '2026-01-14T14:30',
            },
          ]
        : [
            {
              name: 'Marcus Delgado',
              phone: '(386) 555-0148',
              email: 'marcus.delgado@example.com',
              address: '412 Ridgewood Ave, Edgewater, FL 32132',
              lat: 28.9888,
              lng: -80.9022,
              notes: 'Homeowner noted leak near chimney after last storm.',
              disposition: 'interested',
              repName: 'Jordan Fields',
              appointmentAt: '2026-01-14T14:30',
            },
          ];
    return JSON.stringify(sample, null, 2);
  }

  const sample =
    providerId === 'jobnimbus'
      ? [
          {
            display_name: 'Elena Morales',
            mobile_phone: '(407) 555-0192',
            email: 'elena.morales@example.com',
            address_line1: '1850 Harbor Blvd, New Smyrna Beach, FL 32169',
            description: 'Synced from CRM — insurance claim initiated for hail damage.',
            status_name: 'inspection_scheduled',
            date_start: '2026-01-15T10:00',
          },
        ]
      : [
          {
            name: 'Elena Morales',
            phone: '(407) 555-0192',
            email: 'elena.morales@example.com',
            address: '1850 Harbor Blvd, New Smyrna Beach, FL 32169',
            notes: 'High-priority roof replacement lead synced via REST API.',
            status: 'new_lead',
            appointmentAt: '2026-01-15T10:00',
          },
        ];
  return JSON.stringify(sample, null, 2);
}

function getNormalizedStatusClass(status: IntegrationSyncLog['status']): string {
  if (status === 'success') return 'bg-[#8BF000]/15 text-[#8BF000]';
  if (status === 'warning') return 'bg-amber-500/15 text-amber-400';
  return 'bg-rose-500/15 text-rose-400';
}

export function ApiIntegrationPanel({
  kind,
  profile,
  config,
  envStatus,
  lists,
  logs,
  onConfigSaved,
  onLogAdded,
}: ApiIntegrationPanelProps) {
  const presets = kind === 'crm' ? CRM_PROVIDER_PRESETS : CANVASSING_PROVIDER_PRESETS;
  const availableEvents = kind === 'crm' ? DEFAULT_CRM_EVENTS : DEFAULT_CANVASSING_EVENTS;
  const secretInfo = envStatus?.[kind] ?? null;

  const [draft, setDraft] = useState<ExternalIntegration>(config);
  const [mappingRows, setMappingRows] = useState<Array<{ target: string; source: string }>>(() =>
    Object.entries(config.fieldMappings || {}).map(([target, source]) => ({ target, source }))
  );
  const [newDisposition, setNewDisposition] = useState('');
  const [newMapTarget, setNewMapTarget] = useState('');
  const [newMapSource, setNewMapSource] = useState('');

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'success' | 'warning' | 'error';
    text: string;
  } | null>(null);

  const [payloadText, setPayloadText] = useState('');
  const [importDest, setImportDest] = useState<ImportDestination>(
    config.targetListId ? 'both' : 'leads'
  );
  const [importListId, setImportListId] = useState(config.targetListId || lists[0]?.id || '');
  const [filterQualified, setFilterQualified] = useState(kind === 'canvassing');

  useEffect(() => {
    setDraft(config);
    setMappingRows(
      Object.entries(config.fieldMappings || {}).map(([target, source]) => ({ target, source }))
    );
    if (config.targetListId) {
      setImportListId(config.targetListId);
    } else if (!importListId && lists[0]?.id) {
      setImportListId(lists[0].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config]);

  const inboundWebhookUrl = useMemo(() => {
    if (secretInfo?.inboundWebhookUrl) return secretInfo.inboundWebhookUrl;
    if (typeof window !== 'undefined') {
      return `${window.location.origin}/api/integrations/${kind}/webhook`;
    }
    return `/api/integrations/${kind}/webhook`;
  }, [kind, secretInfo]);

  const currentMappingsObj = useMemo(() => {
    const out: Record<string, string> = {};
    for (const row of mappingRows) {
      const k = row.target.trim();
      if (!k) continue;
      out[k] = row.source.trim();
    }
    return out;
  }, [mappingRows]);

  const curlSnippet = useMemo(() => {
    const sampleObj =
      kind === 'canvassing'
        ? {
            name: 'Jordan Homeowner',
            phone: '(386) 555-0199',
            address: '100 Main St, Edgewater, FL',
            disposition: 'appointment_set',
            lat: 28.989,
            lng: -80.903,
            repName: 'Alex Rep',
          }
        : {
            name: 'Jordan Homeowner',
            phone: '(386) 555-0199',
            email: 'jordan@example.com',
            address: '100 Main St, Edgewater, FL',
            status: 'new_lead',
          };
    const envName =
      secretInfo?.webhookSecretEnvName ||
      (kind === 'crm' ? 'CRM_WEBHOOK_SECRET' : 'CANVASSING_WEBHOOK_SECRET');
    return `curl -X POST "${inboundWebhookUrl}" \\
  -H "Content-Type: application/json" \\
  -H "X-Webhook-Secret: $${envName}" \\
  -d '${JSON.stringify(sampleObj)}'`;
  }, [inboundWebhookUrl, kind, secretInfo]);

  const parsedPreview = useMemo<{
    records: NormalizedExternalRecord[];
    error: string | null;
  }>(() => {
    const trimmed = payloadText.trim();
    if (!trimmed) return { records: [], error: null };
    try {
      const raw = JSON.parse(trimmed);
      const arr: unknown[] = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object'
          ? Array.isArray((raw as Record<string, unknown>).records)
            ? ((raw as Record<string, unknown>).records as unknown[])
            : Array.isArray((raw as Record<string, unknown>).data)
              ? ((raw as Record<string, unknown>).data as unknown[])
              : [raw]
          : [];
      const objects = arr.filter(
        (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item)
      );
      if (objects.length === 0) {
        return { records: [], error: 'JSON must be an object or array of lead objects.' };
      }
      const mapped = objects.slice(0, 100).map((obj) => mapExternalPayload(obj, currentMappingsObj));
      return { records: mapped, error: null };
    } catch {
      return { records: [], error: 'Invalid JSON syntax. Paste a valid JSON object or array.' };
    }
  }, [payloadText, currentMappingsObj]);

  const selectedPreset = presets.find((p) => p.id === draft.providerId) || presets[presets.length - 1];

  const handleApplyPreset = (preset: IntegrationProviderPreset) => {
    setDraft((prev) => ({
      ...prev,
      providerId: preset.id,
      providerName: preset.name,
      baseUrl: preset.defaultBaseUrl,
      authType: preset.authType,
      authHeaderName: preset.authHeaderName,
      fieldMappings: { ...preset.defaultFieldMappings },
    }));
    setMappingRows(
      Object.entries(preset.defaultFieldMappings).map(([target, source]) => ({ target, source }))
    );
    setFeedback({ tone: 'success', text: `Loaded ${preset.name} defaults. Click Save Configuration to persist.` });
  };

  const handleToggleEvent = (eventName: string) => {
    setDraft((prev) => {
      const exists = prev.events.includes(eventName);
      return {
        ...prev,
        events: exists
          ? prev.events.filter((e) => e !== eventName)
          : [...prev.events, eventName],
      };
    });
  };

  const handleAddDisposition = () => {
    const clean = newDisposition.trim().toLowerCase().replace(/\s+/g, '_');
    if (!clean) return;
    if (!draft.qualifiedDispositions.includes(clean)) {
      setDraft((prev) => ({
        ...prev,
        qualifiedDispositions: [...prev.qualifiedDispositions, clean].slice(0, 20),
      }));
    }
    setNewDisposition('');
  };

  const handleRemoveDisposition = (value: string) => {
    setDraft((prev) => ({
      ...prev,
      qualifiedDispositions: prev.qualifiedDispositions.filter((d) => d !== value),
    }));
  };

  const handleAddMappingRow = () => {
    const t = newMapTarget.trim();
    const s = newMapSource.trim();
    if (!t || !s) return;
    setMappingRows((prev) => {
      const existsIdx = prev.findIndex((r) => r.target === t);
      if (existsIdx >= 0) {
        return prev.map((r, i) => (i === existsIdx ? { target: t, source: s } : r));
      }
      return [...prev, { target: t, source: s }].slice(0, 25);
    });
    setNewMapTarget('');
    setNewMapSource('');
  };

  const handleCopy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(label);
      window.setTimeout(() => setCopiedField((prev) => (prev === label ? null : prev)), 2000);
    } catch {
      setFeedback({ tone: 'warning', text: 'Clipboard copy was blocked by your browser.' });
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await saveExternalIntegration(profile, {
        ...draft,
        fieldMappings: currentMappingsObj,
      });
      onConfigSaved(saved);
      setFeedback({ tone: 'success', text: `${saved.providerName} configuration saved.` });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to save configuration.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    const targetUrl = draft.baseUrl.trim() || draft.webhookUrl.trim();
    if (!targetUrl) {
      setFeedback({ tone: 'warning', text: 'Enter an API Base URL or Outbound Webhook URL first.' });
      return;
    }
    setTesting(true);
    setFeedback(null);
    try {
      const result = await testExternalIntegration({
        kind,
        targetUrl,
        authType: draft.authType,
        authHeaderName: draft.authHeaderName,
      });
      const nowIso = new Date().toISOString();
      const updated = await saveExternalIntegration(profile, {
        ...draft,
        fieldMappings: currentMappingsObj,
        lastTestedAt: nowIso,
        lastTestOk: result.ok,
        lastTestMessage: `${result.message}${result.latencyMs ? ` (${result.latencyMs}ms)` : ''}`,
      });
      onConfigSaved(updated);

      const log = await createIntegrationSyncLog(profile, {
        category: kind,
        direction: 'test',
        action: 'connection_test',
        status: result.ok ? 'success' : 'error',
        httpStatus: result.httpStatus,
        target: targetUrl,
        summary: `${result.message}${result.latencyMs ? ` · ${result.latencyMs}ms` : ''}`,
        recordsAffected: 0,
      });
      onLogAdded(log);

      setFeedback({
        tone: result.ok ? 'success' : 'error',
        text: `Test ${result.ok ? 'passed' : 'failed'}: ${result.message}${result.latencyMs ? ` (${result.latencyMs}ms)` : ''}`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Connection test failed.',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSendTestWebhook = async () => {
    const targetUrl = draft.webhookUrl.trim();
    if (!targetUrl) {
      setFeedback({ tone: 'warning', text: 'Enter an Outbound Webhook URL before sending a test event.' });
      return;
    }
    setPushing(true);
    setFeedback(null);
    try {
      const eventName = draft.events[0] || (kind === 'crm' ? 'lead.created' : 'knock.logged');
      const result = await pushExternalWebhookTest({
        kind,
        webhookUrl: targetUrl,
        event: eventName,
        authType: draft.authType,
        authHeaderName: draft.authHeaderName,
        payload: {
          source: 'phonepro',
          integration: kind,
          provider: draft.providerName,
          event: eventName,
          sentBy: profile.name || profile.email,
          sample: {
            name: 'Test Homeowner',
            phone: '(386) 555-0100',
            address: '100 Test Way, Edgewater, FL',
            status: kind === 'canvassing' ? 'appointment_set' : 'new_lead',
          },
        },
      });
      const log = await createIntegrationSyncLog(profile, {
        category: kind,
        direction: 'outbound',
        action: `webhook_test:${eventName}`,
        status: result.ok ? 'success' : 'error',
        httpStatus: result.httpStatus,
        target: targetUrl,
        summary: result.message,
        recordsAffected: result.ok ? 1 : 0,
      });
      onLogAdded(log);
      setFeedback({
        tone: result.ok ? 'success' : 'error',
        text: `Webhook ${result.ok ? 'delivered' : 'failed'}: ${result.message}`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to send webhook test.',
      });
    } finally {
      setPushing(false);
    }
  };

  const handleImportPayload = async () => {
    if (parsedPreview.error || parsedPreview.records.length === 0) {
      setFeedback({ tone: 'warning', text: parsedPreview.error || 'Paste a JSON payload first.' });
      return;
    }
    if ((importDest === 'list' || importDest === 'both') && !importListId) {
      setFeedback({ tone: 'warning', text: 'Select a target Power Dialer list for list import.' });
      return;
    }

    setImporting(true);
    setFeedback(null);

    const qualifiedSet = new Set(
      (draft.qualifiedDispositions.length > 0
        ? draft.qualifiedDispositions
        : [...DEFAULT_QUALIFIED_DISPOSITIONS]
      ).map((d) => d.toLowerCase().trim())
    );
    const stageKey = (PIPELINE_STAGES.some((s) => s.key === draft.targetPipelineStage)
      ? draft.targetPipelineStage
      : 'new_lead') as PipelineStage;
    const targetList = lists.find((l) => l.id === importListId);
    const sourceLabel = `${draft.providerName} (${kind === 'crm' ? 'CRM API' : 'Canvassing API'})`;

    let importedLeads = 0;
    let importedContacts = 0;
    let skipped = 0;
    let failed = 0;

    try {
      for (const rec of parsedPreview.records) {
        if (kind === 'canvassing' && filterQualified && rec.statusOrDisposition) {
          const normDisp = rec.statusOrDisposition.toLowerCase().replace(/\s+/g, '_');
          if (!qualifiedSet.has(normDisp)) {
            skipped += 1;
            continue;
          }
        }
        const phoneDigits = rec.phone.replace(/\D/g, '');
        if (phoneDigits.length < 7) {
          skipped += 1;
          continue;
        }
        const noteParts = [rec.notes];
        if (rec.repName) noteParts.push(`Field rep: ${rec.repName}`);
        if (rec.statusOrDisposition) noteParts.push(`Source status: ${rec.statusOrDisposition}`);
        const combinedNotes = noteParts.filter(Boolean).join(' · ');

        try {
          if (importDest === 'leads' || importDest === 'both') {
            await createLead(profile, {
              name: rec.name,
              phone: rec.phone,
              email: rec.email,
              address: rec.address,
              lat: rec.lat,
              lng: rec.lng,
              pipelineStage: stageKey,
              outcome: rec.statusOrDisposition || '',
              notes: combinedNotes,
              appointmentAt: rec.appointmentAt,
              listName: sourceLabel,
            });
            importedLeads += 1;
          }
          if ((importDest === 'list' || importDest === 'both') && importListId) {
            await addContactToList(importListId, profile, {
              name: rec.name,
              phone: rec.phone,
              email: rec.email,
              address: rec.address,
              lat: rec.lat,
              lng: rec.lng,
            });
            importedContacts += 1;
          }
        } catch {
          failed += 1;
        }
      }

      const totalAffected = importedLeads + importedContacts;
      const nowIso = new Date().toISOString();
      const updated = await saveExternalIntegration(profile, {
        ...draft,
        fieldMappings: currentMappingsObj,
        lastSyncAt: nowIso,
      });
      onConfigSaved(updated);

      const summary = `Imported ${importedLeads} lead${importedLeads === 1 ? '' : 's'} & ${importedContacts} dialer contact${importedContacts === 1 ? '' : 's'}${skipped ? `, ${skipped} skipped` : ''}${failed ? `, ${failed} failed` : ''}.`;
      const log = await createIntegrationSyncLog(profile, {
        category: kind,
        direction: 'inbound',
        action: 'json_payload_import',
        status: failed > 0 ? (totalAffected > 0 ? 'warning' : 'error') : totalAffected > 0 ? 'success' : 'warning',
        httpStatus: 200,
        target:
          importDest === 'leads'
            ? 'Leads & CRM'
            : importDest === 'list'
              ? targetList?.name || importListId
              : `Leads + ${targetList?.name || importListId}`,
        summary,
        recordsAffected: totalAffected,
      });
      onLogAdded(log);

      setFeedback({
        tone: failed > 0 ? 'warning' : totalAffected > 0 ? 'success' : 'warning',
        text: summary,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Import failed.',
      });
    } finally {
      setImporting(false);
    }
  };

  const apiKeyEnvName =
    secretInfo?.apiKeyEnvName || (kind === 'crm' ? 'CRM_API_KEY' : 'CANVASSING_API_KEY');
  const webhookEnvName =
    secretInfo?.webhookSecretEnvName ||
    (kind === 'crm' ? 'CRM_WEBHOOK_SECRET' : 'CANVASSING_WEBHOOK_SECRET');

  return (
    <div className="space-y-5">
      {/* Status & Server Secrets Banner */}
      <section className="surface-panel p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="font-display text-lg font-bold text-[var(--text-primary)]">
              {kind === 'crm' ? 'CRM API Integration' : 'Canvassing Tool API Integration'}
            </h2>
            <span
              className={`inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-0.5 rounded-full ${
                draft.enabled
                  ? 'bg-[#8BF000]/15 text-[#8BF000]'
                  : 'bg-slate-500/15 text-[var(--text-secondary)]'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  draft.enabled ? 'bg-[#8BF000]' : 'bg-slate-400'
                }`}
              />
              {draft.enabled ? 'Enabled' : 'Disabled'}
            </span>
          </div>
          <p className="text-xs text-[var(--text-secondary)]">
            {selectedPreset.docsNote} Last test: {formatDateTime(draft.lastTestedAt)}
            {draft.lastTestOk === true && (
              <span className="text-[#8BF000] ml-1.5 font-semibold">OK</span>
            )}
            {draft.lastTestOk === false && (
              <span className="text-rose-400 ml-1.5 font-semibold">Failed</span>
            )}
            <span className="mx-2 text-[var(--text-muted)]">|</span>
            Last sync: {formatDateTime(draft.lastSyncAt)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border ${
                secretInfo?.apiKeyConfigured
                  ? 'border-[#8BF000]/40 bg-[#8BF000]/10 text-[#8BF000]'
                  : 'border-amber-500/35 bg-amber-500/10 text-amber-400'
              }`}
              title={`Store ${apiKeyEnvName} in Settings > Secrets`}
            >
              <KeyRound size={12} />
              <span>{apiKeyEnvName}:</span>
              <span className="font-bold">
                {secretInfo?.apiKeyConfigured ? 'Set' : 'Missing'}
              </span>
            </span>
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border ${
                secretInfo?.webhookSecretConfigured
                  ? 'border-[#8BF000]/40 bg-[#8BF000]/10 text-[#8BF000]'
                  : 'border-amber-500/35 bg-amber-500/10 text-amber-400'
              }`}
              title={`Store ${webhookEnvName} in Settings > Secrets`}
            >
              <ShieldCheck size={12} />
              <span>{webhookEnvName}:</span>
              <span className="font-bold">
                {secretInfo?.webhookSecretConfigured ? 'Set' : 'Missing'}
              </span>
            </span>
          </div>

          <label className="inline-flex items-center gap-2 cursor-pointer select-none pl-2 border-l border-[var(--border-subtle)]">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => setDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
              className="sr-only peer"
            />
            <div className="w-10 h-5 rounded-full bg-slate-600/60 peer-checked:bg-[#8BF000] relative transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:bg-white peer-checked:after:bg-[#070A05] after:h-4 after:w-4 after:rounded-full after:transition-transform peer-checked:after:translate-x-5" />
            <span className="text-xs font-semibold text-[var(--text-primary)]">Active</span>
          </label>
        </div>
      </section>

      {/* Secret Notice */}
      {(!secretInfo?.apiKeyConfigured || !secretInfo?.webhookSecretConfigured) && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 flex items-start gap-2.5 text-xs text-amber-300">
          <AlertTriangle size={15} className="shrink-0 mt-0.5" />
          <div>
            Credentials are never saved in the browser or database. To enable authenticated outbound
            calls and inbound webhooks, add <code className="font-mono">{apiKeyEnvName}</code> and{' '}
            <code className="font-mono">{webhookEnvName}</code> in <strong>Settings &gt; Secrets</strong>.
          </div>
        </div>
      )}

      {/* Provider Presets */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Choose Provider Preset
          </h3>
          <span className="text-[11px] text-[var(--text-muted)]">
            Selecting a preset auto-fills endpoint & field mappings
          </span>
        </div>
        <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
          {presets.map((preset) => {
            const active = draft.providerId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleApplyPreset(preset)}
                className={`text-left rounded-xl p-3.5 border transition-all ${
                  active
                    ? 'border-[#8BF000] bg-[#8BF000]/10 text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[#8BF000]/45 text-[var(--text-secondary)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-display font-bold text-sm text-[var(--text-primary)] truncate">
                    {preset.name}
                  </span>
                  {active && <CheckCircle2 size={14} className="text-[#8BF000] shrink-0" />}
                </div>
                <div className="text-[11px] text-[var(--text-muted)] mt-1 line-clamp-2">
                  {preset.docsNote}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Main Config Grid */}
      <div className="grid lg:grid-cols-12 gap-5">
        {/* Left: Endpoint, Auth & Sync */}
        <section className="surface-panel p-5 lg:col-span-6 space-y-4">
          <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-3">
            <Database size={16} className="text-[#8BF000]" />
            <h3 className="font-display text-sm font-bold text-[var(--text-primary)]">
              Connection & Sync Settings
            </h3>
          </div>

          <div className="grid sm:grid-cols-2 gap-3.5">
            <label className="block space-y-1">
              <span className="field-label">Display Name</span>
              <input
                type="text"
                className="field-input"
                maxLength={120}
                value={draft.providerName}
                onChange={(e) => setDraft((prev) => ({ ...prev, providerName: e.target.value }))}
              />
            </label>

            <label className="block space-y-1">
              <span className="field-label">Sync Direction</span>
              <select
                className="field-input"
                value={draft.syncMode}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    syncMode: e.target.value as IntegrationSyncMode,
                  }))
                }
              >
                <option value="two_way">Two-Way Sync</option>
                <option value="pull_only">Inbound Only (Pull / Webhook)</option>
                <option value="push_only">Outbound Only (Push)</option>
              </select>
            </label>
          </div>

          <label className="block space-y-1">
            <span className="field-label">External API Base URL</span>
            <input
              type="url"
              className="field-input font-mono text-xs"
              placeholder="https://api.provider.com/v1"
              maxLength={300}
              value={draft.baseUrl}
              onChange={(e) => setDraft((prev) => ({ ...prev, baseUrl: e.target.value }))}
            />
          </label>

          <label className="block space-y-1">
            <span className="field-label">Outbound Webhook URL (optional)</span>
            <input
              type="url"
              className="field-input font-mono text-xs"
              placeholder="https://hooks.provider.com/phonepro"
              maxLength={400}
              value={draft.webhookUrl}
              onChange={(e) => setDraft((prev) => ({ ...prev, webhookUrl: e.target.value }))}
            />
          </label>

          <div className="grid sm:grid-cols-2 gap-3.5">
            <label className="block space-y-1">
              <span className="field-label">Auth Method</span>
              <select
                className="field-input"
                value={draft.authType}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    authType: e.target.value as IntegrationAuthType,
                  }))
                }
              >
                <option value="bearer">Bearer Token</option>
                <option value="api_key">API Key Header</option>
                <option value="basic">Basic Auth</option>
                <option value="webhook_secret">Webhook Secret Header</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="field-label">Auth Header Name</span>
              <input
                type="text"
                className="field-input font-mono text-xs"
                placeholder="Authorization"
                maxLength={64}
                value={draft.authHeaderName}
                onChange={(e) => setDraft((prev) => ({ ...prev, authHeaderName: e.target.value }))}
              />
            </label>
          </div>

          <div className="grid sm:grid-cols-2 gap-3.5">
            <label className="block space-y-1">
              <span className="field-label">Default Pipeline Stage</span>
              <select
                className="field-input"
                value={draft.targetPipelineStage}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, targetPipelineStage: e.target.value }))
                }
              >
                {PIPELINE_STAGES.map((stage) => (
                  <option key={stage.key} value={stage.key}>
                    {stage.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1">
              <span className="field-label">Default Power Dialer List</span>
              <select
                className="field-input"
                value={draft.targetListId}
                onChange={(e) => setDraft((prev) => ({ ...prev, targetListId: e.target.value }))}
              >
                <option value="">None (Leads Only)</option>
                {lists.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name} ({l.totalCount})
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
            <input
              type="checkbox"
              checked={draft.autoCreateLead}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, autoCreateLead: e.target.checked }))
              }
              className="accent-[#8BF000] h-4 w-4 rounded"
            />
            <span>Automatically promote incoming records into Leads & CRM pipeline</span>
          </label>

          {/* Events */}
          <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2">
            <span className="field-label">Subscribed Events</span>
            <div className="flex flex-wrap gap-2">
              {availableEvents.map((ev) => {
                const checked = draft.events.includes(ev);
                return (
                  <button
                    key={ev}
                    type="button"
                    onClick={() => handleToggleEvent(ev)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-mono border transition-colors ${
                      checked
                        ? 'border-[#8BF000] bg-[#8BF000]/15 text-[#8BF000]'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[#8BF000]/40'
                    }`}
                  >
                    {ev}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Canvassing Qualified Dispositions */}
          {kind === 'canvassing' && (
            <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2.5">
              <span className="field-label">Qualified Door-Knock Dispositions</span>
              <div className="flex flex-wrap gap-1.5">
                {draft.qualifiedDispositions.map((disp) => (
                  <span
                    key={disp}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#8BF000]/12 border border-[#8BF000]/30 text-[11px] font-mono text-[#8BF000]"
                  >
                    {disp}
                    <button
                      type="button"
                      onClick={() => handleRemoveDisposition(disp)}
                      className="hover:text-rose-400"
                      aria-label={`Remove ${disp}`}
                    >
                      <XCircle size={12} />
                    </button>
                  </span>
                ))}
                {draft.qualifiedDispositions.length === 0 && (
                  <span className="text-[11px] text-[var(--text-muted)]">
                    No filter set — all dispositions allowed.
                  </span>
                )}
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  className="field-input text-xs font-mono"
                  placeholder="Add disposition (e.g. storm_damage)"
                  value={newDisposition}
                  onChange={(e) => setNewDisposition(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddDisposition();
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={handleAddDisposition}
                  className="btn-secondary text-xs shrink-0"
                >
                  <Plus size={14} />
                  Add
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Right: Inbound Webhook + Field Mappings */}
        <section className="surface-panel p-5 lg:col-span-6 space-y-4">
          <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-3">
            <Webhook size={16} className="text-[#8BF000]" />
            <h3 className="font-display text-sm font-bold text-[var(--text-primary)]">
              Inbound Webhook & Field Mapping
            </h3>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="field-label">Your Inbound Webhook URL</span>
              <button
                type="button"
                onClick={() => handleCopy('url', inboundWebhookUrl)}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#8BF000] hover:underline"
              >
                <Copy size={12} />
                {copiedField === 'url' ? 'Copied' : 'Copy URL'}
              </button>
            </div>
            <div className="field-input font-mono text-xs break-all select-all">
              {inboundWebhookUrl}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="field-label">Sample cURL Request</span>
              <button
                type="button"
                onClick={() => handleCopy('curl', curlSnippet)}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#8BF000] hover:underline"
              >
                <Copy size={12} />
                {copiedField === 'curl' ? 'Copied' : 'Copy cURL'}
              </button>
            </div>
            <pre className="rounded-xl bg-[#070A05] border border-[var(--border-subtle)] p-3 text-[11px] font-mono text-slate-300 overflow-x-auto leading-relaxed">
              {curlSnippet}
            </pre>
          </div>

          <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="field-label">Field Mappings (Target → Source JSON Key)</span>
              <button
                type="button"
                onClick={() =>
                  setMappingRows(
                    Object.entries(selectedPreset.defaultFieldMappings).map(([target, source]) => ({
                      target,
                      source,
                    }))
                  )
                }
                className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[#8BF000]"
              >
                <RefreshCw size={11} />
                Reset Preset
              </button>
            </div>

            <div className="max-h-60 overflow-y-auto space-y-2 pr-1">
              {mappingRows.map((row, idx) => (
                <div key={`${row.target}-${idx}`} className="grid grid-cols-12 gap-2 items-center">
                  <input
                    type="text"
                    className="field-input col-span-5 text-xs font-mono !py-1.5"
                    value={row.target}
                    onChange={(e) => {
                      const val = e.target.value;
                      setMappingRows((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, target: val } : item))
                      );
                    }}
                    placeholder="Target field"
                  />
                  <input
                    type="text"
                    className="field-input col-span-6 text-xs font-mono !py-1.5"
                    value={row.source}
                    onChange={(e) => {
                      const val = e.target.value;
                      setMappingRows((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, source: val } : item))
                      );
                    }}
                    placeholder="External key (dot.path)"
                  />
                  <button
                    type="button"
                    onClick={() => setMappingRows((prev) => prev.filter((_, i) => i !== idx))}
                    className="col-span-1 h-8 flex items-center justify-center rounded-lg text-[var(--text-muted)] hover:text-rose-400 hover:bg-rose-500/10"
                    aria-label={`Remove mapping ${row.target}`}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-12 gap-2 items-center pt-1">
              <input
                type="text"
                className="field-input col-span-5 text-xs font-mono !py-1.5"
                value={newMapTarget}
                onChange={(e) => setNewMapTarget(e.target.value)}
                placeholder="new target (e.g. roofAge)"
              />
              <input
                type="text"
                className="field-input col-span-5 text-xs font-mono !py-1.5"
                value={newMapSource}
                onChange={(e) => setNewMapSource(e.target.value)}
                placeholder="source JSON key"
              />
              <button
                type="button"
                onClick={handleAddMappingRow}
                className="btn-secondary col-span-2 text-xs !py-1.5 !px-2 justify-center"
              >
                <Plus size={13} />
              </button>
            </div>
          </div>
        </section>
      </div>

      {/* Feedback Banner & Action Buttons */}
      {feedback && (
        <div
          className={`rounded-xl px-4 py-3 text-xs font-medium flex items-center gap-2 border ${
            feedback.tone === 'success'
              ? 'border-[#8BF000]/40 bg-[#8BF000]/10 text-[#8BF000]'
              : feedback.tone === 'warning'
                ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
          }`}
        >
          {feedback.tone === 'success' ? (
            <CheckCircle2 size={15} className="shrink-0" />
          ) : feedback.tone === 'warning' ? (
            <AlertTriangle size={15} className="shrink-0" />
          ) : (
            <XCircle size={15} className="shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="btn-primary text-xs"
        >
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
          Save Configuration
        </button>
        <button
          type="button"
          onClick={handleTestConnection}
          disabled={testing}
          className="btn-secondary text-xs"
        >
          {testing ? <Loader2 size={14} className="animate-spin" /> : <Activity size={14} />}
          Test Connection
        </button>
        <button
          type="button"
          onClick={handleSendTestWebhook}
          disabled={pushing}
          className="btn-secondary text-xs"
        >
          {pushing ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
          Send Test Webhook
        </button>
      </div>

      {/* JSON Payload Importer */}
      <section className="surface-panel p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
          <div className="flex items-center gap-2">
            <Upload size={16} className="text-[#8BF000]" />
            <div>
              <h3 className="font-display text-sm font-bold text-[var(--text-primary)]">
                JSON Payload Importer & Mapping Preview
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                Paste a sample export or webhook payload to test field mappings and import directly into Firestore.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setPayloadText(buildSamplePayload(kind, draft.providerId))}
            className="btn-secondary text-xs !py-1.5"
          >
            Load Sample JSON
          </button>
        </div>

        <textarea
          rows={6}
          className="field-input font-mono text-xs resize-y"
          placeholder={
            kind === 'canvassing'
              ? '[{"name":"Homeowner","phone":"386-555-0148","address":"...","disposition":"appointment_set","lat":28.98,"lng":-80.90}]'
              : '[{"name":"Homeowner","phone":"407-555-0192","email":"...","address":"...","status":"new_lead"}]'
          }
          value={payloadText}
          onChange={(e) => setPayloadText(e.target.value)}
        />

        {parsedPreview.error && (
          <div className="text-xs text-rose-400 flex items-center gap-1.5">
            <XCircle size={13} />
            {parsedPreview.error}
          </div>
        )}

        {parsedPreview.records.length > 0 && (
          <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
            <table className="w-full text-xs text-left">
              <thead className="bg-[var(--bg-elevated)] text-[var(--text-muted)] uppercase text-[10px]">
                <tr>
                  <th className="px-3 py-2">Name</th>
                  <th className="px-3 py-2">Phone</th>
                  <th className="px-3 py-2">Address</th>
                  <th className="px-3 py-2">{kind === 'canvassing' ? 'Disposition' : 'Status'}</th>
                  {kind === 'canvassing' && <th className="px-3 py-2">GPS</th>}
                  <th className="px-3 py-2">Appointment</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {parsedPreview.records.slice(0, 8).map((rec, i) => (
                  <tr key={`${rec.phone}-${i}`}>
                    <td className="px-3 py-2 font-semibold text-[var(--text-primary)]">{rec.name}</td>
                    <td className="px-3 py-2 font-mono text-[var(--text-secondary)]">{rec.phone || '—'}</td>
                    <td className="px-3 py-2 text-[var(--text-secondary)] max-w-[240px] truncate">
                      {rec.address || '—'}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-[#8BF000]">
                      {rec.statusOrDisposition || '—'}
                    </td>
                    {kind === 'canvassing' && (
                      <td className="px-3 py-2 font-mono text-[11px] text-[var(--text-muted)]">
                        {rec.lat !== null && rec.lng !== null
                          ? `${rec.lat.toFixed(4)}, ${rec.lng.toFixed(4)}`
                          : '—'}
                      </td>
                    )}
                    <td className="px-3 py-2 text-[var(--text-secondary)]">
                      {rec.appointmentAt || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {parsedPreview.records.length > 8 && (
              <div className="px-3 py-1.5 text-[11px] text-[var(--text-muted)] bg-[var(--bg-elevated)]">
                Showing 8 of {parsedPreview.records.length} parsed records.
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-end gap-3">
          <label className="block space-y-1 min-w-[180px]">
            <span className="field-label">Destination</span>
            <select
              className="field-input text-xs"
              value={importDest}
              onChange={(e) => setImportDest(e.target.value as ImportDestination)}
            >
              <option value="leads">Leads & CRM Pipeline</option>
              <option value="list">Power Dialer List</option>
              <option value="both">Both Leads & Dialer List</option>
            </select>
          </label>

          {(importDest === 'list' || importDest === 'both') && (
            <label className="block space-y-1 min-w-[220px]">
              <span className="field-label">Target Dialer List</span>
              <select
                className="field-input text-xs"
                value={importListId}
                onChange={(e) => setImportListId(e.target.value)}
              >
                <option value="">Select a list...</option>
                {lists.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name} ({l.totalCount})
                  </option>
                ))}
              </select>
            </label>
          )}

          {kind === 'canvassing' && (
            <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)] pb-2 cursor-pointer">
              <input
                type="checkbox"
                checked={filterQualified}
                onChange={(e) => setFilterQualified(e.target.checked)}
                className="accent-[#8BF000] h-4 w-4 rounded"
              />
              <span>Only import qualified dispositions</span>
            </label>
          )}

          <button
            type="button"
            onClick={handleImportPayload}
            disabled={importing || parsedPreview.records.length === 0 || Boolean(parsedPreview.error)}
            className="btn-primary text-xs ml-auto"
          >
            {importing ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
            Import {parsedPreview.records.length > 0 ? `${parsedPreview.records.length} ` : ''}
            Payload Record{parsedPreview.records.length === 1 ? '' : 's'}
          </button>
        </div>
      </section>

      {/* Sync Activity Log */}
      <section className="surface-panel p-5 space-y-3">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-3">
          <div className="flex items-center gap-2">
            <Activity size={16} className="text-[#8BF000]" />
            <h3 className="font-display text-sm font-bold text-[var(--text-primary)]">
              Sync Activity Log
            </h3>
          </div>
          <span className="text-[11px] text-[var(--text-muted)]">
            {logs.length} recent event{logs.length === 1 ? '' : 's'}
          </span>
        </div>

        {logs.length === 0 ? (
          <div className="py-8 text-center text-xs text-[var(--text-muted)]">
            No sync or test activity recorded yet for this integration.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-[10px] uppercase text-[var(--text-muted)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Time</th>
                  <th className="py-2 pr-3">Direction</th>
                  <th className="py-2 pr-3">Action</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">HTTP</th>
                  <th className="py-2 pr-3">Summary</th>
                  <th className="py-2 pr-3">Records</th>
                  <th className="py-2">Actor</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {logs.map((entry) => (
                  <tr key={entry.id}>
                    <td className="py-2.5 pr-3 whitespace-nowrap text-[var(--text-muted)]">
                      {formatDateTime(entry.createdAt)}
                    </td>
                    <td className="py-2.5 pr-3 uppercase text-[10px] font-bold text-[var(--text-secondary)]">
                      {entry.direction}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[11px] text-[var(--text-primary)]">
                      {entry.action}
                    </td>
                    <td className="py-2.5 pr-3">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${getNormalizedStatusClass(
                          entry.status
                        )}`}
                      >
                        {entry.status}
                      </span>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[var(--text-muted)]">
                      {entry.httpStatus > 0 ? entry.httpStatus : '—'}
                    </td>
                    <td className="py-2.5 pr-3 text-[var(--text-secondary)] max-w-[300px] truncate">
                      {entry.summary}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[var(--text-secondary)]">
                      {entry.recordsAffected}
                    </td>
                    <td className="py-2.5 text-[var(--text-muted)] whitespace-nowrap">
                      {entry.actorName}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
