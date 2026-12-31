import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  addDoc,
  collection,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import {
  isMainAdminEmail,
  normalizeAccountStatus,
  normalizeUserRole,
} from './rbac';
import type { UserProfile } from '../types';

interface AuthContextValue {
  firebaseUser: User | null;
  profile: UserProfile | null;
  authReady: boolean;
  error: string;
  refreshProfile: () => Promise<void>;
  getIdToken: (forceRefresh?: boolean) => Promise<string>;
}

const AuthContext = createContext<AuthContextValue>({
  firebaseUser: null,
  profile: null,
  authReady: false,
  error: '',
  refreshProfile: async () => {},
  getIdToken: async () => '',
});

function toIso(val: unknown): string | undefined {
  if (val && typeof val === 'object' && 'toDate' in val && typeof (val as { toDate: () => Date }).toDate === 'function') {
    return (val as { toDate: () => Date }).toDate().toISOString();
  }
  return typeof val === 'string' ? val : undefined;
}

function extractGoogleId(user: User): string {
  const googleProvider = user.providerData?.find((p) => p.providerId === 'google.com');
  return (googleProvider?.uid || user.uid || '').slice(0, 128);
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [error, setError] = useState('');

  const syncProfile = useCallback(async (user: User) => {
    if (!user.emailVerified) {
      setProfile(null);
      setError('Your email address must be verified before accessing this workspace. Please sign in with a verified Google account.');
      return;
    }

    const path = `users/${user.uid}`;
    const safeEmail = (user.email || '').slice(0, 200);
    const safeName = (user.displayName || user.email?.split('@')[0] || 'Team Member').slice(0, 120);
    const safePhoto = (user.photoURL || '').slice(0, 500);
    const safeGoogleId = extractGoogleId(user);
    const isMainAdmin = isMainAdminEmail(safeEmail);
    const nowIso = new Date().toISOString();

    try {
      const ref = doc(db, 'users', user.uid);
      const snap = await getDoc(ref);

      if (snap.exists()) {
        const d = snap.data();
        const role = normalizeUserRole(d.role, safeEmail);
        const suspended = isMainAdmin ? false : Boolean(d.suspended);
        const accountStatus = normalizeAccountStatus(d.accountStatus, suspended, safeEmail);

        // Best-effort sync of latest Google metadata & login timestamp (never changes role/status for non-main-admin)
        const patch: Record<string, unknown> = {
          lastLoginAt: nowIso,
          updatedAt: serverTimestamp(),
        };
        if (safeGoogleId && d.googleId !== safeGoogleId) patch.googleId = safeGoogleId;
        if (safePhoto && !d.photoUrl) patch.photoUrl = safePhoto;
        if (isMainAdmin && (d.role !== 'admin' || d.suspended === true || d.accountStatus !== 'active')) {
          patch.role = 'admin';
          patch.accountStatus = 'active';
          patch.suspended = false;
        }
        void updateDoc(ref, patch).catch(() => undefined);

        setProfile({
          uid: String(d.uid || user.uid),
          googleId: String(d.googleId || safeGoogleId || ''),
          email: String(d.email || safeEmail),
          name: String(d.name || safeName),
          photoUrl: typeof d.photoUrl === 'string' && d.photoUrl ? d.photoUrl : safePhoto || undefined,
          role,
          accountStatus,
          suspended,
          commissionRate: typeof d.commissionRate === 'number' ? d.commissionRate : undefined,
          approvedBy: typeof d.approvedBy === 'string' ? d.approvedBy : undefined,
          approvedByName: typeof d.approvedByName === 'string' ? d.approvedByName : undefined,
          approvedAt: typeof d.approvedAt === 'string' ? d.approvedAt : undefined,
          lastLoginAt: nowIso,
          invited: typeof d.invited === 'boolean' ? d.invited : undefined,
          createdAt: toIso(d.createdAt),
          updatedAt: toIso(d.updatedAt),
        });
        setError('');
        return;
      }

      // First-time Google Sign-In: automatically create account record
      // Main admin gets admin/active; all other new employees start as appointment_setter/pending_approval
      const initialRole = isMainAdmin ? 'admin' : 'appointment_setter';
      const initialStatus = isMainAdmin ? 'active' : 'pending_approval';

      const newProfile = {
        uid: user.uid,
        googleId: safeGoogleId,
        email: safeEmail,
        name: safeName,
        ...(safePhoto ? { photoUrl: safePhoto } : {}),
        role: initialRole,
        accountStatus: initialStatus,
        suspended: false,
        lastLoginAt: nowIso,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await setDoc(ref, newProfile);

      // Record immutable audit event for new account creation
      void addDoc(collection(db, 'auditLogs'), {
        action: isMainAdmin ? 'main_admin_initialized' : 'user_created',
        category: 'auth',
        actorId: user.uid,
        actorEmail: safeEmail,
        actorName: safeName,
        actorRole: initialRole,
        targetType: 'employee',
        targetId: user.uid,
        targetLabel: `${safeName} (${safeEmail})`,
        details: isMainAdmin
          ? 'Main administrator account initialized via Google Sign-In.'
          : 'New employee account created via Google Sign-In as Appointment Setter (Pending Approval).',
        createdAt: serverTimestamp(),
      }).catch(() => undefined);

      setProfile({
        uid: user.uid,
        googleId: safeGoogleId,
        email: safeEmail,
        name: safeName,
        photoUrl: safePhoto || undefined,
        role: initialRole,
        accountStatus: initialStatus,
        suspended: false,
        lastLoginAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      setError('');
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, path);
      } catch (wrapped) {
        setError(wrapped instanceof Error ? wrapped.message : 'Unable to load workspace profile.');
      }
    }
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      if (user) {
        await syncProfile(user);
      } else {
        setProfile(null);
        setError('');
      }
      setAuthReady(true);
    });
    return unsub;
  }, [syncProfile]);

  const refreshProfile = useCallback(async () => {
    if (auth.currentUser) {
      await syncProfile(auth.currentUser);
    }
  }, [syncProfile]);

  const getIdToken = useCallback(async (forceRefresh = false) => {
    if (!auth.currentUser) return '';
    return auth.currentUser.getIdToken(forceRefresh);
  }, []);

  return (
    <AuthContext.Provider
      value={{ firebaseUser, profile, authReady, error, refreshProfile, getIdToken }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error.message || 'An unexpected error occurred.' };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[var(--bg-canvas)] flex items-center justify-center p-6">
          <div className="surface-panel max-w-lg w-full p-6 space-y-4">
            <h1 className="font-display text-2xl font-bold text-[var(--text-primary)]">Workspace error</h1>
            <p className="text-sm text-[var(--text-secondary)] break-words">{this.state.message}</p>
            <button
              type="button"
              className="btn-primary"
              onClick={() => window.location.reload()}
            >
              Reload workspace
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
