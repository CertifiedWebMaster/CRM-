import type { AccountStatus, LeadStatus, PipelineStage, UserProfile, UserRole } from '../types';

export const MAIN_ADMIN_EMAIL = 'floridaroofconsultants@gmail.com';

export function isMainAdminEmail(email?: string | null): boolean {
  return Boolean(email && email.trim().toLowerCase() === MAIN_ADMIN_EMAIL);
}

export const ALL_ROLES: UserRole[] = [
  'admin',
  'manager',
  'sales_rep',
  'appointment_setter',
];

export interface RoleMeta {
  key: UserRole;
  label: string;
  shortLabel: string;
  description: string;
  badgeCls: string;
  textCls: string;
  dashboardTitle: string;
}

export const ROLE_META: Record<UserRole, RoleMeta> = {
  admin: {
    key: 'admin',
    label: 'Main Administrator',
    shortLabel: 'Admin',
    description:
      'Full system access, employee management, financial controls, settings, audit logs, and deletion authority.',
    badgeCls: 'bg-[#8BF000]/15 border-[#8BF000]/45 text-[#8BF000]',
    textCls: 'text-[#8BF000]',
    dashboardTitle: 'Administrator Command Center',
  },
  manager: {
    key: 'manager',
    label: 'Manager',
    shortLabel: 'Manager',
    description:
      'Company-wide leads, employee oversight, assignments, pipeline control, and audited financial adjustments.',
    badgeCls: 'bg-sky-500/15 border-sky-500/40 text-sky-400',
    textCls: 'text-sky-400',
    dashboardTitle: 'Management Operations Dashboard',
  },
  sales_rep: {
    key: 'sales_rep',
    label: 'Sales Representative',
    shortLabel: 'Sales Rep',
    description:
      'Create leads, work assigned opportunities, progress the sales pipeline, schedule appointments, and track personal sales.',
    badgeCls: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-400',
    textCls: 'text-emerald-400',
    dashboardTitle: 'Sales Representative Dashboard',
  },
  appointment_setter: {
    key: 'appointment_setter',
    label: 'Appointment Setter',
    shortLabel: 'Setter',
    description:
      'Create leads, manage assigned contacts, schedule and confirm appointments, and track setting performance.',
    badgeCls: 'bg-amber-500/15 border-amber-500/40 text-amber-400',
    textCls: 'text-amber-400',
    dashboardTitle: 'Appointment Setter Dashboard',
  },
};

export const ACCOUNT_STATUS_META: Record<
  AccountStatus,
  { label: string; badgeCls: string; textCls: string }
> = {
  pending_approval: {
    label: 'Pending Approval',
    badgeCls: 'bg-amber-500/15 border-amber-500/40 text-amber-400',
    textCls: 'text-amber-400',
  },
  active: {
    label: 'Active',
    badgeCls: 'bg-[#8BF000]/15 border-[#8BF000]/40 text-[#8BF000]',
    textCls: 'text-[#8BF000]',
  },
  deactivated: {
    label: 'Deactivated',
    badgeCls: 'bg-rose-500/15 border-rose-500/40 text-rose-400',
    textCls: 'text-rose-400',
  },
};

export function normalizeUserRole(raw: unknown, email?: string | null): UserRole {
  if (isMainAdminEmail(email)) return 'admin';
  if (raw === 'admin' || raw === 'manager' || raw === 'sales_rep' || raw === 'appointment_setter') {
    return raw;
  }
  // Legacy 'agent' accounts safely map to default lowest-privilege role
  return 'appointment_setter';
}

export function normalizeAccountStatus(
  raw: unknown,
  suspended?: boolean,
  email?: string | null
): AccountStatus {
  if (isMainAdminEmail(email)) return 'active';
  if (suspended) return 'deactivated';
  if (raw === 'pending_approval' || raw === 'active' || raw === 'deactivated') {
    return raw;
  }
  // Legacy accounts created before approval workflow stay active unless suspended
  return 'active';
}

export function isMainAdminUser(user?: Pick<UserProfile, 'email' | 'role'> | null): boolean {
  return Boolean(user && isMainAdminEmail(user.email));
}

export function isAdminUser(user?: Pick<UserProfile, 'email' | 'role' | 'accountStatus' | 'suspended'> | null): boolean {
  if (!user) return false;
  if (isMainAdminEmail(user.email)) return true;
  return user.role === 'admin' && !user.suspended && user.accountStatus !== 'deactivated' && user.accountStatus !== 'pending_approval';
}

export function isManagerOrAbove(user?: Pick<UserProfile, 'email' | 'role' | 'accountStatus' | 'suspended'> | null): boolean {
  if (!user) return false;
  if (isMainAdminEmail(user.email)) return true;
  if (user.suspended || user.accountStatus === 'deactivated' || user.accountStatus === 'pending_approval') return false;
  return user.role === 'admin' || user.role === 'manager';
}

export function isSalesOrAbove(user?: Pick<UserProfile, 'email' | 'role' | 'accountStatus' | 'suspended'> | null): boolean {
  if (!user) return false;
  if (isMainAdminEmail(user.email)) return true;
  if (user.suspended || user.accountStatus === 'deactivated' || user.accountStatus === 'pending_approval') return false;
  return user.role === 'admin' || user.role === 'manager' || user.role === 'sales_rep';
}

export function isActiveAccount(user?: Pick<UserProfile, 'email' | 'accountStatus' | 'suspended'> | null): boolean {
  if (!user) return false;
  if (isMainAdminEmail(user.email)) return true;
  if (user.suspended) return false;
  return user.accountStatus === 'active' || user.accountStatus === undefined;
}

export function canDeleteStaff(user?: Pick<UserProfile, 'email' | 'role'> | null): boolean {
  return isMainAdminUser(user);
}

export function canDeleteLead(user?: Pick<UserProfile, 'email' | 'role'> | null): boolean {
  return isMainAdminUser(user);
}

export function canManageEmployees(user?: Pick<UserProfile, 'email' | 'role' | 'accountStatus' | 'suspended'> | null): boolean {
  return isManagerOrAbove(user);
}

export function canPromoteRoles(user?: Pick<UserProfile, 'email' | 'role' | 'accountStatus' | 'suspended'> | null): boolean {
  return isAdminUser(user);
}

export function canAssignLeads(user?: Pick<UserProfile, 'email' | 'role' | 'accountStatus' | 'suspended'> | null): boolean {
  return isManagerOrAbove(user);
}

export function canViewCompanyFinancials(user?: Pick<UserProfile, 'email' | 'role' | 'accountStatus' | 'suspended'> | null): boolean {
  return isManagerOrAbove(user);
}

export function canAdjustFinancials(user?: Pick<UserProfile, 'email' | 'role' | 'accountStatus' | 'suspended'> | null): boolean {
  return isManagerOrAbove(user);
}

export function canAccessAuditLogs(user?: Pick<UserProfile, 'email' | 'role' | 'accountStatus' | 'suspended'> | null): boolean {
  return isAdminUser(user);
}

export function canAccessSettings(user?: Pick<UserProfile, 'email' | 'role' | 'accountStatus' | 'suspended'> | null): boolean {
  return isAdminUser(user);
}

export function canAccessRoute(user: UserProfile | null | undefined, pathname: string): boolean {
  if (!user || !isActiveAccount(user)) return false;
  if (isAdminUser(user)) return true;

  const p = pathname.split('?')[0];

  // Admin-only routes
  if (p === '/settings' || p === '/audit-logs') return false;

  // Manager & Admin routes
  const managerRoutes = [
    '/team',
    '/financial-adjustments',
    '/reports',
    '/analytics',
    '/leaderboard',
    '/funnel',
    '/carriers',
    '/live-ops',
    '/integrations',
  ];
  if (managerRoutes.some((r) => p === r || p.startsWith(`${r}/`))) {
    return isManagerOrAbove(user);
  }

  // Sales Rep & above routes (hidden from Appointment Setters to protect financial/closing data)
  const salesRoutes = ['/estimates', '/jobs', '/customer-tracker'];
  if (salesRoutes.some((r) => p === r || p.startsWith(`${r}/`))) {
    return isSalesOrAbove(user);
  }

  // Accessible to all active employees (including Appointment Setters)
  return true;
}

export interface PipelineStageMeta {
  key: PipelineStage;
  order: number;
  label: string;
  shortLabel: string;
  leadStatus: LeadStatus;
  setterAllowed: boolean;
  color: string;
  textCls: string;
  bgCls: string;
}

export const PIPELINE_STAGES: PipelineStageMeta[] = [
  {
    key: 'new_lead',
    order: 1,
    label: 'New Lead',
    shortLabel: 'New',
    leadStatus: 'new',
    setterAllowed: true,
    color: '#94A3B8',
    textCls: 'text-slate-300',
    bgCls: 'bg-slate-500/15 border-slate-500/35',
  },
  {
    key: 'contact_attempted',
    order: 2,
    label: 'Contact Attempted',
    shortLabel: 'Attempted',
    leadStatus: 'contacted',
    setterAllowed: true,
    color: '#38BDF8',
    textCls: 'text-sky-400',
    bgCls: 'bg-sky-500/15 border-sky-500/35',
  },
  {
    key: 'contact_made',
    order: 3,
    label: 'Contact Made',
    shortLabel: 'Contacted',
    leadStatus: 'contacted',
    setterAllowed: true,
    color: '#2DD4BF',
    textCls: 'text-teal-400',
    bgCls: 'bg-teal-500/15 border-teal-500/35',
  },
  {
    key: 'appointment_scheduled',
    order: 4,
    label: 'Appointment Scheduled',
    shortLabel: 'Appt Set',
    leadStatus: 'appointment',
    setterAllowed: true,
    color: '#F59E0B',
    textCls: 'text-amber-400',
    bgCls: 'bg-amber-500/15 border-amber-500/40',
  },
  {
    key: 'appointment_confirmed',
    order: 5,
    label: 'Appointment Confirmed',
    shortLabel: 'Confirmed',
    leadStatus: 'appointment',
    setterAllowed: true,
    color: '#FBBF24',
    textCls: 'text-amber-300',
    bgCls: 'bg-amber-500/20 border-amber-400/45',
  },
  {
    key: 'inspection_completed',
    order: 6,
    label: 'Inspection Completed',
    shortLabel: 'Inspected',
    leadStatus: 'appointment',
    setterAllowed: false,
    color: '#60A5FA',
    textCls: 'text-blue-400',
    bgCls: 'bg-blue-500/15 border-blue-500/35',
  },
  {
    key: 'proposal_presented',
    order: 7,
    label: 'Proposal Presented',
    shortLabel: 'Proposal',
    leadStatus: 'contacted',
    setterAllowed: false,
    color: '#818CF8',
    textCls: 'text-indigo-400',
    bgCls: 'bg-indigo-500/15 border-indigo-500/35',
  },
  {
    key: 'contract_signed',
    order: 8,
    label: 'Contract Signed',
    shortLabel: 'Signed',
    leadStatus: 'won',
    setterAllowed: false,
    color: '#A3E635',
    textCls: 'text-lime-400',
    bgCls: 'bg-lime-500/15 border-lime-500/40',
  },
  {
    key: 'pending_insurance',
    order: 9,
    label: 'Pending Insurance',
    shortLabel: 'Pending Ins.',
    leadStatus: 'won',
    setterAllowed: false,
    color: '#FB923C',
    textCls: 'text-orange-400',
    bgCls: 'bg-orange-500/15 border-orange-500/40',
  },
  {
    key: 'approved',
    order: 10,
    label: 'Approved',
    shortLabel: 'Approved',
    leadStatus: 'won',
    setterAllowed: false,
    color: '#34D399',
    textCls: 'text-emerald-400',
    bgCls: 'bg-emerald-500/15 border-emerald-500/40',
  },
  {
    key: 'job_scheduled',
    order: 11,
    label: 'Job Scheduled',
    shortLabel: 'Scheduled',
    leadStatus: 'won',
    setterAllowed: false,
    color: '#22D3EE',
    textCls: 'text-cyan-400',
    bgCls: 'bg-cyan-500/15 border-cyan-500/40',
  },
  {
    key: 'job_completed',
    order: 12,
    label: 'Job Completed',
    shortLabel: 'Completed',
    leadStatus: 'won',
    setterAllowed: false,
    color: '#8BF000',
    textCls: 'text-[#8BF000]',
    bgCls: 'bg-[#8BF000]/15 border-[#8BF000]/45',
  },
  {
    key: 'lost_not_interested',
    order: 13,
    label: 'Lost / Not Interested',
    shortLabel: 'Lost',
    leadStatus: 'lost',
    setterAllowed: true,
    color: '#F43F5E',
    textCls: 'text-rose-400',
    bgCls: 'bg-rose-500/15 border-rose-500/40',
  },
];

export const PIPELINE_STAGE_MAP: Record<PipelineStage, PipelineStageMeta> = Object.fromEntries(
  PIPELINE_STAGES.map((s) => [s.key, s])
) as Record<PipelineStage, PipelineStageMeta>;

export const SETTER_ALLOWED_STAGES: PipelineStage[] = PIPELINE_STAGES.filter(
  (s) => s.setterAllowed
).map((s) => s.key);

export function getAllowedStagesForUser(user?: UserProfile | null): PipelineStageMeta[] {
  if (!user) return [];
  if (isSalesOrAbove(user)) return PIPELINE_STAGES;
  return PIPELINE_STAGES.filter((s) => s.setterAllowed);
}

export function canSetPipelineStage(
  user: UserProfile | null | undefined,
  stage: PipelineStage
): boolean {
  if (!user || !isActiveAccount(user)) return false;
  if (isSalesOrAbove(user)) return true;
  return SETTER_ALLOWED_STAGES.includes(stage);
}

export function leadStatusToPipelineStage(status: LeadStatus): PipelineStage {
  switch (status) {
    case 'new':
      return 'new_lead';
    case 'contacted':
      return 'contact_made';
    case 'callback':
      return 'contact_attempted';
    case 'appointment':
      return 'appointment_scheduled';
    case 'won':
      return 'contract_signed';
    case 'lost':
      return 'lost_not_interested';
    default:
      return 'new_lead';
  }
}

export function resolvePipelineStage(lead: {
  pipelineStage?: PipelineStage;
  status: LeadStatus;
}): PipelineStage {
  if (lead.pipelineStage && lead.pipelineStage in PIPELINE_STAGE_MAP) {
    return lead.pipelineStage;
  }
  return leadStatusToPipelineStage(lead.status);
}

export function pipelineStageToLeadStatus(stage: PipelineStage): LeadStatus {
  return PIPELINE_STAGE_MAP[stage]?.leadStatus || 'new';
}
