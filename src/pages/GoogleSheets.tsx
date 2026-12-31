import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Table2,
  RefreshCw,
  Search,
  ExternalLink,
  Loader2,
  Upload,
  Download,
  Plus,
  AlertTriangle,
  CheckCircle2,
  PhoneCall,
  Users,
  Link2,
  X,
  Unlink,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '../lib/auth';
import {
  appendContactsToList,
  createDialListWithContacts,
  createLead,
  fetchEstimates,
  fetchJobs,
  fetchLeads,
  fetchLists,
} from '../lib/db';
import {
  clearWorkspaceAccessToken,
  connectGoogleWorkspace,
  getWorkspaceAccessToken,
} from '../lib/firebase';
import {
  appendSheetRows,
  createSpreadsheetWithData,
  extractSpreadsheetId,
  getSpreadsheetMeta,
  listGoogleSpreadsheets,
  overwriteSheetValues,
  readSheetValues,
  WorkspaceAuthError,
  type DriveSpreadsheetFile,
  type SheetTableData,
  type SpreadsheetMeta,
} from '../lib/googleSheets';
import { isSalesOrAbove, PIPELINE_STAGE_MAP, resolvePipelineStage } from '../lib/rbac';
import {
  autoMapColumns,
  buildContactsFromSheet,
  MAPPING_FIELDS,
  MAX_IMPORT_ROWS,
  type ColumnMapping,
  type ColumnMappingKey,
} from '../lib/spreadsheetImport';
import { PageHeader } from '../components/PageHeader';
import type { DialList } from '../types';

type ExportDataset = 'leads' | 'lists' | 'estimates' | 'jobs';
type ExportTargetMode = 'create' | 'append' | 'overwrite';

interface PendingWriteConfirm {
  mode: ExportTargetMode;
  dataset: ExportDataset;
  datasetLabel: string;
  spreadsheetTitle: string;
  tabTitle: string;
  headers: string[];
  rows: string[][];
}

export function GoogleSheets() {
  const { profile } = useAuth();
  const navigate = useNavigate();
  const canExportFinancials = isSalesOrAbove(profile);

  const [accessToken, setAccessToken] = useState<string | null>(() => getWorkspaceAccessToken());
  const [connecting, setConnecting] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const [files, setFiles] = useState<DriveSpreadsheetFile[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [search, setSearch] = useState('');
  const [urlInput, setUrlInput] = useState('');

  const [selectedMeta, setSelectedMeta] = useState<SpreadsheetMeta | null>(null);
  const [selectedTab, setSelectedTab] = useState('');
  const [tableData, setTableData] = useState<SheetTableData | null>(null);
  const [loadingSheet, setLoadingSheet] = useState(false);

  const [activeActionTab, setActiveActionTab] = useState<'import' | 'export'>('import');

  // Import state
  const [existingLists, setExistingLists] = useState<DialList[]>([]);
  const [importTarget, setImportTarget] = useState<'new_list' | 'existing_list' | 'crm_leads'>('new_list');
  const [newListName, setNewListName] = useState('');
  const [targetListId, setTargetListId] = useState('');
  const [mapping, setMapping] = useState<ColumnMapping>(() => autoMapColumns([]));
  const [deduplicate, setDeduplicate] = useState(true);
  const [importing, setImporting] = useState(false);

  // Export state
  const [exportDataset, setExportDataset] = useState<ExportDataset>('leads');
  const [exportMode, setExportMode] = useState<ExportTargetMode>('create');
  const [newSheetTitle, setNewSheetTitle] = useState('Renova CRM Export');
  const [newTabTitle, setNewTabTitle] = useState('Leads');
  const [preparingExport, setPreparingExport] = useState(false);
  const [writingSheet, setWritingSheet] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingWriteConfirm | null>(null);

  const handleAuthFailure = useCallback((err: unknown) => {
    if (err instanceof WorkspaceAuthError) {
      clearWorkspaceAccessToken();
      setAccessToken(null);
      setAuthNotice(err.message);
      toast.error(err.message);
      return true;
    }
    return false;
  }, []);

  const loadFiles = useCallback(
    async (token: string, queryText = '') => {
      setLoadingFiles(true);
      setAuthNotice(null);
      try {
        const list = await listGoogleSpreadsheets(token, queryText);
        setFiles(list);
      } catch (err) {
        if (!handleAuthFailure(err)) {
          toast.error(err instanceof Error ? err.message : 'Unable to list Google Spreadsheets.');
        }
      } finally {
        setLoadingFiles(false);
      }
    },
    [handleAuthFailure]
  );

  const loadSpreadsheet = useCallback(
    async (token: string, spreadsheetId: string, preferredTab?: string) => {
      setLoadingSheet(true);
      try {
        const meta = await getSpreadsheetMeta(token, spreadsheetId);
        setSelectedMeta(meta);
        const tab =
          preferredTab && meta.sheets.some((s) => s.title === preferredTab)
            ? preferredTab
            : meta.sheets[0]?.title || '';
        setSelectedTab(tab);
        setNewListName(`${meta.title}${tab ? ` — ${tab}` : ''}`.slice(0, 100));

        if (tab) {
          const data = await readSheetValues(token, meta.spreadsheetId, tab, MAX_IMPORT_ROWS);
          setTableData(data);
          setMapping(autoMapColumns(data.headers));
        } else {
          setTableData({ range: '', headers: [], rows: [], rawValues: [] });
          setMapping(autoMapColumns([]));
        }
      } catch (err) {
        if (!handleAuthFailure(err)) {
          toast.error(err instanceof Error ? err.message : 'Unable to open Google Sheet.');
        }
      } finally {
        setLoadingSheet(false);
      }
    },
    [handleAuthFailure]
  );

  useEffect(() => {
    if (profile) {
      void fetchLists(profile)
        .then((lists) => {
          setExistingLists(lists);
          if (lists[0]) setTargetListId((prev) => prev || lists[0].id);
        })
        .catch(() => undefined);
    }
  }, [profile]);

  useEffect(() => {
    if (accessToken) {
      void loadFiles(accessToken, '');
    }
  }, [accessToken, loadFiles]);

  const handleConnect = async () => {
    setConnecting(true);
    setAuthNotice(null);
    try {
      const token = await connectGoogleWorkspace();
      setAccessToken(token);
      toast.success('Connected to Google Sheets & Drive.');
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (raw.includes('popup-closed-by-user')) return;
      const msg = raw.includes('popup-blocked')
        ? 'Popup was blocked. Allow popups for this site and click Sign in with Google again.'
        : raw || 'Unable to connect Google Sheets.';
      setAuthNotice(msg);
      toast.error(msg);
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = () => {
    clearWorkspaceAccessToken();
    setAccessToken(null);
    setFiles([]);
    setSelectedMeta(null);
    setSelectedTab('');
    setTableData(null);
    setPendingConfirm(null);
    toast.info('Disconnected Google Sheets session.');
  };

  const handleTabChange = async (nextTab: string) => {
    if (!accessToken || !selectedMeta || !nextTab) return;
    setSelectedTab(nextTab);
    setNewListName(`${selectedMeta.title} — ${nextTab}`.slice(0, 100));
    setLoadingSheet(true);
    try {
      const data = await readSheetValues(accessToken, selectedMeta.spreadsheetId, nextTab, MAX_IMPORT_ROWS);
      setTableData(data);
      setMapping(autoMapColumns(data.headers));
    } catch (err) {
      if (!handleAuthFailure(err)) {
        toast.error(err instanceof Error ? err.message : 'Unable to load sheet tab.');
      }
    } finally {
      setLoadingSheet(false);
    }
  };

  const handleOpenByUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!accessToken) return;
    const id = extractSpreadsheetId(urlInput);
    if (!id) {
      toast.error('Paste a valid Google Sheets URL or spreadsheet ID.');
      return;
    }
    await loadSpreadsheet(accessToken, id);
  };

  const mappedResult = useMemo(() => {
    if (!tableData || tableData.rows.length === 0) return null;
    return buildContactsFromSheet(tableData.rows, mapping, {
      deduplicate,
      maxRows: MAX_IMPORT_ROWS,
    });
  }, [tableData, mapping, deduplicate]);

  const handleImportSubmit = async (openDialer = false) => {
    if (!profile || !selectedMeta || !mappedResult) return;
    if (mappedResult.contacts.length === 0) {
      toast.error('No valid phone numbers found. Check your Phone column mapping.');
      return;
    }

    setImporting(true);
    const progressToastId =
      mappedResult.contacts.length > 250 ? toast.loading('Importing contacts…') : undefined;
    const onProgress = (written: number, total: number) => {
      if (progressToastId !== undefined) {
        toast.loading(
          `Importing ${written.toLocaleString()} / ${total.toLocaleString()} contacts…`,
          { id: progressToastId }
        );
      }
    };
    try {
      if (importTarget === 'new_list') {
        const name = newListName.trim() || `${selectedMeta.title} (${selectedTab || 'Sheet'})`;
        const created = await createDialListWithContacts(
          profile,
          name,
          `Google Sheet: ${selectedMeta.title}`,
          mappedResult.contacts,
          onProgress
        );
        setExistingLists((prev) => [created, ...prev]);
        toast.success(
          `Created calling list "${created.name}" with ${created.totalCount.toLocaleString()} contacts.`,
          progressToastId !== undefined ? { id: progressToastId } : undefined
        );
        if (openDialer) {
          navigate(`/dialer?listId=${encodeURIComponent(created.id)}`);
        }
      } else if (importTarget === 'existing_list') {
        if (!targetListId) {
          if (progressToastId !== undefined) toast.dismiss(progressToastId);
          toast.error('Select an existing calling list first.');
          return;
        }
        const added = await appendContactsToList(
          targetListId,
          profile,
          mappedResult.contacts,
          onProgress
        );
        const list = existingLists.find((l) => l.id === targetListId);
        toast.success(
          `Added ${added.toLocaleString()} contacts to "${list?.name || 'Calling List'}".`,
          progressToastId !== undefined ? { id: progressToastId } : undefined
        );
        if (openDialer) {
          navigate(`/dialer?listId=${encodeURIComponent(targetListId)}`);
        }
      } else {
        if (progressToastId !== undefined) toast.dismiss(progressToastId);
        let createdCount = 0;
        const maxLeads = Math.min(mappedResult.contacts.length, 100);
        for (const c of mappedResult.contacts.slice(0, maxLeads)) {
          await createLead(profile, {
            name: c.name,
            phone: c.phone,
            email: c.email || '',
            address: c.address || 'Address pending',
            notes: c.notes || '',
            lat: typeof c.lat === 'number' ? c.lat : null,
            lng: typeof c.lng === 'number' ? c.lng : null,
            listName: `Google Sheet: ${selectedMeta.title}`,
            pipelineStage: 'new_lead',
            status: 'new',
          });
          createdCount += 1;
        }
        toast.success(
          `Imported ${createdCount} lead${createdCount === 1 ? '' : 's'} into Leads & CRM${
            mappedResult.contacts.length > maxLeads ? ` (capped at ${maxLeads} per batch)` : ''
          }.`
        );
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Unable to import Google Sheet data.',
        progressToastId !== undefined ? { id: progressToastId } : undefined
      );
    } finally {
      setImporting(false);
    }
  };

  const buildExportPayload = async (dataset: ExportDataset) => {
    if (!profile) throw new Error('Sign in required.');
    if (dataset === 'leads') {
      const leads = await fetchLeads(profile);
      return {
        label: 'CRM Leads',
        headers: ['Lead ID', 'Name', 'Phone', 'Email', 'Address', 'Stage', 'Status', 'Owner', 'Notes', 'Created'],
        rows: leads.map((l) => {
          const st = resolvePipelineStage(l);
          return [
            l.id,
            l.name || '',
            l.phone || '',
            l.email || '',
            l.address || '',
            PIPELINE_STAGE_MAP[st]?.label || st,
            l.status || '',
            l.agentName || '',
            (l.notes || '').replace(/\n+/g, ' '),
            l.createdAt || '',
          ];
        }),
      };
    }
    if (dataset === 'lists') {
      const lists = await fetchLists(profile);
      return {
        label: 'Calling Lists',
        headers: ['List ID', 'Name', 'Source File', 'Total Contacts', 'Pending', 'Callbacks', 'Completed', 'Created'],
        rows: lists.map((l) => [
          l.id,
          l.name,
          l.fileName || '',
          String(l.totalCount),
          String(l.pendingCount),
          String(l.callbackCount),
          String(l.completedCount),
          l.createdAt || '',
        ]),
      };
    }
    if (dataset === 'estimates') {
      if (!canExportFinancials) throw new Error('Your role cannot export estimate financials.');
      const estimates = await fetchEstimates(profile);
      return {
        label: 'Estimates',
        headers: ['Estimate ID', 'Customer', 'Address', 'Title', 'Status', 'Subtotal', 'Tax Rate %', 'Total', 'Deposit', 'Deposit Paid', 'Created'],
        rows: estimates.map((e) => [
          e.id,
          e.leadName || '',
          e.address || '',
          e.title || '',
          e.status || '',
          String(e.subtotal ?? 0),
          String(e.taxRate ?? 0),
          String(e.total ?? 0),
          String(e.depositAmount ?? 0),
          e.depositPaid ? 'Yes' : 'No',
          e.createdAt || '',
        ]),
      };
    }
    if (!canExportFinancials) throw new Error('Your role cannot export job financials.');
    const jobs = await fetchJobs(profile);
    return {
      label: 'Jobs & Projects',
      headers: ['Job ID', 'Customer', 'Address', 'Title', 'Stage', 'Scheduled Date', 'Assigned To', 'Job Value', 'Commission Rate %', 'Commission', 'Payment Status', 'Progress %'],
      rows: jobs.map((j) => [
        j.id,
        j.customerName || '',
        j.address || '',
        j.title || '',
        j.stage || '',
        j.scheduledDate || '',
        j.assignedToName || '',
        String(j.jobValue ?? 0),
        String(j.commissionRate ?? 0),
        String(j.commissionAmount ?? 0),
        j.paymentStatus || '',
        String(j.progressPct ?? 0),
      ]),
    };
  };

  const handlePrepareExport = async () => {
    if (!accessToken) return;
    if ((exportMode === 'append' || exportMode === 'overwrite') && (!selectedMeta || !selectedTab)) {
      toast.error('Select a Google Sheet and tab first, or choose Create New Spreadsheet.');
      return;
    }

    setPreparingExport(true);
    try {
      const payload = await buildExportPayload(exportDataset);
      if (payload.rows.length === 0) {
        toast.info(`No ${payload.label} records found to export.`);
        return;
      }
      setPendingConfirm({
        mode: exportMode,
        dataset: exportDataset,
        datasetLabel: payload.label,
        spreadsheetTitle:
          exportMode === 'create'
            ? newSheetTitle.trim() || `Renova ${payload.label}`
            : selectedMeta?.title || '',
        tabTitle:
          exportMode === 'create'
            ? newTabTitle.trim() || payload.label
            : selectedTab,
        headers: payload.headers,
        rows: payload.rows,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to prepare export.');
    } finally {
      setPreparingExport(false);
    }
  };

  const handleConfirmWrite = async () => {
    if (!accessToken || !pendingConfirm) return;
    setWritingSheet(true);
    try {
      if (pendingConfirm.mode === 'create') {
        const created = await createSpreadsheetWithData(
          accessToken,
          pendingConfirm.spreadsheetTitle,
          pendingConfirm.tabTitle,
          pendingConfirm.headers,
          pendingConfirm.rows
        );
        toast.success(`Created "${created.title}" with ${pendingConfirm.rows.length} rows.`);
        setPendingConfirm(null);
        await loadFiles(accessToken, search);
        await loadSpreadsheet(accessToken, created.spreadsheetId, pendingConfirm.tabTitle);
      } else if (pendingConfirm.mode === 'append' && selectedMeta) {
        const result = await appendSheetRows(
          accessToken,
          selectedMeta.spreadsheetId,
          pendingConfirm.tabTitle,
          pendingConfirm.rows
        );
        toast.success(`Appended ${result.updatedRows} rows to "${selectedMeta.title}".`);
        setPendingConfirm(null);
        await loadSpreadsheet(accessToken, selectedMeta.spreadsheetId, pendingConfirm.tabTitle);
      } else if (pendingConfirm.mode === 'overwrite' && selectedMeta) {
        const result = await overwriteSheetValues(
          accessToken,
          selectedMeta.spreadsheetId,
          pendingConfirm.tabTitle,
          pendingConfirm.headers,
          pendingConfirm.rows
        );
        toast.success(`Updated "${pendingConfirm.tabTitle}" with ${result.updatedRows} rows.`);
        setPendingConfirm(null);
        await loadSpreadsheet(accessToken, selectedMeta.spreadsheetId, pendingConfirm.tabTitle);
      }
    } catch (err) {
      if (!handleAuthFailure(err)) {
        toast.error(err instanceof Error ? err.message : 'Failed to write to Google Sheets.');
      }
    } finally {
      setWritingSheet(false);
    }
  };

  const primaryMappingFields = MAPPING_FIELDS.slice(0, 8);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Google Sheets"
        subtitle="Connect your Google Drive spreadsheets to import calling lists and CRM leads, or export live Renova data with confirmation."
        actions={
          accessToken ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void loadFiles(accessToken, search)}
                disabled={loadingFiles}
                className="btn-secondary text-xs !py-2"
              >
                <RefreshCw size={14} className={loadingFiles ? 'animate-spin' : ''} />
                Refresh
              </button>
              <button
                type="button"
                onClick={handleDisconnect}
                className="btn-secondary text-xs !py-2"
              >
                <Unlink size={14} />
                Disconnect
              </button>
            </div>
          ) : undefined
        }
      />

      {!accessToken ? (
        <section className="surface-panel p-8 sm:p-10 max-w-2xl mx-auto text-center space-y-5">
          <div className="mx-auto h-14 w-14 rounded-2xl bg-[#8BF000]/15 border border-[#8BF000]/35 flex items-center justify-center">
            <Table2 size={26} className="text-[#8BF000]" />
          </div>
          <div className="space-y-2">
            <h2 className="font-display text-2xl font-bold text-[var(--text-primary)]">
              Connect Google Sheets &amp; Drive
            </h2>
            <p className="text-sm text-[var(--text-secondary)] max-w-lg mx-auto leading-relaxed">
              Sign in with Google to browse your spreadsheets, preview any sheet tab, import homeowner
              rows straight into your Power Dialer or CRM Leads, and export live CRM reports back to Google Sheets.
            </p>
          </div>

          {authNotice && (
            <div
              role="alert"
              className="rounded-xl bg-amber-500/10 border border-amber-500/35 px-4 py-3 text-xs text-amber-300 text-left flex items-start gap-2.5"
            >
              <AlertTriangle size={15} className="shrink-0 mt-0.5" />
              <span>{authNotice}</span>
            </div>
          )}

          <div className="flex flex-col items-center gap-3 pt-1">
            <button
              type="button"
              disabled={connecting}
              onClick={() => void handleConnect()}
              className="inline-flex items-center justify-center gap-3 px-6 py-2.5 rounded-full bg-white text-[#1f1f1f] border border-[#dadce0] hover:bg-[#f8f9fa] font-medium text-sm shadow-sm transition-colors disabled:opacity-60"
            >
              {connecting ? (
                <Loader2 size={18} className="animate-spin text-[#4285F4]" />
              ) : (
                <svg className="w-[18px] h-[18px] shrink-0" viewBox="0 0 48 48" aria-hidden="true">
                  <path
                    fill="#EA4335"
                    d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                  />
                  <path
                    fill="#4285F4"
                    d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                  />
                  <path
                    fill="#34A853"
                    d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                  />
                </svg>
              )}
              <span>{connecting ? 'Connecting…' : 'Sign in with Google'}</span>
            </button>
            <p className="text-[11px] text-[var(--text-muted)]">
              Access tokens stay strictly in memory for this browser session and clear automatically on sign-out.
            </p>
          </div>
        </section>
      ) : (
        <div className="grid lg:grid-cols-12 gap-5 items-start">
          {/* Left Panel: Drive Browser + URL Opener */}
          <aside className="lg:col-span-4 space-y-4">
            <section className="surface-panel p-4 space-y-3">
              <div className="text-xs font-bold uppercase tracking-wider text-[#8BF000]">
                Open by URL or ID
              </div>
              <form onSubmit={(e) => void handleOpenByUrl(e)} className="flex gap-2">
                <input
                  type="text"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="Paste Google Sheets link…"
                  className="field-input text-xs"
                />
                <button type="submit" className="btn-secondary !px-3 shrink-0" title="Open sheet">
                  <Link2 size={14} />
                </button>
              </form>
            </section>

            <section className="surface-panel p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-display text-sm font-bold text-[var(--text-primary)]">
                  Your Spreadsheets
                </h2>
                <span className="text-[11px] text-[var(--text-muted)]">{files.length}</span>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void loadFiles(accessToken, search);
                }}
                className="relative"
              >
                <Search
                  size={14}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search Drive sheets…"
                  className="field-input !pl-9 text-xs"
                />
              </form>

              {loadingFiles ? (
                <div className="space-y-2 py-1">
                  {[1, 2, 3, 4].map((i) => (
                    <div
                      key={i}
                      className="h-12 rounded-xl bg-[var(--bg-elevated)] animate-pulse"
                    />
                  ))}
                </div>
              ) : files.length === 0 ? (
                <div className="py-8 text-center text-xs text-[var(--text-secondary)] rounded-xl border border-dashed border-[var(--border-subtle)] space-y-2">
                  <p>No Google Spreadsheets found in Drive.</p>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveActionTab('export');
                      setExportMode('create');
                    }}
                    className="btn-secondary !py-1.5 !px-3 text-xs"
                  >
                    <Plus size={13} />
                    Create your first sheet
                  </button>
                </div>
              ) : (
                <ul className="divide-y divide-[var(--border-subtle)] max-h-[460px] overflow-y-auto -mx-1 px-1">
                  {files.map((f) => {
                    const active = selectedMeta?.spreadsheetId === f.id;
                    return (
                      <li key={f.id}>
                        <button
                          type="button"
                          onClick={() => void loadSpreadsheet(accessToken, f.id)}
                          className={`w-full text-left px-3 py-2.5 rounded-xl transition-colors ${
                            active
                              ? 'bg-[#8BF000]/12 border border-[#8BF000]/40'
                              : 'hover:bg-[var(--bg-elevated)] border border-transparent'
                          }`}
                        >
                          <div className="flex items-start gap-2.5">
                            <Table2
                              size={15}
                              className={`shrink-0 mt-0.5 ${
                                active ? 'text-[#8BF000]' : 'text-[var(--text-muted)]'
                              }`}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="text-xs font-semibold text-[var(--text-primary)] truncate">
                                {f.name}
                              </div>
                              <div className="text-[11px] text-[var(--text-muted)] truncate">
                                {f.modifiedTime
                                  ? `Updated ${new Date(f.modifiedTime).toLocaleDateString()}`
                                  : 'Google Sheet'}
                                {f.ownerName ? ` · ${f.ownerName}` : ''}
                              </div>
                            </div>
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </aside>

          {/* Right Panel: Selected Sheet + Import / Export */}
          <div className="lg:col-span-8 space-y-5">
            {/* Mode Switch */}
            <div className="flex flex-wrap items-center justify-between gap-3 surface-panel p-3.5">
              <div className="flex items-center gap-1 p-1 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                <button
                  type="button"
                  onClick={() => setActiveActionTab('import')}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                    activeActionTab === 'import'
                      ? 'bg-[#8BF000] text-[#070A05]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Upload size={13} />
                  Import to CRM
                </button>
                <button
                  type="button"
                  onClick={() => setActiveActionTab('export')}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                    activeActionTab === 'export'
                      ? 'bg-[#8BF000] text-[#070A05]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Download size={13} />
                  Export CRM to Sheets
                </button>
              </div>

              {selectedMeta && (
                <a
                  href={selectedMeta.spreadsheetUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#8BF000] hover:underline"
                >
                  Open in Google Sheets
                  <ExternalLink size={13} />
                </a>
              )}
            </div>

            {/* Sheet Header & Tab Selector */}
            {selectedMeta && (
              <section className="surface-panel p-5 space-y-4">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold text-[var(--text-muted)]">
                      Active Spreadsheet
                    </div>
                    <h2 className="font-display text-lg font-bold text-[var(--text-primary)] truncate">
                      {selectedMeta.title}
                    </h2>
                  </div>
                  <div className="w-full sm:w-60 space-y-1">
                    <label className="field-label" htmlFor="gs-tab-select">
                      Sheet Tab
                    </label>
                    <select
                      id="gs-tab-select"
                      value={selectedTab}
                      disabled={loadingSheet}
                      onChange={(e) => void handleTabChange(e.target.value)}
                      className="field-input text-xs"
                    >
                      {selectedMeta.sheets.map((s) => (
                        <option key={s.sheetId} value={s.title}>
                          {s.title}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {loadingSheet ? (
                  <div className="space-y-2 py-4">
                    <div className="h-8 rounded-lg bg-[var(--bg-elevated)] animate-pulse" />
                    <div className="h-8 rounded-lg bg-[var(--bg-elevated)] animate-pulse" />
                    <div className="h-8 rounded-lg bg-[var(--bg-elevated)] animate-pulse" />
                  </div>
                ) : tableData && tableData.headers.length > 0 ? (
                  <div className="rounded-xl border border-[var(--border-subtle)] overflow-hidden">
                    <div className="px-3.5 py-2 bg-[var(--bg-elevated)] border-b border-[var(--border-subtle)] flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                      <span>
                        Previewing {Math.min(6, tableData.rows.length)} of {tableData.rows.length} rows
                      </span>
                      <span className="font-mono">{tableData.headers.length} columns</span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="border-b border-[var(--border-subtle)] text-[var(--text-muted)]">
                            {tableData.headers.slice(0, 8).map((h) => (
                              <th key={h} className="py-2 px-3 whitespace-nowrap font-semibold">
                                {h}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-subtle)]">
                          {tableData.rows.slice(0, 6).map((row, idx) => (
                            <tr key={idx}>
                              {tableData.headers.slice(0, 8).map((h) => (
                                <td
                                  key={h}
                                  className="py-2 px-3 text-[var(--text-primary)] max-w-[180px] truncate"
                                >
                                  {row[h] || '—'}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : (
                  <div className="py-6 text-center text-xs text-[var(--text-secondary)] rounded-xl border border-dashed border-[var(--border-subtle)]">
                    This tab is empty. You can export CRM data directly into it using the Export tab.
                  </div>
                )}
              </section>
            )}

            {/* Import Controls */}
            {activeActionTab === 'import' && (
              <section className="surface-panel p-5 space-y-4">
                <div>
                  <h3 className="font-display text-base font-bold text-[var(--text-primary)]">
                    Import Sheet Rows into CRM
                  </h3>
                  <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                    Select a spreadsheet on the left, verify the column mapping, and load rows into a Calling List or Leads &amp; CRM.
                  </p>
                </div>

                {!selectedMeta ? (
                  <div className="py-8 text-center text-xs text-[var(--text-secondary)] rounded-xl border border-dashed border-[var(--border-subtle)]">
                    Choose a Google Sheet from the list on the left or paste its link to begin importing.
                  </div>
                ) : (
                  <>
                    <div className="grid sm:grid-cols-3 gap-2">
                      {(
                        [
                          { id: 'new_list', label: 'New Calling List' },
                          { id: 'existing_list', label: 'Existing Calling List' },
                          { id: 'crm_leads', label: 'CRM Leads' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setImportTarget(opt.id)}
                          className={`py-2 px-3 rounded-xl text-xs font-semibold border transition-colors ${
                            importTarget === opt.id
                              ? 'border-[#8BF000] bg-[#8BF000]/12 text-[#8BF000]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>

                    {importTarget === 'new_list' && (
                      <div className="space-y-1">
                        <label className="field-label" htmlFor="gs-new-list-name">
                          Calling List Name
                        </label>
                        <input
                          id="gs-new-list-name"
                          type="text"
                          value={newListName}
                          onChange={(e) => setNewListName(e.target.value)}
                          className="field-input text-xs"
                        />
                      </div>
                    )}

                    {importTarget === 'existing_list' && (
                      <div className="space-y-1">
                        <label className="field-label" htmlFor="gs-existing-list">
                          Target Calling List
                        </label>
                        <select
                          id="gs-existing-list"
                          value={targetListId}
                          onChange={(e) => setTargetListId(e.target.value)}
                          className="field-input text-xs"
                        >
                          {existingLists.length === 0 && <option value="">No calling lists yet</option>}
                          {existingLists.map((l) => (
                            <option key={l.id} value={l.id}>
                              {l.name} ({l.totalCount} contacts)
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    {tableData && tableData.headers.length > 0 && (
                      <div className="space-y-3 rounded-xl bg-[var(--bg-elevated)]/50 border border-[var(--border-subtle)] p-4">
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                          {primaryMappingFields.map((field) => {
                            const missing = field.required && !mapping[field.key];
                            return (
                              <div key={field.key} className="space-y-1">
                                <label
                                  className={`text-[11px] font-semibold block ${
                                    missing ? 'text-amber-400' : 'text-[var(--text-secondary)]'
                                  }`}
                                >
                                  {field.label}
                                  {field.required && <span className="text-[#8BF000]"> *</span>}
                                </label>
                                <select
                                  value={mapping[field.key]}
                                  onChange={(e) =>
                                    setMapping((prev) => ({
                                      ...prev,
                                      [field.key]: e.target.value as ColumnMappingKey | string,
                                    }))
                                  }
                                  className="field-input !py-1.5 text-xs"
                                >
                                  <option value="">— Skip —</option>
                                  {tableData.headers.map((h) => (
                                    <option key={h} value={h}>
                                      {h}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            );
                          })}
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                          <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={deduplicate}
                              onChange={(e) => setDeduplicate(e.target.checked)}
                              className="accent-[#8BF000]"
                            />
                            Remove duplicate phone numbers
                          </label>
                          {mappedResult && (
                            <span
                              className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
                                mappedResult.contacts.length > 0 ? 'text-[#8BF000]' : 'text-rose-400'
                              }`}
                            >
                              <CheckCircle2 size={13} />
                              {mappedResult.contacts.length} ready
                              {mappedResult.duplicatesSkipped > 0
                                ? ` · ${mappedResult.duplicatesSkipped} dupes skipped`
                                : ''}
                            </span>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-2">
                      {importTarget === 'crm_leads' ? (
                        <button
                          type="button"
                          disabled={importing || !mappedResult || mappedResult.contacts.length === 0}
                          onClick={() => void handleImportSubmit(false)}
                          className="btn-primary text-xs"
                        >
                          {importing ? <Loader2 size={14} className="animate-spin" /> : <Users size={14} />}
                          Import to Leads &amp; CRM
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={importing || !mappedResult || mappedResult.contacts.length === 0}
                            onClick={() => void handleImportSubmit(false)}
                            className="btn-secondary text-xs"
                          >
                            {importing ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
                            Import Contacts
                          </button>
                          <button
                            type="button"
                            disabled={importing || !mappedResult || mappedResult.contacts.length === 0}
                            onClick={() => void handleImportSubmit(true)}
                            className="btn-primary text-xs"
                          >
                            {importing ? <Loader2 size={14} className="animate-spin" /> : <PhoneCall size={14} />}
                            Import &amp; Open Dialer
                          </button>
                        </>
                      )}
                    </div>
                  </>
                )}
              </section>
            )}

            {/* Export Controls */}
            {activeActionTab === 'export' && (
              <section className="surface-panel p-5 space-y-4">
                <div>
                  <h3 className="font-display text-base font-bold text-[var(--text-primary)]">
                    Export Live CRM Data to Google Sheets
                  </h3>
                  <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                    Creates a new spreadsheet or updates an existing tab after you review and confirm.
                  </p>
                </div>

                <div className="grid sm:grid-cols-2 gap-3.5">
                  <div className="space-y-1">
                    <label className="field-label" htmlFor="gs-export-dataset">
                      CRM Dataset
                    </label>
                    <select
                      id="gs-export-dataset"
                      value={exportDataset}
                      onChange={(e) => {
                        const val = e.target.value as ExportDataset;
                        setExportDataset(val);
                        const labels: Record<ExportDataset, string> = {
                          leads: 'Leads',
                          lists: 'Calling Lists',
                          estimates: 'Estimates',
                          jobs: 'Jobs',
                        };
                        setNewTabTitle(labels[val]);
                      }}
                      className="field-input text-xs"
                    >
                      <option value="leads">Leads &amp; Pipeline</option>
                      <option value="lists">Calling Lists Summary</option>
                      {canExportFinancials && <option value="estimates">Estimates &amp; Proposals</option>}
                      {canExportFinancials && <option value="jobs">Projects &amp; Jobs</option>}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label className="field-label" htmlFor="gs-export-mode">
                      Write Action
                    </label>
                    <select
                      id="gs-export-mode"
                      value={exportMode}
                      onChange={(e) => setExportMode(e.target.value as ExportTargetMode)}
                      className="field-input text-xs"
                    >
                      <option value="create">Create New Google Sheet</option>
                      <option value="append" disabled={!selectedMeta}>
                        Append Rows to Selected Tab
                      </option>
                      <option value="overwrite" disabled={!selectedMeta}>
                        Overwrite Selected Tab
                      </option>
                    </select>
                  </div>
                </div>

                {exportMode === 'create' ? (
                  <div className="grid sm:grid-cols-2 gap-3.5">
                    <div className="space-y-1">
                      <label className="field-label" htmlFor="gs-new-sheet-title">
                        New Spreadsheet Name
                      </label>
                      <input
                        id="gs-new-sheet-title"
                        type="text"
                        value={newSheetTitle}
                        onChange={(e) => setNewSheetTitle(e.target.value)}
                        className="field-input text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="field-label" htmlFor="gs-new-tab-title">
                        Tab Name
                      </label>
                      <input
                        id="gs-new-tab-title"
                        type="text"
                        value={newTabTitle}
                        onChange={(e) => setNewTabTitle(e.target.value)}
                        className="field-input text-xs"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-4 py-3 text-xs text-[var(--text-secondary)]">
                    Target:{' '}
                    <span className="font-semibold text-[var(--text-primary)]">
                      {selectedMeta?.title || 'Select a sheet'}
                    </span>{' '}
                    → Tab{' '}
                    <span className="font-semibold text-[#8BF000]">
                      {selectedTab || 'none'}
                    </span>
                    {exportMode === 'overwrite' && (
                      <span className="block text-amber-300 mt-1">
                        Overwriting clears existing cells in this tab before writing fresh CRM data.
                      </span>
                    )}
                  </div>
                )}

                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={preparingExport}
                    onClick={() => void handlePrepareExport()}
                    className="btn-primary text-xs"
                  >
                    {preparingExport ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Download size={14} />
                    )}
                    Review &amp; Export
                  </button>
                </div>
              </section>
            )}
          </div>
        </div>
      )}

      {/* Mandatory Confirmation Dialog before any Google Sheets write */}
      {pendingConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="surface-panel max-w-md w-full p-6 space-y-4 border border-[var(--border-strong)]">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <AlertTriangle size={18} className="text-amber-400 shrink-0" />
                <h3 className="font-display text-lg font-bold text-[var(--text-primary)]">
                  {pendingConfirm.mode === 'overwrite'
                    ? 'Overwrite Google Sheet Tab?'
                    : pendingConfirm.mode === 'append'
                      ? 'Append Rows to Google Sheet?'
                      : 'Create New Google Sheet?'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setPendingConfirm(null)}
                className="p-1 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X size={16} />
              </button>
            </div>

            <div className="text-xs text-[var(--text-secondary)] space-y-2 leading-relaxed">
              <p>
                {pendingConfirm.mode === 'overwrite'
                  ? 'This will clear all existing values in the selected tab and replace them with fresh CRM records.'
                  : pendingConfirm.mode === 'append'
                    ? 'This will add new rows to the bottom of the selected tab without deleting existing data.'
                    : 'This will create a new Google Spreadsheet in your Google Drive and populate it with live CRM records.'}
              </p>
              <div className="rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3 space-y-1 text-[var(--text-primary)]">
                <div>
                  <span className="text-[var(--text-muted)]">Spreadsheet:</span>{' '}
                  <strong>{pendingConfirm.spreadsheetTitle}</strong>
                </div>
                <div>
                  <span className="text-[var(--text-muted)]">Tab:</span>{' '}
                  <strong>{pendingConfirm.tabTitle}</strong>
                </div>
                <div>
                  <span className="text-[var(--text-muted)]">Dataset:</span>{' '}
                  <strong>{pendingConfirm.datasetLabel}</strong>
                </div>
                <div>
                  <span className="text-[var(--text-muted)]">Rows to write:</span>{' '}
                  <strong className="text-[#8BF000]">{pendingConfirm.rows.length}</strong>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={writingSheet}
                onClick={() => setPendingConfirm(null)}
                className="btn-secondary text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={writingSheet}
                onClick={() => void handleConfirmWrite()}
                className="btn-primary text-xs"
              >
                {writingSheet ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                Confirm &amp; Write
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
