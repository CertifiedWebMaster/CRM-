import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { NextFunction, Request, Response } from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const MAIN_ADMIN_EMAIL = 'floridaroofconsultants@gmail.com';

export type ServerUserRole = 'admin' | 'manager' | 'sales_rep' | 'appointment_setter';
export type ServerAccountStatus = 'pending_approval' | 'active' | 'deactivated';

export const SETTER_ALLOWED_STAGES = new Set<string>([
  'new_lead',
  'contact_attempted',
  'contact_made',
  'appointment_scheduled',
  'appointment_confirmed',
  'lost_not_interested',
]);

export const PIPELINE_STAGE_TO_STATUS: Record<string, string> = {
  new_lead: 'new',
  contact_attempted: 'contacted',
  contact_made: 'contacted',
  appointment_scheduled: 'appointment',
  appointment_confirmed: 'appointment',
  inspection_completed: 'appointment',
  proposal_presented: 'contacted',
  contract_signed: 'won',
  pending_insurance: 'won',
  approved: 'won',
  job_scheduled: 'won',
  job_completed: 'won',
  lost_not_interested: 'lost',
};

export interface FirebaseConfigSubset {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId: string;
}

export interface VerifiedCaller {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  photoUrl: string;
  idToken: string;
  isMainAdmin: boolean;
  role: ServerUserRole;
  accountStatus: ServerAccountStatus;
  suspended: boolean;
  profileExists: boolean;
}

export interface RbacRequest extends Request {
  caller?: VerifiedCaller;
}

let cachedConfig: FirebaseConfigSubset | null = null;
const tokenVerifyCache = new Map<
  string,
  { uid: string; email: string; emailVerified: boolean; displayName: string; photoUrl: string; expiresAt: number }
>();

export function isMainAdminEmail(email?: string | null): boolean {
  return Boolean(email && email.trim().toLowerCase() === MAIN_ADMIN_EMAIL);
}

export function normalizeRole(raw: unknown, email?: string | null): ServerUserRole {
  if (isMainAdminEmail(email)) return 'admin';
  if (raw === 'admin' || raw === 'manager' || raw === 'sales_rep' || raw === 'appointment_setter') {
    return raw;
  }
  return 'appointment_setter';
}

export function normalizeAccountStatus(
  raw: unknown,
  suspended?: boolean,
  email?: string | null
): ServerAccountStatus {
  if (isMainAdminEmail(email)) return 'active';
  if (suspended) return 'deactivated';
  if (raw === 'pending_approval' || raw === 'active' || raw === 'deactivated') {
    return raw;
  }
  return 'active';
}

export function getFirebaseConfig(): FirebaseConfigSubset {
  if (cachedConfig) return cachedConfig;
  const candidatePaths = [
    path.resolve(__dirname, '..', 'firebase-applet-config.json'),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];
  for (const cfgPath of candidatePaths) {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as Partial<FirebaseConfigSubset>;
      if (parsed.projectId && parsed.apiKey) {
        cachedConfig = {
          projectId: parsed.projectId,
          apiKey: parsed.apiKey,
          firestoreDatabaseId: parsed.firestoreDatabaseId || '(default)',
        };
        return cachedConfig;
      }
    }
  }
  throw new Error('Firebase configuration file (firebase-applet-config.json) not found.');
}

function getFirestoreBaseUrl(): string {
  const cfg = getFirebaseConfig();
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents`;
}

export function extractBearerToken(req: Request): string {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return '';
  return header.slice(7).trim();
}

export async function verifyIdToken(idToken: string): Promise<{
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  photoUrl: string;
}> {
  if (!idToken || idToken.length < 20) {
    throw new Error('Missing or invalid bearer token.');
  }

  const hash = crypto.createHash('sha256').update(idToken).digest('hex');
  const cached = tokenVerifyCache.get(hash);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  const cfg = getFirebaseConfig();
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
      signal: AbortSignal.timeout(8000),
    }
  );

  if (!res.ok) {
    throw new Error('Invalid or expired authentication token.');
  }

  const data = (await res.json()) as {
    users?: Array<{
      localId?: string;
      email?: string;
      emailVerified?: boolean;
      displayName?: string;
      photoUrl?: string;
      disabled?: boolean;
    }>;
  };
  const user = data.users?.[0];
  if (!user || !user.localId || !user.email) {
    throw new Error('Authentication account not found.');
  }
  if (user.disabled) {
    throw new Error('Account has been disabled.');
  }
  if (!user.emailVerified) {
    throw new Error('Email address must be verified.');
  }

  const record = {
    uid: user.localId,
    email: user.email,
    emailVerified: Boolean(user.emailVerified),
    displayName: user.displayName || user.email.split('@')[0],
    photoUrl: user.photoUrl || '',
    expiresAt: Date.now() + 60 * 1000,
  };
  tokenVerifyCache.set(hash, record);
  return record;
}

// -------- Firestore REST Value Helpers --------

type FsValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { timestampValue: string }
  | { mapValue: { fields: Record<string, FsValue> } }
  | { arrayValue: { values: FsValue[] } };

export function toFsValue(val: unknown): FsValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) return { arrayValue: { values: val.map((item) => toFsValue(item)) } };
  if (typeof val === 'object') {
    const fields: Record<string, FsValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = toFsValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function fromFsValue(val: FsValue | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return val.stringValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) return (val.arrayValue.values || []).map((v) => fromFsValue(v));
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
      out[k] = fromFsValue(v);
    }
    return out;
  }
  return undefined;
}

export interface FsDocRaw {
  name: string;
  fields?: Record<string, FsValue>;
  createTime?: string;
  updateTime?: string;
}

export function decodeFsDoc(doc: FsDocRaw): Record<string, unknown> & { id: string } {
  const parts = doc.name.split('/');
  const id = parts[parts.length - 1] || '';
  const out: Record<string, unknown> = { id };
  for (const [k, v] of Object.entries(doc.fields || {})) {
    out[k] = fromFsValue(v);
  }
  return out as Record<string, unknown> & { id: string };
}

export async function fsGetDoc(
  idToken: string,
  docPath: string
): Promise<(Record<string, unknown> & { id: string }) | null> {
  const res = await fetch(`${getFirestoreBaseUrl()}/${docPath}`, {
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw Object.assign(new Error(`Firestore read failed (${res.status}): ${errText.slice(0, 200)}`), {
      status: res.status,
    });
  }
  const doc = (await res.json()) as FsDocRaw;
  return decodeFsDoc(doc);
}

export async function fsListCollection(
  idToken: string,
  collectionPath: string,
  pageSize = 300
): Promise<Array<Record<string, unknown> & { id: string }>> {
  const res = await fetch(`${getFirestoreBaseUrl()}/${collectionPath}?pageSize=${pageSize}`, {
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw Object.assign(new Error(`Firestore list failed (${res.status}): ${errText.slice(0, 200)}`), {
      status: res.status,
    });
  }
  const json = (await res.json()) as { documents?: FsDocRaw[] };
  return (json.documents || []).map(decodeFsDoc);
}

export async function fsPatchDoc(
  idToken: string,
  docPath: string,
  data: Record<string, unknown>,
  serverTimestampFields: string[] = ['updatedAt']
): Promise<Record<string, unknown> & { id: string }> {
  const updateMask = [...Object.keys(data), ...serverTimestampFields];
  const maskQuery = updateMask
    .map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`)
    .join('&');

  const fields: Record<string, FsValue> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }

  const transforms = serverTimestampFields.map((fieldPath) => ({
    fieldPath,
    setToServerValue: 'REQUEST_TIME',
  }));

  const cfg = getFirebaseConfig();
  const fullDocName = `projects/${cfg.projectId}/databases/${cfg.firestoreDatabaseId}/documents/${docPath}`;

  if (transforms.length > 0) {
    const commitUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents:commit`;
    const res = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        writes: [
          {
            update: { name: fullDocName, fields },
            updateMask: { fieldPaths: Object.keys(data) },
            updateTransforms: transforms,
          },
        ],
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw Object.assign(new Error(`Firestore update failed (${res.status}): ${errText.slice(0, 200)}`), {
        status: res.status,
      });
    }
    return { id: docPath.split('/').pop() || '', ...data };
  }

  const res = await fetch(`${getFirestoreBaseUrl()}/${docPath}?${maskQuery}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw Object.assign(new Error(`Firestore patch failed (${res.status}): ${errText.slice(0, 200)}`), {
      status: res.status,
    });
  }
  return decodeFsDoc((await res.json()) as FsDocRaw);
}

export async function fsCreateDoc(
  idToken: string,
  collectionPath: string,
  data: Record<string, unknown>,
  serverTimestampFields: string[] = ['createdAt'],
  explicitId?: string
): Promise<string> {
  const cfg = getFirebaseConfig();
  const docId = explicitId || crypto.randomBytes(10).toString('hex');
  const fullDocName = `projects/${cfg.projectId}/databases/${cfg.firestoreDatabaseId}/documents/${collectionPath}/${docId}`;

  const fields: Record<string, FsValue> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }

  const transforms = serverTimestampFields.map((fieldPath) => ({
    fieldPath,
    setToServerValue: 'REQUEST_TIME',
  }));

  const commitUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents:commit`;
  const res = await fetch(commitUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      writes: [
        {
          update: { name: fullDocName, fields },
          updateTransforms: transforms,
        },
      ],
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw Object.assign(new Error(`Firestore create failed (${res.status}): ${errText.slice(0, 200)}`), {
      status: res.status,
    });
  }
  return docId;
}

export async function fsDeleteDoc(idToken: string, docPath: string): Promise<void> {
  const res = await fetch(`${getFirestoreBaseUrl()}/${docPath}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw Object.assign(new Error(`Firestore delete failed (${res.status}): ${errText.slice(0, 200)}`), {
      status: res.status,
    });
  }
}

export async function writeServerAuditLog(
  caller: VerifiedCaller,
  entry: {
    action: string;
    category: 'auth' | 'employee' | 'lead' | 'financial' | 'settings' | 'security';
    targetType: string;
    targetId: string;
    targetLabel: string;
    details: string;
    metadata?: Record<string, string | number | boolean>;
  }
): Promise<void> {
  try {
    await fsCreateDoc(
      caller.idToken,
      'auditLogs',
      {
        action: entry.action.slice(0, 80),
        category: entry.category,
        actorId: caller.uid,
        actorEmail: caller.email.slice(0, 200),
        actorName: caller.displayName.slice(0, 120),
        actorRole: caller.role,
        targetType: entry.targetType.slice(0, 60),
        targetId: entry.targetId.slice(0, 128),
        targetLabel: entry.targetLabel.slice(0, 200),
        details: entry.details.slice(0, 1200),
        ...(entry.metadata ? { metadata: entry.metadata } : {}),
      },
      ['createdAt']
    );
  } catch (err) {
    console.warn('Audit log write warning:', err instanceof Error ? err.message : err);
  }
}

async function resolveCallerFromRequest(req: Request): Promise<VerifiedCaller> {
  const idToken = extractBearerToken(req);
  const identity = await verifyIdToken(idToken);
  const mainAdmin = isMainAdminEmail(identity.email);

  let profileDoc: (Record<string, unknown> & { id: string }) | null = null;
  try {
    profileDoc = await fsGetDoc(idToken, `users/${identity.uid}`);
  } catch {
    // Profile may not exist yet during initial sign-in
    profileDoc = null;
  }

  const suspended = mainAdmin ? false : Boolean(profileDoc?.suspended);
  const role = normalizeRole(profileDoc?.role, identity.email);
  const accountStatus = profileDoc
    ? normalizeAccountStatus(profileDoc.accountStatus, suspended, identity.email)
    : mainAdmin
      ? 'active'
      : 'pending_approval';

  return {
    uid: identity.uid,
    email: identity.email,
    emailVerified: identity.emailVerified,
    displayName: (typeof profileDoc?.name === 'string' && profileDoc.name) || identity.displayName,
    photoUrl: (typeof profileDoc?.photoUrl === 'string' && profileDoc.photoUrl) || identity.photoUrl,
    idToken,
    isMainAdmin: mainAdmin,
    role,
    accountStatus,
    suspended,
    profileExists: Boolean(profileDoc),
  };
}

export async function requireVerifiedAuth(
  req: RbacRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    req.caller = await resolveCallerFromRequest(req);
    next();
  } catch (err) {
    res.status(401).json({
      detail: err instanceof Error ? err.message : 'Authentication required.',
    });
  }
}

export async function requireActiveAuth(
  req: RbacRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const caller = await resolveCallerFromRequest(req);
    req.caller = caller;
    if (!caller.isMainAdmin && (caller.suspended || caller.accountStatus !== 'active')) {
      res.status(403).json({
        detail:
          caller.accountStatus === 'pending_approval'
            ? 'Your account is pending administrator approval.'
            : 'Your account has been deactivated.',
        accountStatus: caller.accountStatus,
      });
      return;
    }
    next();
  } catch (err) {
    res.status(401).json({
      detail: err instanceof Error ? err.message : 'Authentication required.',
    });
  }
}

export function requireRole(...allowedRoles: ServerUserRole[]) {
  return async (req: RbacRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const caller = req.caller || (await resolveCallerFromRequest(req));
      req.caller = caller;
      if (!caller.isMainAdmin && (caller.suspended || caller.accountStatus !== 'active')) {
        res.status(403).json({ detail: 'Active account required.' });
        return;
      }
      if (!caller.isMainAdmin && !allowedRoles.includes(caller.role)) {
        await writeServerAuditLog(caller, {
          action: 'unauthorized_api_access',
          category: 'security',
          targetType: 'endpoint',
          targetId: req.path,
          targetLabel: `${req.method} ${req.path}`,
          details: `Blocked ${caller.role} from accessing ${req.method} ${req.path}.`,
        });
        res.status(403).json({
          detail: 'You do not have permission to perform this action.',
          requiredRoles: allowedRoles,
          currentRole: caller.role,
        });
        return;
      }
      next();
    } catch (err) {
      res.status(401).json({
        detail: err instanceof Error ? err.message : 'Authentication required.',
      });
    }
  };
}

export async function requireMainAdmin(
  req: RbacRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const caller = req.caller || (await resolveCallerFromRequest(req));
    req.caller = caller;
    if (!caller.isMainAdmin) {
      await writeServerAuditLog(caller, {
        action: 'blocked_delete_attempt',
        category: 'security',
        targetType: 'endpoint',
        targetId: req.path,
        targetLabel: `${req.method} ${req.path}`,
        details: `Non-main-admin (${caller.email}, role: ${caller.role}) attempted restricted main-admin action ${req.method} ${req.path}.`,
      });
      res.status(403).json({
        detail: `Only the main administrator (${MAIN_ADMIN_EMAIL}) is authorized to perform permanent deletions.`,
      });
      return;
    }
    next();
  } catch (err) {
    res.status(401).json({
      detail: err instanceof Error ? err.message : 'Authentication required.',
    });
  }
}

export function clearTokenVerifyCacheForTests(): void {
  tokenVerifyCache.clear();
}
