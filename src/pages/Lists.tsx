import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import Papa from 'papaparse';
import {
  Upload,
  RotateCcw,
  Trash2,
  Users,
  Plus,
  ArrowRight,
  Download,
  Play,
  FileSpreadsheet,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '../lib/auth';
import {
  createDialListWithContacts,
  deleteDialList,
  fetchListContacts,
  fetchLists,
  fetchTeamUsers,
  requeueUnansweredContacts,
  SAMPLE_FLORIDA_CONTACTS,
} from '../lib/db';
import { isMainAdminUser, isManagerOrAbove } from '../lib/rbac';
import {
  EDGEWATER_MAIN_FILE_NAME,
  EDGEWATER_MAIN_LIST_NAME,
  MAX_IMPORT_ROWS,
  SPREADSHEET_ACCEPT,
  autoMapColumns,
  buildContactsFromSheet,
  downloadCallingListTemplate,
  exportContactsToExcel,
  isMainDialList,
  parseEdgewaterMainSheet,
} from '../lib/spreadsheetImport';
import { Loader2 } from 'lucide-react';
import { fmtDate, type DialList, type UserProfile } from '../types';
import { PageHeader } from '../components/PageHeader';
import { ProgressBar } from '../components/StatusLabels';
import { AssignModal } from '../components/AssignModal';
import {
  SpreadsheetImportModal,
  type SpreadsheetImportResult,
} from '../components/SpreadsheetImportModal';

export function Lists() {
  const { profile } = useAuth();
  const navigate = useNavigate();
  const [lists, setLists] = useState<DialList[]>([]);
  const [teamUsers, setTeamUsers] = useState<UserProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [assignTarget, setAssignTarget] = useState<DialList | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importInitialFile, setImportInitialFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [edgewaterBusy, setEdgewaterBusy] = useState(false);
  const [edgewaterProgress, setEdgewaterProgress] = useState<{
    written: number;
    total: number;
  } | null>(null);
  const quickFileRef = useRef<HTMLInputElement | null>(null);

  const isAdmin = isManagerOrAbove(profile);
  const canDeleteList = isMainAdminUser(profile);
  const hasEdgewaterMainList = lists.some((l) => isMainDialList(l));

  const load = useCallback(async () => {
    if (!profile) return;
    setLoading(true);
    try {
      const [fetched, users] = await Promise.all([
        fetchLists(profile),
        isAdmin ? fetchTeamUsers() : Promise.resolve([]),
      ]);
      setLists(fetched);
      setTeamUsers(users);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to load lists.');
    } finally {
      setLoading(false);
    }
  }, [profile, isAdmin]);

  useEffect(() => {
    void load();
  }, [load]);

  const openImportWithFile = (file: File | null) => {
    setImportInitialFile(file);
    setImportOpen(true);
  };

  const handleImported = async (result: SpreadsheetImportResult) => {
    if (result.createdList) {
      setLists((prev) => [result.createdList!, ...prev]);
    } else {
      await load();
    }
    if (result.openDialer) {
      navigate(`/dialer?listId=${encodeURIComponent(result.listId)}`);
    }
  };

  const handleSample = async () => {
    if (!profile) return;
    setUploading(true);
    try {
      const created = await createDialListWithContacts(
        profile,
        'Tampa Bay Storm Belt — Sample List',
        'tampa-bay-sample.csv',
        SAMPLE_FLORIDA_CONTACTS
      );
      setLists((prev) => [created, ...prev]);
      toast.success('Sample dialing list added.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create sample list.');
    } finally {
      setUploading(false);
    }
  };

  const handleLoadEdgewaterMain = async () => {
    if (!profile) return;
    if (hasEdgewaterMainList) {
      const existing = lists.find((l) => isMainDialList(l));
      if (existing) navigate(`/dialer?listId=${encodeURIComponent(existing.id)}`);
      return;
    }
    setEdgewaterBusy(true);
    setEdgewaterProgress({ written: 0, total: 0 });
    try {
      const parsed = await parseEdgewaterMainSheet();
      const sheet = parsed.sheets[0];
      const mapping = autoMapColumns(sheet.headers);
      const mapped = buildContactsFromSheet(sheet.rows, mapping, {
        deduplicate: true,
        maxRows: MAX_IMPORT_ROWS,
      });
      if (mapped.contacts.length === 0) {
        throw new Error('No valid phone numbers found in Edgewater Hail Ready sheet.');
      }
      setEdgewaterProgress({ written: 0, total: mapped.contacts.length });
      const created = await createDialListWithContacts(
        profile,
        EDGEWATER_MAIN_LIST_NAME,
        EDGEWATER_MAIN_FILE_NAME,
        mapped.contacts,
        (written, total) => setEdgewaterProgress({ written, total })
      );
      setLists((prev) => [created, ...prev]);
      toast.success(
        `Loaded "${created.name}" with ${created.totalCount.toLocaleString()} contacts (${mapped.duplicatesSkipped} duplicates removed).`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to import Edgewater Hail Ready list.');
    } finally {
      setEdgewaterBusy(false);
      setEdgewaterProgress(null);
    }
  };

  const handleRequeue = async (list: DialList) => {
    setBusyId(list.id);
    try {
      const count = await requeueUnansweredContacts(list.id);
      if (count === 0) {
        toast.info('No unanswered or busy contacts to requeue.');
      } else {
        toast.success(`Requeued ${count} contact${count === 1 ? '' : 's'} back to pending.`);
        await load();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to requeue contacts.');
    } finally {
      setBusyId(null);
    }
  };

  const handleExportCsv = async (list: DialList) => {
    try {
      const contacts = await fetchListContacts(list.id, undefined, MAX_IMPORT_ROWS);
      const csv = Papa.unparse(
        contacts.map((c) => ({
          Name: c.name,
          Phone: c.phone,
          Email: c.email,
          Address: c.address,
          Status: c.status,
          Outcome: c.outcome,
          Attempts: c.attempts,
          Notes: c.notes,
        }))
      );
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${list.name.replace(/[^\w-]+/g, '-')}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to export CSV.');
    }
  };

  const handleExportExcel = async (list: DialList) => {
    try {
      const contacts = await fetchListContacts(list.id, undefined, MAX_IMPORT_ROWS);
      exportContactsToExcel(list.name, contacts);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to export Excel workbook.');
    }
  };

  const handleDelete = async (list: DialList) => {
    setBusyId(list.id);
    try {
      await deleteDialList(list.id);
      setLists((prev) => prev.filter((l) => l.id !== list.id));
      toast.success(`Deleted "${list.name}".`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to delete list.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Dialing Lists"
        subtitle="Upload Excel (.xlsx, .xls) or CSV contact sheets, map columns, remove duplicates, and load straight into the Power Dialer."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={uploading}
              onClick={handleSample}
              className="btn-secondary text-xs"
            >
              <Plus size={14} />
              Load sample list
            </button>
            <button
              type="button"
              onClick={() => openImportWithFile(null)}
              className="btn-primary text-xs"
            >
              <FileSpreadsheet size={14} />
              Import Excel / CSV
            </button>
          </div>
        }
      />

      {/* Hidden quick picker for dropzone */}
      <input
        ref={quickFileRef}
        type="file"
        accept={SPREADSHEET_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) openImportWithFile(file);
        }}
      />

      {/* Excel / CSV Dropzone Bar */}
      <section
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const file = e.dataTransfer.files?.[0];
          if (file) openImportWithFile(file);
        }}
        className={`surface-panel p-5 border-2 border-dashed transition-colors ${
          dragging ? '!border-[#8BF000] !bg-[#8BF000]/10' : 'border-[var(--border-strong)]'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="h-11 w-11 rounded-xl bg-[#8BF000]/15 border border-[#8BF000]/35 flex items-center justify-center shrink-0">
              <Upload size={19} className="text-[#8BF000]" />
            </div>
            <div className="min-w-0">
              <div className="font-display text-sm sm:text-base font-bold text-[var(--text-primary)]">
                Drop an Excel or CSV sheet to create a calling list
              </div>
              <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                Supports .xlsx, .xls, .xlsm, .ods, .csv, and .tsv · Up to{' '}
                {MAX_IMPORT_ROWS.toLocaleString()} contacts per upload (25 MB max), duplicate cleanup
                &amp; instant Dialer loading.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => downloadCallingListTemplate('xlsx')}
              className="btn-secondary !py-1.5 !px-3 text-xs"
            >
              <Download size={13} />
              Template .xlsx
            </button>
            <button
              type="button"
              onClick={() => downloadCallingListTemplate('csv')}
              className="btn-secondary !py-1.5 !px-3 text-xs"
            >
              <Download size={13} />
              Template .csv
            </button>
            <button
              type="button"
              onClick={() => quickFileRef.current?.click()}
              className="btn-primary text-xs"
            >
              <FileSpreadsheet size={14} />
              Choose File
            </button>
          </div>
        </div>

        {!loading && !hasEdgewaterMainList && (
          <div className="mt-4 pt-4 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-[var(--text-secondary)]">
              <span className="font-semibold text-[var(--text-primary)]">
                Edgewater Hail Ready (Main List)
              </span>{' '}
              — 5,397 Edgewater, FL contacts (5,216 unique numbers, GPS coordinates included).
            </div>
            <button
              type="button"
              disabled={edgewaterBusy}
              onClick={() => void handleLoadEdgewaterMain()}
              className="btn-primary !py-1.5 !px-3.5 text-xs shrink-0"
            >
              {edgewaterBusy ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <FileSpreadsheet size={13} />
              )}
              {edgewaterBusy && edgewaterProgress && edgewaterProgress.total > 0
                ? `Loading ${edgewaterProgress.written.toLocaleString()} / ${edgewaterProgress.total.toLocaleString()}…`
                : 'Load Edgewater Main List'}
            </button>
            {edgewaterBusy && edgewaterProgress && edgewaterProgress.total > 0 && (
              <div className="w-full h-1.5 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                <div
                  className="h-full bg-[#8BF000] transition-all duration-200"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round(
                        (edgewaterProgress.written / Math.max(1, edgewaterProgress.total)) * 100
                      )
                    )}%`,
                  }}
                />
              </div>
            )}
          </div>
        )}
      </section>

      {/* Lists Table */}
      <section className="surface-panel overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-10 rounded-lg bg-[var(--bg-elevated)] animate-pulse" />
            ))}
          </div>
        ) : lists.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <h3 className="font-display text-lg font-bold text-[var(--text-primary)]">
              No dialing lists yet
            </h3>
            <p className="text-sm text-[var(--text-secondary)] max-w-md mx-auto">
              Upload any Excel workbook or homeowner CSV sheet — or load our sample Renova
              Restoration &amp; Roofing list — to start dialing immediately.
            </p>
            <div className="pt-2 flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => openImportWithFile(null)}
                className="btn-primary text-xs"
              >
                <FileSpreadsheet size={14} />
                Import Excel / CSV
              </button>
              <button type="button" onClick={handleSample} className="btn-secondary text-xs">
                <Plus size={14} />
                Load sample list
              </button>
            </div>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-xs font-medium text-[var(--text-secondary)]">
                  <th className="py-3 px-4">List</th>
                  <th className="py-3 px-4">Progress</th>
                  <th className="py-3 px-4 text-right">Pending</th>
                  <th className="py-3 px-4 text-right">Callbacks</th>
                  <th className="py-3 px-4 text-right">Completed</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] text-sm">
                {lists.map((l) => (
                  <tr key={l.id} className="hover:bg-[var(--bg-elevated)]/60 transition-colors">
                    <td className="py-3.5 px-4">
                      <Link
                        to={`/lists/${l.id}`}
                        className="font-semibold text-[var(--text-primary)] hover:text-[#8BF000] inline-flex items-center gap-1.5"
                      >
                        <span>{l.name}</span>
                        {isMainDialList(l) && (
                          <span className="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-[#8BF000]/15 text-[#8BF000]">
                            Main
                          </span>
                        )}
                        <ArrowRight size={13} className="text-[var(--text-muted)]" />
                      </Link>
                      <div className="text-xs text-[var(--text-secondary)] mt-0.5 tabular-nums">
                        {l.totalCount.toLocaleString()} contacts · {l.assignedTo.length} rep
                        {l.assignedTo.length === 1 ? '' : 's'} · {fmtDate(l.createdAt)}
                        {l.fileName ? ` · ${l.fileName}` : ''}
                      </div>
                    </td>
                    <td className="py-3.5 px-4 w-52">
                      <ProgressBar completed={l.completedCount} total={l.totalCount} />
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-[var(--text-primary)] tabular-nums">
                      {l.pendingCount}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-sky-500 tabular-nums">
                      {l.callbackCount}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-emerald-500 tabular-nums">
                      {l.completedCount}
                    </td>
                    <td className="py-3.5 px-4">
                      <div className="flex items-center justify-end gap-1.5">
                        <Link
                          to={`/dialer?listId=${encodeURIComponent(l.id)}`}
                          className="btn-primary !py-1.5 !px-2.5 text-xs mr-1"
                          title="Open in Power Dialer"
                        >
                          <Play size={12} />
                          Dial
                        </Link>
                        <button
                          type="button"
                          disabled={busyId === l.id}
                          onClick={() => void handleRequeue(l)}
                          className="p-2 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
                          title="Requeue unanswered/busy contacts"
                        >
                          <RotateCcw size={15} />
                        </button>
                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() => setAssignTarget(l)}
                            className="p-2 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
                            title="Assign reps"
                          >
                            <Users size={15} />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleExportExcel(l)}
                          className="p-2 rounded-lg text-[var(--text-secondary)] hover:text-[#8BF000] hover:bg-[var(--bg-elevated)]"
                          title="Download Excel (.xlsx)"
                        >
                          <FileSpreadsheet size={15} />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleExportCsv(l)}
                          className="p-2 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
                          title="Download CSV"
                        >
                          <Download size={15} />
                        </button>
                        {canDeleteList && (
                          <button
                            type="button"
                            disabled={busyId === l.id}
                            onClick={() => void handleDelete(l)}
                            className="p-2 rounded-lg text-[var(--text-secondary)] hover:text-rose-500 hover:bg-rose-500/10"
                            title="Delete list (Main Admin only)"
                          >
                            <Trash2 size={15} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <AssignModal
        list={assignTarget}
        users={teamUsers}
        onClose={() => setAssignTarget(null)}
        onSaved={(id, assignedTo) =>
          setLists((prev) => prev.map((l) => (l.id === id ? { ...l, assignedTo } : l)))
        }
      />

      <SpreadsheetImportModal
        open={importOpen}
        onClose={() => {
          setImportOpen(false);
          setImportInitialFile(null);
        }}
        existingLists={lists}
        initialFile={importInitialFile}
        onImported={(result) => void handleImported(result)}
      />
    </div>
  );
}
