import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ShieldAlert, ArrowLeft } from 'lucide-react';
import { addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { useAuth } from '../lib/auth';
import { db } from '../lib/firebase';
import { canAccessRoute, ROLE_META } from '../lib/rbac';
import type { UserRole } from '../types';

interface RoleGuardProps {
  children: React.ReactNode;
  allowedRoles?: UserRole[];
  requireMainAdmin?: boolean;
  label?: string;
}

export function RoleGuard({
  children,
  allowedRoles,
  requireMainAdmin = false,
  label,
}: RoleGuardProps) {
  const { profile } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const loggedPathRef = useRef<string>('');

  const allowed = (() => {
    if (!profile) return false;
    if (requireMainAdmin) {
      return profile.email.toLowerCase() === 'floridaroofconsultants@gmail.com';
    }
    if (allowedRoles && allowedRoles.length > 0) {
      if (profile.email.toLowerCase() === 'floridaroofconsultants@gmail.com') return true;
      return allowedRoles.includes(profile.role);
    }
    return canAccessRoute(profile, location.pathname);
  })();

  useEffect(() => {
    if (!profile || allowed) return;
    const key = `${profile.uid}:${location.pathname}`;
    if (loggedPathRef.current === key) return;
    loggedPathRef.current = key;

    void addDoc(collection(db, 'auditLogs'), {
      action: 'unauthorized_route_access',
      category: 'security',
      actorId: profile.uid,
      actorEmail: profile.email,
      actorName: profile.name,
      actorRole: profile.role,
      targetType: 'route',
      targetId: location.pathname.slice(0, 128),
      targetLabel: label || location.pathname,
      details: `Role "${profile.role}" blocked from navigating to ${location.pathname}.`,
      createdAt: serverTimestamp(),
    }).catch(() => undefined);
  }, [profile, allowed, location.pathname, label]);

  if (allowed) return <>{children}</>;

  const roleLabel = profile ? ROLE_META[profile.role].label : 'Guest';

  return (
    <div className="min-h-[60vh] flex items-center justify-center p-4">
      <div className="surface-panel max-w-md w-full p-7 space-y-5 border border-rose-500/30">
        <div className="flex items-center gap-3">
          <span className="h-11 w-11 rounded-2xl bg-rose-500/15 border border-rose-500/35 text-rose-400 flex items-center justify-center shrink-0">
            <ShieldAlert size={22} />
          </span>
          <div>
            <h1 className="font-display text-xl font-bold text-[var(--text-primary)]">
              Access Restricted
            </h1>
            <p className="text-xs text-[var(--text-secondary)]">
              Signed in as {roleLabel}
            </p>
          </div>
        </div>
        <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
          Your current role does not have permission to open{' '}
          <span className="font-semibold text-[var(--text-primary)]">
            {label || location.pathname}
          </span>
          . Contact the main administrator if you need additional access.
        </p>
        <button
          type="button"
          onClick={() => navigate('/')}
          className="btn-primary w-full justify-center"
        >
          <ArrowLeft size={15} />
          Return to Dashboard
        </button>
      </div>
    </div>
  );
}
