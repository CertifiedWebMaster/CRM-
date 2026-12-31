import { useEffect, useState } from 'react';
import { DollarSign, History, RefreshCw, Plus, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { PageHeader } from '../components/PageHeader';
import { useAuth } from '../lib/auth';
import {
  fetchEstimates,
  fetchFinancialAdjustments,
  fetchJobs,
  recordFinancialAdjustment,
} from '../lib/db';
import { canAdjustFinancials } from '../lib/rbac';
import {
  fmtCurrency,
  fmtDate,
  type Estimate,
  type FinancialAdjustment,
  type FinancialTargetType,
  type Job,
} from '../types';

export function FinancialAdjustments() {
  const { profile } = useAuth();
  const [adjustments, setAdjustments] = useState<FinancialAdjustment[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [estimates, setEstimates] = useState<Estimate[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [targetType, setTargetType] = useState<FinancialTargetType>('job');
  const [targetId, setTargetId] = useState('');
  const [field, setField] = useState('jobValue');
  const [originalValue, setOriginalValue] = useState('');
  const [newValue, setNewValue] = useState('');
  const [customLabel, setCustomLabel] = useState('');
  const [reason, setReason] = useState('');

  const load = async () => {
    if (!profile || !canAdjustFinancials(profile)) return;
    setLoading(true);
    try {
      const [adj, jb, est] = await Promise.all([
        fetchFinancialAdjustments(),
        fetchJobs(profile),
        fetchEstimates(profile),
      ]);
      setAdjustments(adj);
      setJobs(jb);
      setEstimates(est);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to load financial records.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [profile]);

  const handleSelectRecord = (id: string) => {
    setTargetId(id);
    if (targetType === 'job') {
      const j = jobs.find((item) => item.id === id);
      if (j) {
        setCustomLabel(`${j.customerName} — ${j.title}`);
        const val =
          field === 'commissionRate'
            ? j.commissionRate
            : field === 'commissionAmount'
              ? j.commissionAmount
              : j.jobValue;
        setOriginalValue(String(val ?? 0));
      }
    } else if (targetType === 'estimate') {
      const e = estimates.find((item) => item.id === id);
      if (e) {
        setCustomLabel(`${e.leadName} — ${e.title}`);
        const val =
          field === 'subtotal'
            ? e.subtotal
            : field === 'taxRate'
              ? e.taxRate
              : field === 'depositAmount'
                ? e.depositAmount
                : e.total;
        setOriginalValue(String(val ?? 0));
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile) return;
    const origNum = Number(originalValue);
    const newNum = Number(newValue);
    if (!Number.isFinite(origNum) || !Number.isFinite(newNum)) {
      toast.error('Enter valid numeric original and adjusted values.');
      return;
    }
    if (reason.trim().length < 3) {
      toast.error('A clear reason is required for every financial adjustment.');
      return;
    }
    setSaving(true);
    try {
      await recordFinancialAdjustment({
        targetType,
        targetId: targetId || 'company_ledger',
        targetLabel: customLabel.trim() || targetId || 'Company Financial Record',
        field: field.trim() || 'amount',
        originalValue: origNum,
        newValue: newNum,
        reason: reason.trim(),
      });
      toast.success('Financial adjustment recorded and audited.');
      setNewValue('');
      setReason('');
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to save adjustment.');
    } finally {
      setSaving(false);
    }
  };

  const totalRevenue = jobs.reduce((sum, j) => sum + (j.jobValue || 0), 0);
  const totalCommissions = jobs.reduce((sum, j) => sum + (j.commissionAmount || 0), 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Financial Adjustments Ledger"
        subtitle="Authorized Managers and Administrators can correct sales totals, job values, estimates, and commissions with full audit traceability."
        actions={
          <button type="button" onClick={() => void load()} className="btn-secondary text-xs">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            Refresh
          </button>
        }
      />

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="surface-panel p-5">
          <div className="text-xs font-semibold text-[var(--text-secondary)]">Total Job Revenue</div>
          <div className="font-display text-2xl font-bold text-[#8BF000] mt-1">
            {fmtCurrency(totalRevenue)}
          </div>
        </div>
        <div className="surface-panel p-5">
          <div className="text-xs font-semibold text-[var(--text-secondary)]">
            Total Commissions
          </div>
          <div className="font-display text-2xl font-bold text-[var(--text-primary)] mt-1">
            {fmtCurrency(totalCommissions)}
          </div>
        </div>
        <div className="surface-panel p-5">
          <div className="text-xs font-semibold text-[var(--text-secondary)]">
            Audited Adjustments
          </div>
          <div className="font-display text-2xl font-bold text-sky-400 mt-1">
            {adjustments.length}
          </div>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="surface-panel p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
            <Plus size={16} className="text-[#8BF000]" />
            <span>Record Financial Adjustment</span>
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-muted)]">
            <ShieldCheck size={13} className="text-[#8BF000]" />
            Logged with actor, timestamp &amp; original value
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <label className="block space-y-1">
            <span className="text-xs font-semibold text-[var(--text-secondary)]">Target Type</span>
            <select
              value={targetType}
              onChange={(e) => {
                const next = e.target.value as FinancialTargetType;
                setTargetType(next);
                setTargetId('');
                setField(
                  next === 'job'
                    ? 'jobValue'
                    : next === 'estimate'
                      ? 'total'
                      : next === 'commission'
                        ? 'commissionAmount'
                        : 'total'
                );
              }}
              className="input-field w-full"
            >
              <option value="job">Job Value / Commission</option>
              <option value="estimate">Estimate / Proposal</option>
              <option value="revenue_total">Company Revenue Total</option>
              <option value="commission">Commission Correction</option>
              <option value="company_report">Reporting Total</option>
            </select>
          </label>

          {targetType === 'job' ? (
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-[var(--text-secondary)]">Select Job</span>
              <select
                value={targetId}
                onChange={(e) => handleSelectRecord(e.target.value)}
                className="input-field w-full"
                required
              >
                <option value="">Choose a job…</option>
                {jobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.customerName} — {fmtCurrency(j.jobValue)}
                  </option>
                ))}
              </select>
            </label>
          ) : targetType === 'estimate' ? (
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-[var(--text-secondary)]">
                Select Estimate
              </span>
              <select
                value={targetId}
                onChange={(e) => handleSelectRecord(e.target.value)}
                className="input-field w-full"
                required
              >
                <option value="">Choose an estimate…</option>
                {estimates.map((est) => (
                  <option key={est.id} value={est.id}>
                    {est.leadName} — {fmtCurrency(est.total)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-[var(--text-secondary)]">
                Record Label
              </span>
              <input
                type="text"
                value={customLabel}
                onChange={(e) => setCustomLabel(e.target.value)}
                placeholder="e.g., Q4 Roofing Revenue Correction"
                className="input-field w-full"
                required
              />
            </label>
          )}

          <label className="block space-y-1">
            <span className="text-xs font-semibold text-[var(--text-secondary)]">Field</span>
            <select
              value={field}
              onChange={(e) => setField(e.target.value)}
              className="input-field w-full"
            >
              {targetType === 'job' ? (
                <>
                  <option value="jobValue">Job Value ($)</option>
                  <option value="commissionRate">Commission Rate (%)</option>
                  <option value="commissionAmount">Commission Amount ($)</option>
                </>
              ) : targetType === 'estimate' ? (
                <>
                  <option value="total">Estimate Total ($)</option>
                  <option value="subtotal">Subtotal ($)</option>
                  <option value="taxRate">Tax Rate (%)</option>
                  <option value="depositAmount">Deposit Amount ($)</option>
                </>
              ) : (
                <>
                  <option value="total">Total Amount ($)</option>
                  <option value="commissionAmount">Commission Amount ($)</option>
                </>
              )}
            </select>
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <label className="block space-y-1">
            <span className="text-xs font-semibold text-[var(--text-secondary)]">
              Original Value
            </span>
            <input
              type="number"
              step="0.01"
              value={originalValue}
              onChange={(e) => setOriginalValue(e.target.value)}
              placeholder="0.00"
              className="input-field w-full"
              required
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-semibold text-[var(--text-secondary)]">New Value</span>
            <input
              type="number"
              step="0.01"
              value={newValue}
              onChange={(e) => setNewValue(e.target.value)}
              placeholder="0.00"
              className="input-field w-full"
              required
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-semibold text-[var(--text-secondary)]">
              Reason (Required)
            </span>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Explain why this figure is being corrected"
              className="input-field w-full"
              required
            />
          </label>
        </div>

        <div className="flex justify-end">
          <button type="submit" disabled={saving} className="btn-primary text-xs">
            <DollarSign size={14} />
            {saving ? 'Recording…' : 'Apply & Log Adjustment'}
          </button>
        </div>
      </form>

      <div className="surface-panel overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[var(--border-subtle)] flex items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
          <History size={16} className="text-[#8BF000]" />
          <span>Immutable Adjustment History</span>
        </div>
        {loading ? (
          <div className="p-8 text-center text-sm text-[var(--text-secondary)]">Loading…</div>
        ) : adjustments.length === 0 ? (
          <div className="p-8 text-center text-sm text-[var(--text-secondary)]">
            No financial adjustments recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[var(--bg-elevated)] text-[var(--text-muted)] uppercase tracking-wider text-[10px]">
                <tr>
                  <th className="px-4 py-3">Date</th>
                  <th className="px-4 py-3">Record</th>
                  <th className="px-4 py-3">Field</th>
                  <th className="px-4 py-3">Original</th>
                  <th className="px-4 py-3">Adjusted</th>
                  <th className="px-4 py-3">Reason</th>
                  <th className="px-4 py-3">Adjusted By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {adjustments.map((adj) => (
                  <tr key={adj.id} className="hover:bg-white/[0.02]">
                    <td className="px-4 py-3 whitespace-nowrap font-mono text-[11px] text-[var(--text-secondary)]">
                      {fmtDate(adj.createdAt)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-[var(--text-primary)]">
                        {adj.targetLabel}
                      </div>
                      <div className="text-[10px] uppercase text-[var(--text-muted)]">
                        {adj.targetType}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-[var(--text-secondary)]">
                      {adj.field}
                    </td>
                    <td className="px-4 py-3 font-mono text-rose-400">
                      {adj.field.toLowerCase().includes('rate')
                        ? `${adj.originalValue}%`
                        : fmtCurrency(adj.originalValue)}
                    </td>
                    <td className="px-4 py-3 font-mono font-bold text-[#8BF000]">
                      {adj.field.toLowerCase().includes('rate')
                        ? `${adj.newValue}%`
                        : fmtCurrency(adj.newValue)}
                    </td>
                    <td className="px-4 py-3 text-[var(--text-secondary)] max-w-sm">
                      {adj.reason}
                    </td>
                    <td className="px-4 py-3 text-[var(--text-secondary)]">
                      <div className="font-semibold text-[var(--text-primary)]">
                        {adj.adjustedByName}
                      </div>
                      <div className="text-[10px] uppercase text-[var(--text-muted)]">
                        {adj.adjustedByRole}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
