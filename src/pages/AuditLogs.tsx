import { useEffect, useMemo, useState } from 'react';
import { ShieldCheck, Search, RefreshCw, Lock } from 'lucide-react';
import { toast } from 'sonner';
import { PageHeader } from '../components/PageHeader';
import { useAuth } from '../lib/auth';
import { fetchAuditLogs } from '../lib/db';
import { canAccessAuditLogs } from '../lib/rbac';
import { fmtDate, type AuditLogCategory, type AuditLogEntry } from '../types';

const CATEGORY_META: Record<AuditLogCategory, { label: string; cls: string }> = {
  auth: { label: 'Auth', cls: 'bg-sky-500/15 border-sky-500/35 text-sky-400' },
  employee: { label: 'Employee', cls: 'bg-[#8BF000]/15 border-[#8BF000]/35 text-[#8BF000]' },
  lead: { label: 'Lead', cls: 'bg-emerald-500/15 border-emerald-500/35 text-emerald-400' },
  financial: { label: 'Financial', cls: 'bg-amber-500/15 border-amber-500/35 text-amber-400' },
  settings: { label: 'Settings', cls: 'bg-indigo-500/15 border-indigo-500/35 text-indigo-400' },
  security: { label: 'Security', cls: 'bg-rose-500/15 border-rose-500/40 text-rose-400' },
};

export function AuditLogs() {
  const { profile } = useAuth();
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<'all' | AuditLogCategory>('all');

  const load = async () => {
    setLoading(true);
    try {
      const items = await fetchAuditLogs();
      setLogs(items);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to load audit logs.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!canAccessAuditLogs(profile)) return;
    void load();
  }, [profile]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return logs.filter((entry) => {
      if (category !== 'all' && entry.category !== category) return false;
      if (!q) return true;
      return (
        entry.action.toLowerCase().includes(q) ||
        entry.actorName.toLowerCase().includes(q) ||
        entry.actorEmail.toLowerCase().includes(q) ||
        entry.targetLabel.toLowerCase().includes(q) ||
        entry.details.toLowerCase().includes(q)
      );
    });
  }, [logs, query, category]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Security Audit Logs"
        subtitle="Immutable chronological record of authentication, role changes, deletions, financial adjustments, and blocked attempts."
        actions={
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="btn-secondary text-xs"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            Refresh
          </button>
        }
      />

      <div className="surface-panel p-4 flex flex-col sm:flex-row gap-3 items-stretch sm:items-center justify-between">
        <div className="relative flex-1 max-w-md">
          <Search
            size={15}
            className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by action, employee, email, or details..."
            className="input-field pl-9 w-full"
          />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(['all', 'auth', 'employee', 'lead', 'financial', 'settings', 'security'] as const).map(
            (cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                  category === cat
                    ? 'bg-[#8BF000] text-[#070A05] border-[#8BF000]'
                    : 'bg-[var(--bg-elevated)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {cat === 'all' ? 'All' : CATEGORY_META[cat].label}
              </button>
            )
          )}
        </div>
      </div>

      <div className="surface-panel overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
            <ShieldCheck size={16} className="text-[#8BF000]" />
            <span>{filtered.length} recorded events</span>
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-muted)]">
            <Lock size={12} />
            Append-only · Cannot be edited or deleted
          </span>
        </div>

        {loading ? (
          <div className="p-10 text-center text-sm text-[var(--text-secondary)]">
            Loading audit logs…
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-[var(--text-secondary)]">
            No audit events match your filter yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[var(--bg-elevated)] text-[var(--text-muted)] uppercase tracking-wider text-[10px]">
                <tr>
                  <th className="px-4 py-3">Timestamp</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3">Action</th>
                  <th className="px-4 py-3">Actor</th>
                  <th className="px-4 py-3">Target</th>
                  <th className="px-4 py-3">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {filtered.map((entry) => {
                  const meta = CATEGORY_META[entry.category] || CATEGORY_META.security;
                  return (
                    <tr key={entry.id} className="hover:bg-white/[0.02]">
                      <td className="px-4 py-3 whitespace-nowrap font-mono text-[11px] text-[var(--text-secondary)]">
                        {fmtDate(entry.createdAt)}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span
                          className={`inline-flex px-2 py-0.5 rounded-md border text-[10px] font-bold ${meta.cls}`}
                        >
                          {meta.label}
                        </span>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                        {entry.action}
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-[var(--text-primary)]">
                          {entry.actorName || 'Unknown'}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          {entry.actorEmail} · {entry.actorRole}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-[var(--text-secondary)]">
                        {entry.targetLabel || entry.targetId}
                      </td>
                      <td className="px-4 py-3 text-[var(--text-secondary)] max-w-md">
                        {entry.details}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
