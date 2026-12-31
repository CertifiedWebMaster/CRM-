import { auth } from './firebase';
import type {
  ExternalIntegrationKind,
  IntegrationAuthType,
  IntegrationEnvStatus,
} from '../types';

async function getAuthHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) throw new Error('Please sign in to manage API integrations.');
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

export async function fetchIntegrationEnvStatus(): Promise<IntegrationEnvStatus> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/integrations/status', { headers });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.detail || `Unable to check integration status (HTTP ${res.status}).`);
  }
  return (await res.json()) as IntegrationEnvStatus;
}

export interface IntegrationTestResult {
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  message: string;
}

export async function testExternalIntegration(params: {
  kind: ExternalIntegrationKind;
  targetUrl: string;
  authType: IntegrationAuthType;
  authHeaderName: string;
}): Promise<IntegrationTestResult> {
  const headers = await getAuthHeaders();
  const res = await fetch(`/api/integrations/${params.kind}/test`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      targetUrl: params.targetUrl,
      authType: params.authType,
      authHeaderName: params.authHeaderName,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<IntegrationTestResult> & {
    detail?: string;
  };
  return {
    ok: Boolean(data.ok),
    httpStatus: typeof data.httpStatus === 'number' ? data.httpStatus : res.status,
    latencyMs: typeof data.latencyMs === 'number' ? data.latencyMs : 0,
    message: data.message || data.detail || `HTTP ${res.status}`,
  };
}

export async function pushExternalWebhookTest(params: {
  kind: ExternalIntegrationKind;
  webhookUrl: string;
  event: string;
  authType: IntegrationAuthType;
  authHeaderName: string;
  payload: Record<string, unknown>;
}): Promise<IntegrationTestResult> {
  const headers = await getAuthHeaders();
  const res = await fetch(`/api/integrations/${params.kind}/push`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      webhookUrl: params.webhookUrl,
      event: params.event,
      authType: params.authType,
      authHeaderName: params.authHeaderName,
      payload: params.payload,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<IntegrationTestResult> & {
    detail?: string;
  };
  return {
    ok: Boolean(data.ok),
    httpStatus: typeof data.httpStatus === 'number' ? data.httpStatus : res.status,
    latencyMs: typeof data.latencyMs === 'number' ? data.latencyMs : 0,
    message: data.message || data.detail || `HTTP ${res.status}`,
  };
}

export function extractFieldByPath(obj: Record<string, unknown>, path: string): unknown {
  if (!path) return undefined;
  const parts = path.split('.').map((p) => p.trim()).filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

export interface NormalizedExternalRecord {
  name: string;
  phone: string;
  email: string;
  address: string;
  notes: string;
  statusOrDisposition: string;
  appointmentAt: string;
  repName: string;
  lat: number | null;
  lng: number | null;
}

export function mapExternalPayload(
  raw: Record<string, unknown>,
  mappings: Record<string, string>
): NormalizedExternalRecord {
  const pick = (key: string, fallbacks: string[]): string => {
    const mappedKey = mappings[key];
    const candidates = [mappedKey, ...fallbacks].filter(Boolean) as string[];
    for (const c of candidates) {
      const v = extractFieldByPath(raw, c);
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        return String(v).trim();
      }
    }
    return '';
  };

  const pickNum = (key: string, fallbacks: string[]): number | null => {
    const s = pick(key, fallbacks);
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };

  return {
    name: pick('name', ['name', 'full_name', 'fullName', 'homeowner', 'contactName', 'display_name', 'firstName']) || 'External Lead',
    phone: pick('phone', ['phone', 'mobile_phone', 'mobilePhone', 'primaryPhone', 'phonePrimary', 'phoneNumber', 'phone_number']),
    email: pick('email', ['email', 'emailAddress', 'email_address']),
    address: pick('address', ['address', 'fullAddress', 'address_line1', 'streetAddress', 'street1', 'address1', 'Street']),
    notes: pick('notes', ['notes', 'description', 'leadNotes', 'comment', 'comments', 'Description']),
    statusOrDisposition: pick(
      mappings.disposition ? 'disposition' : 'status',
      ['disposition', 'status', 'status_name', 'milestone', 'pipeline_stage', 'stage', 'dealstage', 'Status']
    ),
    appointmentAt: pick('appointmentAt', ['appointmentAt', 'appointment_at', 'appointmentDate', 'date_start', 'scheduledAt', 'appointment_time', 'appointment']),
    repName: pick('repName', ['repName', 'rep_name', 'userName', 'ownerName', 'assigned_to']),
    lat: pickNum('lat', ['lat', 'latitude']),
    lng: pickNum('lng', ['lng', 'longitude']),
  };
}
