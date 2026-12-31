import { Call, Device } from '@twilio/voice-sdk';
import { auth } from './firebase';

export interface TwilioCallerIdItem {
  number: string;
  label: string;
  source: 'incoming' | 'verified';
}

export interface TwilioCallerIdsResponse {
  configured: boolean;
  default: string;
  numbers: TwilioCallerIdItem[];
}

export interface LiveCallHandlers {
  to: string;
  from: string;
  callId: string;
  onAccept: () => void;
  onDisconnect: () => void;
  onError: (message: string) => void;
}

export function normalizePhoneE164(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase().startsWith('client:')) return '';
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (digits.length >= 7 && digits.length <= 15) return `+${digits}`;
  return '';
}

export interface TwilioSetupVerification {
  ok: boolean;
  expectedVoiceUrl: string;
  account: { ok: boolean; status?: string; type?: string; message: string };
  apiKey: { ok: boolean; message: string };
  twimlApp: {
    ok: boolean;
    friendlyName?: string;
    voiceUrl?: string;
    voiceMethod?: string;
    matchesCurrentHost: boolean;
    message: string;
  };
  callerId: {
    ok: boolean;
    number: string;
    verifiedCount: number;
    message: string;
  };
}

class TwilioVoiceClient {
  private device: Device | null = null;
  private activeCall: Call | null = null;
  private initPromise: Promise<Device> | null = null;
  private activeErrorHandler: ((message: string) => void) | null = null;

  private formatTwilioError(err: unknown, fallback: string): string {
    if (!err || typeof err !== 'object') return typeof err === 'string' ? err : fallback;
    const obj = err as {
      code?: number | string;
      message?: string;
      description?: string;
      explanation?: string;
      originalError?: { message?: string; code?: number | string };
    };
    const numericCode = Number(obj.code || obj.originalError?.code || 0);
    const code = numericCode ? `[${numericCode}] ` : '';
    const detail =
      obj.originalError?.message ||
      obj.description ||
      obj.message ||
      obj.explanation ||
      fallback;
    if (numericCode === 31005 || /ConnectionError/i.test(String(obj.message || ''))) {
      return `${code}${detail} — Confirm your TwiML App Voice URL points to your public domain (https://phonepro.ai.studio/api/twilio/voice, not ais-dev/ais-pre) and that all Twilio keys belong to the same account.`;
    }
    return `${code}${detail}`;
  }

  private async fetchAuthHeader(): Promise<Record<string, string>> {
    const user = auth.currentUser;
    if (!user) throw new Error('Sign in required to access Twilio Voice.');
    const token = await user.getIdToken();
    return { Authorization: `Bearer ${token}` };
  }

  private async fetchToken(): Promise<string> {
    const headers = await this.fetchAuthHeader();
    const res = await fetch('/api/twilio/token', { headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || typeof data.token !== 'string') {
      throw new Error(data.detail || 'Twilio Voice token is unavailable.');
    }
    return data.token;
  }

  async ensureDevice(): Promise<Device> {
    if (this.device && this.device.state !== Device.State.Destroyed) return this.device;
    if (this.device && this.device.state === Device.State.Destroyed) {
      this.device = null;
    }
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const token = await this.fetchToken();
      const device = new Device(token, {
        codecPreferences: [Call.Codec.Opus, Call.Codec.PCMU],
        closeProtection: true,
        logLevel: 3,
      });
      device.on('tokenWillExpire', () => {
        void this.fetchToken()
          .then((fresh) => device.updateToken(fresh))
          .catch(() => undefined);
      });
      device.on('error', (err) => {
        const msg = this.formatTwilioError(err, 'Twilio Device error.');
        console.warn('Twilio Device error:', msg);
        const code = err && typeof err === 'object' && 'code' in err ? Number(err.code) : 0;
        if (code === 31204 || code === 31205 || code === 31201 || code === 31005) {
          try {
            device.destroy();
          } catch {
            // ignore
          }
          if (this.device === device) this.device = null;
        }
        if (this.activeErrorHandler) {
          this.activeErrorHandler(msg);
        }
      });
      this.device = device;
      return device;
    })();

    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  async connect(params: LiveCallHandlers): Promise<void> {
    const normalizedTo = normalizePhoneE164(params.to);
    const normalizedFrom = normalizePhoneE164(params.from);
    if (!normalizedTo || normalizedTo.replace(/\D/g, '').length < 10) {
      throw new Error('Destination phone number must include at least 10 digits.');
    }

    const device = await this.ensureDevice();
    this.disconnect();
    this.activeErrorHandler = params.onError;

    const call = await device.connect({
      params: {
        call_id: params.callId,
        To: normalizedTo,
        ...(normalizedFrom ? { From: normalizedFrom, CallerId: normalizedFrom } : {}),
      },
    });
    this.activeCall = call;
    call.on('accept', () => params.onAccept());
    const finish = () => {
      if (this.activeCall === call) {
        this.activeCall = null;
        this.activeErrorHandler = null;
      }
      params.onDisconnect();
    };
    call.on('disconnect', finish);
    call.on('cancel', finish);
    call.on('reject', finish);
    call.on('error', (err) => {
      params.onError(this.formatTwilioError(err, 'Twilio call encountered an error.'));
      finish();
    });
  }

  setMute(muted: boolean): void {
    if (this.activeCall) {
      this.activeCall.mute(muted);
    }
  }

  sendDigits(digits: string): void {
    if (this.activeCall && /^[0-9*#w]+$/.test(digits)) {
      this.activeCall.sendDigits(digits);
    }
  }

  disconnect(): void {
    this.activeErrorHandler = null;
    if (this.activeCall) {
      try {
        this.activeCall.disconnect();
      } catch {
        // ignore if already ended
      }
      this.activeCall = null;
    }
  }

  destroy(): void {
    this.disconnect();
    if (this.device) {
      try {
        this.device.destroy();
      } catch {
        // ignore
      }
      this.device = null;
    }
  }

  async fetchCallerIds(): Promise<TwilioCallerIdsResponse> {
    const headers = await this.fetchAuthHeader();
    const res = await fetch('/api/twilio/caller-ids', { headers });
    if (!res.ok) {
      return { configured: false, default: '', numbers: [] };
    }
    const data = (await res.json()) as Partial<TwilioCallerIdsResponse>;
    return {
      configured: Boolean(data.configured),
      default: typeof data.default === 'string' ? data.default : '',
      numbers: Array.isArray(data.numbers) ? data.numbers : [],
    };
  }

  async verifySetup(): Promise<TwilioSetupVerification> {
    const headers = await this.fetchAuthHeader();
    const res = await fetch('/api/twilio/verify-setup', { headers });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.detail || `Verification failed (HTTP ${res.status}).`);
    }
    return (await res.json()) as TwilioSetupVerification;
  }

  async syncTwimlApp(): Promise<{
    ok: boolean;
    friendlyName: string;
    voiceUrl: string;
    statusCallbackUrl: string;
  }> {
    const headers = await this.fetchAuthHeader();
    const res = await fetch('/api/twilio/sync-twiml-app', { method: 'POST', headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Unable to update TwiML App (HTTP ${res.status}).`);
    }
    return data as {
      ok: boolean;
      friendlyName: string;
      voiceUrl: string;
      statusCallbackUrl: string;
    };
  }

  async fetchWebhookLogs(params?: {
    category?: string;
    status?: string;
    q?: string;
    limit?: number;
  }): Promise<TwilioWebhookLogsResponse> {
    const headers = await this.fetchAuthHeader();
    const sp = new URLSearchParams();
    if (params?.category && params.category !== 'all') sp.set('category', params.category);
    if (params?.status && params.status !== 'all') sp.set('status', params.status);
    if (params?.q?.trim()) sp.set('q', params.q.trim());
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    const res = await fetch(`/api/twilio/webhook-logs${qs ? `?${qs}` : ''}`, { headers });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.detail || `Unable to load Twilio webhook logs (HTTP ${res.status}).`);
    }
    return (await res.json()) as TwilioWebhookLogsResponse;
  }

  async clearWebhookLogs(): Promise<number> {
    const headers = await this.fetchAuthHeader();
    const res = await fetch('/api/twilio/webhook-logs', { method: 'DELETE', headers });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.detail || `Unable to clear Twilio webhook logs (HTTP ${res.status}).`);
    }
    const data = (await res.json().catch(() => ({}))) as { cleared?: number };
    return typeof data.cleared === 'number' ? data.cleared : 0;
  }
}

export type TwilioWebhookCategory = 'voice' | 'voice_status' | 'sms_inbound' | 'sms_status';

export interface TwilioWebhookEvent {
  id: string;
  timestamp: string;
  category: TwilioWebhookCategory;
  method: string;
  path: string;
  statusCode: number;
  signatureValid: boolean | null;
  summary: string;
  callSid?: string;
  messageSid?: string;
  eventStatus?: string;
  from?: string;
  to?: string;
  payload: Record<string, string>;
}

export interface TwilioWebhookLogsResponse {
  events: TwilioWebhookEvent[];
  total: number;
  filteredTotal: number;
  counts: {
    voice: number;
    voiceStatus: number;
    smsInbound: number;
    smsStatus: number;
    errors: number;
  };
  urls: {
    voice: string;
    voiceStatus: string;
    smsInbound: string;
    smsStatus: string;
  };
}

export const twilioVoiceClient = new TwilioVoiceClient();
