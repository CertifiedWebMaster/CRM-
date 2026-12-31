import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Users,
  UserCheck,
  CalendarCheck2,
  DollarSign,
  Briefcase,
  ShieldCheck,
  Settings,
  ArrowUpRight,
  Clock,
  PhoneCall,
  Plus,
  TrendingUp,
  AlertCircle,
  CheckCircle2,
  Target,
} from 'lucide-react';
import { useAuth } from '../lib/auth';
import {
  fetchCalls,
  fetchEstimates,
  fetchJobs,
  fetchLeads,
  fetchTeamUsers,
} from '../lib/db';
import {
  isAdminUser,
  isManagerOrAbove,
  PIPELINE_STAGES,
  resolvePipelineStage,
  ROLE_META,
} from '../lib/rbac';
import {
  fmtCurrency,
  type CallLog,
  type Estimate,
  type Job,
  type Lead,
  type UserProfile,
} from '../types';

function MetricCard({
  label,
  value,
  sub,
  accent,
  icon: Icon,
  onClick,
}: {
  label: string;
  value: string | number;
  sub?: string;
  accent?: string;
  icon: typeof Users;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      className={`surface-panel p-5 text-left transition-all flex flex-col justify-between gap-3 ${
        onClick ? 'hover:border-[#8BF000]/50 cursor-pointer' : 'cursor-default'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-[var(--text-secondary)]">{label}</span>
        <span className="h-8 w-8 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[#8BF000]">
          <Icon size={15} />
        </span>
      </div>
      <div>
        <div className={`font-display text-2xl font-extrabold tracking-tight ${accent || 'text-[var(--text-primary)]'}`}>
          {value}
        </div>
        {sub && <div className="text-[11px] text-[var(--text-muted)] mt-1">{sub}</div>}
      </div>
    </button>
  );
}

export function Dashboard() {
  const { profile } = useAuth();
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [calls, setCalls] = useState<CallLog[]>([]);
  const [estimates, setEstimates] = useState<Estimate[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [team, setTeam] = useState<UserProfile[]>([]);

  useEffect(() => {
    if (!profile) return;
    let active = true;
    setLoading(true);
    const manager = isManagerOrAbove(profile);
    Promise.all([
      fetchLeads(profile).catch(() => []),
      fetchCalls(profile).catch(() => []),
      fetchEstimates(profile).catch(() => []),
      fetchJobs(profile).catch(() => []),
      manager ? fetchTeamUsers().catch(() => []) : Promise.resolve([]),
    ])
      .then(([ls, cs, est, jb, tm]) => {
        if (!active) return;
        setLeads(ls);
        setCalls(cs);
        setEstimates(est);
        setJobs(jb);
        setTeam(tm);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [profile]);

  const stats = useMemo(() => {
    const todayStr = new Date().toISOString().slice(0, 10);
    const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

    const stageCounts = new Map<string, number>();
    for (const s of PIPELINE_STAGES) stageCounts.set(s.key, 0);
    leads.forEach((l) => {
      const st = resolvePipelineStage(l);
      stageCounts.set(st, (stageCounts.get(st) || 0) + 1);
    });

    const appointmentsScheduled = leads.filter((l) => {
      const st = resolvePipelineStage(l);
      return (
        st === 'appointment_scheduled' ||
        st === 'appointment_confirmed' ||
        st === 'inspection_completed' ||
        Boolean(l.appointmentAt)
      );
    }).length;

    const appointmentsCompleted = leads.filter((l) => {
      const st = resolvePipelineStage(l);
      return (
        st === 'inspection_completed' ||
        st === 'proposal_presented' ||
        st === 'contract_signed' ||
        st === 'pending_insurance' ||
        st === 'approved' ||
        st === 'job_scheduled' ||
        st === 'job_completed'
      );
    }).length;

    const closedSales = leads.filter((l) => {
      const st = resolvePipelineStage(l);
      return (
        st === 'contract_signed' ||
        st === 'pending_insurance' ||
        st === 'approved' ||
        st === 'job_scheduled' ||
        st === 'job_completed'
      );
    }).length;

    const followUpsDue = leads.filter(
      (l) => l.status === 'callback' || Boolean(l.callbackAt)
    ).length;

    const pendingOpportunities = leads.filter((l) => {
      const st = resolvePipelineStage(l);
      return st === 'inspection_completed' || st === 'proposal_presented' || st === 'pending_insurance';
    }).length;

    const jobRevenue = jobs.reduce((sum, j) => sum + (j.jobValue || 0), 0);
    const signedEstRevenue = estimates
      .filter((e) => e.status === 'signed')
      .reduce((sum, e) => sum + (e.total || 0), 0);
    const totalRevenue = jobRevenue > 0 ? jobRevenue : signedEstRevenue;

    const callsToday = calls.filter((c) => (c.createdAt || '').startsWith(todayStr)).length;
    const leadsToday = leads.filter((l) => (l.createdAt || '').startsWith(todayStr)).length;
    const leadsThisWeek = leads.filter((l) => {
      if (!l.createdAt) return false;
      const t = new Date(l.createdAt).getTime();
      return !Number.isNaN(t) && t >= weekAgo;
    }).length;

    const conversionRate =
      leads.length > 0 ? Math.round((closedSales / leads.length) * 100) : 0;

    const activeEmployees = team.filter(
      (u) => !u.suspended && u.accountStatus === 'active'
    ).length;
    const pendingEmployees = team.filter(
      (u) => !u.suspended && u.accountStatus === 'pending_approval'
    ).length;

    const salesByEmployee = team
      .filter((u) => u.role === 'sales_rep' || u.role === 'manager' || u.role === 'admin')
      .map((u) => {
        const empLeads = leads.filter((l) => l.agentId === u.uid);
        const empSales = empLeads.filter((l) => l.status === 'won').length;
        const empRev = jobs
          .filter((j) => j.createdBy === u.uid)
          .reduce((sum, j) => sum + (j.jobValue || 0), 0);
        return { user: u, leads: empLeads.length, sales: empSales, revenue: empRev };
      })
      .sort((a, b) => b.revenue - a.revenue || b.sales - a.sales);

    const setterPerformance = team
      .filter((u) => u.role === 'appointment_setter')
      .map((u) => {
        const submitted = leads.filter(
          (l) => l.setterId === u.uid || l.submittedBy === u.uid || l.agentId === u.uid
        );
        const appts = submitted.filter(
          (l) => l.status === 'appointment' || Boolean(l.appointmentAt)
        ).length;
        return { user: u, submitted: submitted.length, appointments: appts };
      })
      .sort((a, b) => b.appointments - a.appointments || b.submitted - a.submitted);

    const unassignedOrFollowUp = leads
      .filter((l) => l.status === 'callback' || l.status === 'new')
      .slice(0, 6);

    return {
      stageCounts,
      appointmentsScheduled,
      appointmentsCompleted,
      closedSales,
      followUpsDue,
      pendingOpportunities,
      totalRevenue,
      callsToday,
      leadsToday,
      leadsThisWeek,
      conversionRate,
      activeEmployees,
      pendingEmployees,
      salesByEmployee,
      setterPerformance,
      unassignedOrFollowUp,
    };
  }, [leads, calls, estimates, jobs, team]);

  if (!profile) return null;

  const roleMeta = ROLE_META[profile.role];
  const adminView = isAdminUser(profile);
  const managerView = isManagerOrAbove(profile) && !adminView;
  const salesView = profile.role === 'sales_rep';

  if (loading) {
    return (
      <div className="py-16 text-center text-sm text-[var(--text-secondary)]">
        Loading {roleMeta.dashboardTitle.toLowerCase()}…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Role Banner Header */}
      <div className="surface-panel p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1.5">
          <span
            className={`inline-flex items-center px-2.5 py-0.5 rounded-md border text-[10px] font-bold uppercase tracking-wider ${roleMeta.badgeCls}`}
          >
            {roleMeta.label}
          </span>
          <h1 className="font-display text-2xl sm:text-3xl font-extrabold tracking-tight text-[var(--text-primary)]">
            {roleMeta.dashboardTitle}
          </h1>
          <p className="text-xs sm:text-sm text-[var(--text-secondary)]">
            Welcome back, {profile.name}. {roleMeta.description}
          </p>
        </div>

        <div className="flex flex-wrap gap-2 shrink-0">
          {adminView && (
            <>
              <button
                type="button"
                onClick={() => navigate('/team')}
                className="btn-primary text-xs"
              >
                <Users size={14} />
                Manage Employees
              </button>
              <button
                type="button"
                onClick={() => navigate('/audit-logs')}
                className="btn-secondary text-xs"
              >
                <ShieldCheck size={14} />
                Audit Logs
              </button>
              <button
                type="button"
                onClick={() => navigate('/settings')}
                className="btn-secondary text-xs"
              >
                <Settings size={14} />
                Settings
              </button>
            </>
          )}
          {managerView && (
            <>
              <button
                type="button"
                onClick={() => navigate('/team')}
                className="btn-primary text-xs"
              >
                <Users size={14} />
                Employee Oversight
              </button>
              <button
                type="button"
                onClick={() => navigate('/financial-adjustments')}
                className="btn-secondary text-xs"
              >
                <DollarSign size={14} />
                Financial Adjustments
              </button>
            </>
          )}
          {!adminView && !managerView && (
            <>
              <button
                type="button"
                onClick={() => navigate('/leads')}
                className="btn-primary text-xs"
              >
                <Plus size={14} />
                {salesView ? 'My Leads & Pipeline' : 'Add / Submit Lead'}
              </button>
              <button
                type="button"
                onClick={() => navigate('/dialer')}
                className="btn-secondary text-xs"
              >
                <PhoneCall size={14} />
                Open Dialer
              </button>
            </>
          )}
        </div>
      </div>

      {/* Pending Approvals Alert Banner for Admin & Manager */}
      {(adminView || managerView) && stats.pendingEmployees > 0 && (
        <div className="rounded-2xl bg-amber-500/10 border border-amber-500/35 px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-amber-300 text-xs sm:text-sm font-semibold">
            <AlertCircle size={17} className="shrink-0" />
            <span>
              {stats.pendingEmployees} new Google employee account
              {stats.pendingEmployees === 1 ? '' : 's'} waiting for approval.
            </span>
          </div>
          <button
            type="button"
            onClick={() => navigate('/team')}
            className="text-xs font-bold text-[#070A05] bg-amber-400 hover:bg-amber-300 px-3.5 py-1.5 rounded-full self-start sm:self-auto"
          >
            Review Approvals
          </button>
        </div>
      )}

      {/* ---------------- ROLE 1: ADMINISTRATOR DASHBOARD ---------------- */}
      {adminView && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-3.5">
            <MetricCard
              label="Total Employees"
              value={team.length}
              sub={`${stats.pendingEmployees} pending`}
              icon={Users}
              onClick={() => navigate('/team')}
            />
            <MetricCard
              label="Active Employees"
              value={stats.activeEmployees}
              sub="Verified access"
              icon={CheckCircle2}
              accent="text-[#8BF000]"
              onClick={() => navigate('/team')}
            />
            <MetricCard
              label="Total Leads"
              value={leads.length}
              sub={`${stats.leadsThisWeek} this week`}
              icon={UserCheck}
              onClick={() => navigate('/leads')}
            />
            <MetricCard
              label="Appointments"
              value={stats.appointmentsScheduled}
              sub={`${stats.appointmentsCompleted} completed`}
              icon={CalendarCheck2}
              onClick={() => navigate('/calendar')}
            />
            <MetricCard
              label="Total Sales"
              value={stats.closedSales}
              sub={`${stats.conversionRate}% close rate`}
              icon={Briefcase}
              onClick={() => navigate('/jobs')}
            />
            <MetricCard
              label="Company Revenue"
              value={fmtCurrency(stats.totalRevenue)}
              sub={`${jobs.length} active jobs`}
              icon={DollarSign}
              accent="text-[#8BF000]"
              onClick={() => navigate('/financial-adjustments')}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Sales by Representative */}
            <div className="surface-panel p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-bold text-[var(--text-primary)]">
                  Sales by Representative
                </h2>
                <button
                  type="button"
                  onClick={() => navigate('/leaderboard')}
                  className="text-xs text-[#8BF000] inline-flex items-center gap-1 hover:underline"
                >
                  Full board <ArrowUpRight size={13} />
                </button>
              </div>
              {stats.salesByEmployee.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)]">No sales representatives yet.</p>
              ) : (
                <div className="space-y-2.5">
                  {stats.salesByEmployee.slice(0, 6).map(({ user, leads: lc, sales, revenue }) => (
                    <div
                      key={user.uid}
                      className="flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-[var(--text-primary)] truncate">
                          {user.name}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          {ROLE_META[user.role].shortLabel} · {lc} leads · {sales} closed
                        </div>
                      </div>
                      <div className="font-mono font-bold text-[#8BF000] shrink-0">
                        {fmtCurrency(revenue)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Appointment Setter Performance */}
            <div className="surface-panel p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-bold text-[var(--text-primary)]">
                  Appointment Setter Performance
                </h2>
                <button
                  type="button"
                  onClick={() => navigate('/team')}
                  className="text-xs text-[#8BF000] inline-flex items-center gap-1 hover:underline"
                >
                  Manage setters <ArrowUpRight size={13} />
                </button>
              </div>
              {stats.setterPerformance.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)]">
                  No appointment setters assigned yet. New Google sign-ins appear here.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {stats.setterPerformance.slice(0, 6).map(({ user, submitted, appointments }) => (
                    <div
                      key={user.uid}
                      className="flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-[var(--text-primary)] truncate">
                          {user.name}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)] truncate">
                          {user.email}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-bold text-amber-400">{appointments} appts</div>
                        <div className="text-[10px] text-[var(--text-muted)]">
                          {submitted} leads
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* ---------------- ROLE 2: MANAGER DASHBOARD ---------------- */}
      {managerView && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3.5">
            <MetricCard
              label="Total Company Leads"
              value={leads.length}
              sub={`${stats.leadsThisWeek} added this week`}
              icon={UserCheck}
              onClick={() => navigate('/leads')}
            />
            <MetricCard
              label="Sales Revenue"
              value={fmtCurrency(stats.totalRevenue)}
              sub={`${stats.closedSales} closed deals`}
              icon={DollarSign}
              accent="text-[#8BF000]"
              onClick={() => navigate('/financial-adjustments')}
            />
            <MetricCard
              label="Appts Scheduled"
              value={stats.appointmentsScheduled}
              icon={CalendarCheck2}
              onClick={() => navigate('/calendar')}
            />
            <MetricCard
              label="Appts Completed"
              value={stats.appointmentsCompleted}
              icon={CheckCircle2}
              onClick={() => navigate('/leads')}
            />
            <MetricCard
              label="Follow-Ups Due"
              value={stats.followUpsDue}
              sub="Requires rep action"
              icon={Clock}
              accent="text-amber-400"
              onClick={() => navigate('/leads')}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="surface-panel p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-bold text-[var(--text-primary)]">
                  Sales &amp; Employee Productivity
                </h2>
                <button
                  type="button"
                  onClick={() => navigate('/team')}
                  className="text-xs text-[#8BF000] hover:underline"
                >
                  View team
                </button>
              </div>
              <div className="space-y-2">
                {stats.salesByEmployee.slice(0, 6).map(({ user, leads: lc, sales, revenue }) => (
                  <div
                    key={user.uid}
                    className="flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs"
                  >
                    <div>
                      <div className="font-semibold text-[var(--text-primary)]">{user.name}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        {lc} assigned · {sales} closed
                      </div>
                    </div>
                    <span className="font-mono font-bold text-[#8BF000]">
                      {fmtCurrency(revenue)}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="surface-panel p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-bold text-[var(--text-primary)]">
                  Leads Requiring Follow-Up &amp; Assignment
                </h2>
                <button
                  type="button"
                  onClick={() => navigate('/leads')}
                  className="text-xs text-[#8BF000] hover:underline"
                >
                  Assign leads
                </button>
              </div>
              {stats.unassignedOrFollowUp.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)]">All caught up.</p>
              ) : (
                <div className="space-y-2">
                  {stats.unassignedOrFollowUp.map((l) => (
                    <div
                      key={l.id}
                      onClick={() => navigate('/leads')}
                      className="flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[#8BF000]/40 cursor-pointer text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-[var(--text-primary)] truncate">
                          {l.name}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)] truncate">
                          {l.agentName || 'Unassigned'} · {l.address || l.phone}
                        </div>
                      </div>
                      <span className="text-[10px] font-bold uppercase text-amber-400 shrink-0">
                        {l.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* ---------------- ROLE 3: SALES REPRESENTATIVE DASHBOARD ---------------- */}
      {salesView && (
        <div className="grid grid-cols-2 lg:grid-cols-3 gap-3.5">
          <MetricCard
            label="My Assigned Leads"
            value={leads.length}
            sub={`${stats.leadsThisWeek} new this week`}
            icon={UserCheck}
            onClick={() => navigate('/leads')}
          />
          <MetricCard
            label="My Appointments"
            value={stats.appointmentsScheduled}
            sub={`${stats.appointmentsCompleted} completed`}
            icon={CalendarCheck2}
            onClick={() => navigate('/calendar')}
          />
          <MetricCard
            label="My Completed Sales"
            value={stats.closedSales}
            icon={CheckCircle2}
            accent="text-[#8BF000]"
            onClick={() => navigate('/jobs')}
          />
          <MetricCard
            label="Pending Opportunities"
            value={stats.pendingOpportunities}
            sub="Inspections, proposals, insurance"
            icon={Target}
            onClick={() => navigate('/leads')}
          />
          <MetricCard
            label="Follow-Ups Due"
            value={stats.followUpsDue}
            icon={Clock}
            accent="text-amber-400"
            onClick={() => navigate('/leads')}
          />
          <MetricCard
            label="My Conversion Rate"
            value={`${stats.conversionRate}%`}
            sub={`${stats.callsToday} calls logged today`}
            icon={TrendingUp}
            accent="text-emerald-400"
          />
        </div>
      )}

      {/* ---------------- ROLE 4: APPOINTMENT SETTER DASHBOARD (NO FINANCIAL DATA) ---------------- */}
      {!adminView && !managerView && !salesView && (
        <div className="grid grid-cols-2 lg:grid-cols-3 gap-3.5">
          <MetricCard
            label="My Submitted Leads"
            value={leads.length}
            sub={`${stats.leadsToday} submitted today`}
            icon={UserCheck}
            onClick={() => navigate('/leads')}
          />
          <MetricCard
            label="Scheduled Appointments"
            value={stats.appointmentsScheduled}
            icon={CalendarCheck2}
            accent="text-amber-400"
            onClick={() => navigate('/calendar')}
          />
          <MetricCard
            label="Completed Appointments"
            value={stats.appointmentsCompleted}
            icon={CheckCircle2}
            accent="text-[#8BF000]"
            onClick={() => navigate('/leads')}
          />
          <MetricCard
            label="Pending Appointments"
            value={Math.max(0, stats.appointmentsScheduled - stats.appointmentsCompleted)}
            icon={Clock}
            onClick={() => navigate('/leads')}
          />
          <MetricCard
            label="Calls Logged Today"
            value={stats.callsToday}
            sub={`${stats.leadsThisWeek} leads this week`}
            icon={PhoneCall}
            onClick={() => navigate('/dialer')}
          />
          <MetricCard
            label="Leads Requiring Follow-Up"
            value={stats.followUpsDue}
            icon={AlertCircle}
            accent="text-sky-400"
            onClick={() => navigate('/leads')}
          />
        </div>
      )}

      {/* Shared 13-Stage Structured Pipeline Overview */}
      <div className="surface-panel p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-display text-base font-bold text-[var(--text-primary)]">
              Lead Pipeline Overview (13 Stages)
            </h2>
            <p className="text-xs text-[var(--text-muted)]">
              {adminView || managerView
                ? 'Company-wide counts across every pipeline stage'
                : 'Your assigned pipeline progress'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => navigate('/leads')}
            className="text-xs font-semibold text-[#8BF000] hover:underline"
          >
            Open Pipeline
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-7 gap-2.5">
          {PIPELINE_STAGES.map((stage) => {
            const count = stats.stageCounts.get(stage.key) || 0;
            return (
              <div
                key={stage.key}
                className="rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3 space-y-1"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[10px] font-mono text-[var(--text-muted)]">
                    #{stage.order}
                  </span>
                  <span
                    className="h-2 w-2 rounded-full shrink-0"
                    style={{ backgroundColor: stage.color }}
                  />
                </div>
                <div className="font-display text-lg font-extrabold text-[var(--text-primary)]">
                  {count}
                </div>
                <div className="text-[11px] font-medium text-[var(--text-secondary)] truncate">
                  {stage.shortLabel}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
