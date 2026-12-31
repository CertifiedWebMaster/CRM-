import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ShieldCheck,
  Ban,
  RotateCcw,
  Trash2,
  DollarSign,
  UserPlus,
  CheckCircle2,
  Clock,
  Lock,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '../lib/auth';
import { useWorkspace } from '../lib/workspace';
import {
  fetchJobs,
  fetchLeads,
  fetchTeamUsers,
  inviteOrCreateEmployee,
  removeTeamUser,
  updateEmployeeRole,
  updateEmployeeStatus,
  updateTeamUser,
} from '../lib/db';
import {
  ACCOUNT_STATUS_META,
  ALL_ROLES,
  canDeleteStaff,
  canPromoteRoles,
  isMainAdminEmail,
  isManagerOrAbove,
  ROLE_META,
} from '../lib/rbac';
import {
  fmtCurrency,
  fmtDate,
  type Job,
  type Lead,
  type UserProfile,
  type UserRole,
} from '../types';
import { PageHeader } from '../components/PageHeader';

export function Team() {
  const { profile } = useAuth();
  const { trade } = useWorkspace();
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyUid, setBusyUid] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('appointment_setter');
  const [adding, setAdding] = useState(false);

  const canManage = isManagerOrAbove(profile);
  const canEditRoles = canPromoteRoles(profile);
  const canDelete = canDeleteStaff(profile);

  const load = useCallback(async () => {
    if (!profile || !canManage) return;
    setLoading(true);
    try {
      const [list, allJobs, allLeads] = await Promise.all([
        fetchTeamUsers(),
        fetchJobs(profile).catch(() => []),
        fetchLeads(profile).catch(() => []),
      ]);
      setUsers(list);
      setJobs(allJobs);
      setLeads(allLeads);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to load employees.');
    } finally {
      setLoading(false);
    }
  }, [profile, canManage]);

  useEffect(() => {
    void load();
  }, [load]);

  const metricsByUid = useMemo(() => {
    const map: Record<
      string,
      { leads: number; appts: number; earned: number; owed: number; jobs: number }
    > = {};
    users.forEach((u) => {
      const empLeads = leads.filter(
        (l) => l.agentId === u.uid || l.setterId === u.uid || l.submittedBy === u.uid
      );
      const appts = empLeads.filter(
        (l) => l.status === 'appointment' || Boolean(l.appointmentAt)
      ).length;
      const empJobs = jobs.filter(
        (j) =>
          j.createdBy === u.uid ||
          (j.assignedToName || '').toLowerCase() === u.name.toLowerCase()
      );
      const earned = empJobs.reduce((sum, j) => sum + (j.commissionAmount || 0), 0);
      const owed = empJobs
        .filter((j) => j.paymentStatus !== 'paid')
        .reduce((sum, j) => sum + (j.commissionAmount || 0), 0);
      map[u.uid] = { leads: empLeads.length, appts, earned, owed, jobs: empJobs.length };
    });
    return map;
  }, [users, leads, jobs]);

  if (!canManage || !profile) {
    return (
      <div className="surface-panel p-8 text-center text-sm text-[var(--text-secondary)]">
        Manager or Administrator permissions are required to view employee management.
      </div>
    );
  }

  const handleRoleChange = async (u: UserProfile, role: UserRole) => {
    setBusyUid(u.uid);
    try {
      await updateEmployeeRole(u.uid, role);
      setUsers((prev) => prev.map((x) => (x.uid === u.uid ? { ...x, role } : x)));
      toast.success(`Updated ${u.name} to ${ROLE_META[role].label}.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to update role.');
    } finally {
      setBusyUid(null);
    }
  };

  const handleCommissionChange = async (u: UserProfile, rate: number) => {
    const safeRate = Math.max(0, Math.min(100, rate));
    setBusyUid(u.uid);
    try {
      await updateTeamUser(u.uid, { commissionRate: safeRate });
      setUsers((prev) =>
        prev.map((x) => (x.uid === u.uid ? { ...x, commissionRate: safeRate } : x))
      );
      toast.success(`Updated ${u.name}'s commission rate to ${safeRate}%.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to update commission rate.');
    } finally {
      setBusyUid(null);
    }
  };

  const handleSetStatus = async (
    u: UserProfile,
    nextStatus: 'active' | 'deactivated' | 'pending_approval'
  ) => {
    setBusyUid(u.uid);
    try {
      await updateEmployeeStatus(u.uid, nextStatus);
      setUsers((prev) =>
        prev.map((x) =>
          x.uid === u.uid
            ? { ...x, accountStatus: nextStatus, suspended: nextStatus === 'deactivated' }
            : x
        )
      );
      toast.success(
        nextStatus === 'active'
          ? `Approved & activated ${u.name}.`
          : nextStatus === 'deactivated'
            ? `Deactivated ${u.name}.`
            : `Moved ${u.name} back to Pending Approval.`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to update account status.');
    } finally {
      setBusyUid(null);
    }
  };

  const handleRemove = async (u: UserProfile) => {
    setBusyUid(u.uid);
    try {
      await removeTeamUser(u.uid);
      setUsers((prev) => prev.filter((x) => x.uid !== u.uid));
      toast.success(`Permanently deleted ${u.name}.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to delete employee.');
    } finally {
      setBusyUid(null);
    }
  };

  const handleAddEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newEmail.trim()) return;
    setAdding(true);
    try {
      await inviteOrCreateEmployee(profile, {
        name: newName.trim() || newEmail.split('@')[0],
        email: newEmail.trim(),
        role: newRole,
      });
      toast.success(`Pre-registered ${newEmail.trim()} as ${ROLE_META[newRole].label}.`);
      setNewName('');
      setNewEmail('');
      setNewRole('appointment_setter');
      setShowAdd(false);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to add employee.');
    } finally {
      setAdding(false);
    }
  };

  const pendingCount = users.filter((u) => u.accountStatus === 'pending_approval').length;
  const totalOwed = jobs
    .filter((j) => j.paymentStatus !== 'paid')
    .reduce((s, j) => s + j.commissionAmount, 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Employees, Roles & Approval Queue"
        subtitle={
          canDelete
            ? 'Main Administrator mode: manage all 4 roles, approve new Google accounts, adjust commissions, and permanently remove staff.'
            : canEditRoles
              ? 'Administrator mode: approve accounts and assign roles. Permanent deletion is reserved for floridaroofconsultants@gmail.com.'
              : 'Manager mode: approve or deactivate non-admin employees and monitor team productivity.'
        }
        actions={
          <div className="flex flex-wrap items-center gap-2.5">
            {pendingCount > 0 && (
              <div className="px-3.5 py-2 rounded-xl bg-amber-500/15 border border-amber-500/35 text-xs font-bold text-amber-300 flex items-center gap-1.5">
                <Clock size={14} />
                {pendingCount} Pending Approval
              </div>
            )}
            <div className="surface-panel px-4 py-2 flex items-center gap-2 text-xs">
              <DollarSign size={14} className="text-[#8BF000]" />
              <span className="text-[var(--text-secondary)]">Pending Payouts:</span>
              <span className="font-mono font-bold text-[#8BF000] tabular-nums">
                {fmtCurrency(totalOwed)}
              </span>
            </div>
            {canEditRoles && (
              <button
                type="button"
                onClick={() => setShowAdd(true)}
                className="btn-primary text-xs"
              >
                <UserPlus size={14} />
                Add Employee
              </button>
            )}
          </div>
        }
      />

      {showAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={handleAddEmployee}
            className="surface-panel max-w-md w-full p-6 space-y-4 border border-[var(--border-strong)]"
          >
            <div className="flex items-center justify-between">
              <h2 className="font-display text-lg font-bold text-[var(--text-primary)]">
                Pre-Authorize Employee
              </h2>
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="p-1 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X size={16} />
              </button>
            </div>
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-[var(--text-secondary)]">Full Name</span>
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Jordan Alvarez"
                className="input-field w-full"
                required
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-[var(--text-secondary)]">
                Google Email
              </span>
              <input
                type="email"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                placeholder="employee@company.com"
                className="input-field w-full"
                required
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-[var(--text-secondary)]">Role</span>
              <select
                value={newRole}
                onChange={(e) => setNewRole(e.target.value as UserRole)}
                className="input-field w-full"
              >
                {ALL_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_META[r].label}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="btn-secondary text-xs"
              >
                Cancel
              </button>
              <button type="submit" disabled={adding} className="btn-primary text-xs">
                {adding ? 'Adding…' : 'Save Employee'}
              </button>
            </div>
          </form>
        </div>
      )}

      <section className="surface-panel overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-10 rounded bg-[var(--bg-elevated)] animate-pulse" />
            ))}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-xs font-medium text-[var(--text-muted)]">
                  <th className="py-3 px-4">Employee</th>
                  <th className="py-3 px-4">Role</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Leads / Appts</th>
                  <th className="py-3 px-4">Comm %</th>
                  <th className="py-3 px-4 text-right">Earned / Owed</th>
                  <th className="py-3 px-4">Joined</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] text-sm">
                {users.map((u) => {
                  const isSelf = u.uid === profile.uid;
                  const targetIsMainAdmin = isMainAdminEmail(u.email);
                  const targetIsAdmin = u.role === 'admin' || targetIsMainAdmin;
                  const statusMeta = ACCOUNT_STATUS_META[u.accountStatus] || ACCOUNT_STATUS_META.active;
                  const roleMeta = ROLE_META[u.role];
                  const stats = metricsByUid[u.uid] || {
                    leads: 0,
                    appts: 0,
                    earned: 0,
                    owed: 0,
                    jobs: 0,
                  };
                  const canModifyStatus =
                    !targetIsMainAdmin && !isSelf && (canEditRoles || !targetIsAdmin);

                  return (
                    <tr key={u.uid} className="hover:bg-[#8BF000]/[0.03]">
                      <td className="py-3.5 px-4">
                        <div className="flex items-center gap-2.5">
                          {u.photoUrl ? (
                            <img
                              src={u.photoUrl}
                              alt={u.name}
                              referrerPolicy="no-referrer"
                              className="h-8 w-8 rounded-full object-cover border border-[var(--border-subtle)] shrink-0"
                            />
                          ) : (
                            <div className="h-8 w-8 rounded-full bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[11px] font-bold text-[#8BF000] flex items-center justify-center shrink-0">
                              {(u.name || u.email || 'U').slice(0, 2).toUpperCase()}
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                              <span className="truncate">{u.name}</span>
                              {targetIsMainAdmin && (
                                <span
                                  title="Protected Main Administrator"
                                  className="inline-flex items-center gap-0.5 text-[10px] font-bold text-[#8BF000]"
                                >
                                  <Lock size={11} /> Owner
                                </span>
                              )}
                              {isSelf && !targetIsMainAdmin && (
                                <span className="text-[11px] text-[var(--text-muted)]">(You)</span>
                              )}
                            </div>
                            <div className="text-xs text-[var(--text-secondary)] truncate">
                              {u.email}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="py-3.5 px-4">
                        {canEditRoles && !targetIsMainAdmin ? (
                          <select
                            disabled={isSelf || busyUid === u.uid}
                            aria-label={`Role for ${u.name}`}
                            className="bg-[var(--bg-elevated)] border border-[var(--border-strong)] rounded-lg px-2.5 py-1 text-xs text-[var(--text-primary)] disabled:opacity-50"
                            value={u.role}
                            onChange={(e) => void handleRoleChange(u, e.target.value as UserRole)}
                          >
                            {ALL_ROLES.map((r) => (
                              <option key={r} value={r}>
                                {ROLE_META[r].label}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[10px] font-bold ${roleMeta.badgeCls}`}
                          >
                            {roleMeta.label}
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-xs whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-bold ${statusMeta.badgeCls}`}
                        >
                          {u.accountStatus === 'active' && <ShieldCheck size={11} />}
                          {u.accountStatus === 'pending_approval' && <Clock size={11} />}
                          {u.accountStatus === 'deactivated' && <Ban size={11} />}
                          {statusMeta.label}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono text-xs tabular-nums whitespace-nowrap">
                        <div className="text-[var(--text-primary)] font-semibold">
                          {stats.leads} leads
                        </div>
                        <div className="text-[11px] text-amber-400">{stats.appts} appts</div>
                      </td>
                      <td className="py-3.5 px-4">
                        {canEditRoles ? (
                          <div className="inline-flex items-center gap-1">
                            <input
                              type="number"
                              min={0}
                              max={100}
                              defaultValue={u.commissionRate ?? trade.defaultCommissionRate}
                              onBlur={(e) => {
                                const next = Number(e.target.value);
                                if (
                                  Number.isFinite(next) &&
                                  next !== (u.commissionRate ?? trade.defaultCommissionRate)
                                ) {
                                  void handleCommissionChange(u, next);
                                }
                              }}
                              className="w-16 bg-[var(--bg-elevated)] border border-[var(--border-strong)] rounded-lg px-2 py-1 text-xs font-mono text-[var(--text-primary)]"
                              aria-label={`Commission rate for ${u.name}`}
                            />
                            <span className="text-xs text-[var(--text-muted)]">%</span>
                          </div>
                        ) : (
                          <span className="font-mono text-xs text-[var(--text-secondary)]">
                            {u.commissionRate ?? trade.defaultCommissionRate}%
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono text-xs tabular-nums whitespace-nowrap">
                        <div className="font-bold text-[#8BF000]">{fmtCurrency(stats.earned)}</div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          {fmtCurrency(stats.owed)} due · {stats.jobs} jobs
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-xs text-[var(--text-secondary)] tabular-nums whitespace-nowrap">
                        {fmtDate(u.createdAt)}
                      </td>
                      <td className="py-3.5 px-4">
                        <div className="flex items-center justify-end gap-1.5">
                          {u.accountStatus === 'pending_approval' && canModifyStatus && (
                            <button
                              type="button"
                              disabled={busyUid === u.uid}
                              onClick={() => void handleSetStatus(u, 'active')}
                              className="px-2.5 py-1 rounded-lg bg-[#8BF000] text-[#070A05] font-bold text-xs inline-flex items-center gap-1 hover:bg-[#9DFF14]"
                            >
                              <CheckCircle2 size={12} />
                              Approve
                            </button>
                          )}
                          {u.accountStatus === 'active' && canModifyStatus && (
                            <button
                              type="button"
                              disabled={busyUid === u.uid}
                              onClick={() => void handleSetStatus(u, 'deactivated')}
                              className="btn-secondary !py-1 !px-2.5 text-xs"
                            >
                              <Ban size={12} />
                              Deactivate
                            </button>
                          )}
                          {u.accountStatus === 'deactivated' && canModifyStatus && (
                            <button
                              type="button"
                              disabled={busyUid === u.uid}
                              onClick={() => void handleSetStatus(u, 'active')}
                              className="btn-secondary !py-1 !px-2.5 text-xs"
                            >
                              <RotateCcw size={12} />
                              Activate
                            </button>
                          )}
                          {canDelete && !targetIsMainAdmin && !isSelf && (
                            <button
                              type="button"
                              disabled={busyUid === u.uid}
                              onClick={() => void handleRemove(u)}
                              className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-rose-400 hover:bg-rose-500/10 disabled:opacity-40"
                              title="Permanently delete employee (Main Admin only)"
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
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
