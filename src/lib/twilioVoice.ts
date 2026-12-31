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
  onRinging?: (hasEarlyMedia: boolean) => void;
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

export interface TwilioAlertItem {
  errorCode: string;
  logLevel: string;
  alertText: string;
  requestUrl: string;
  dateGenerated: string;
}

export interface TwilioRecentCallItem {
  sid: string;
  to: string;
  from: string;
  status: string;
  direction: string;
  duration: string;
  startTime: string;
}

export interface TwilioNumberSmsCheck {
  sid: string;
  number: string;
  smsUrl: string;
  smsMethod: string;
  smsFallbackUrl: string;
  smsFallbackMethod: string;
  messagingServiceSid: string;
  messagingServiceOverride: boolean;
  ok: boolean;
  issue: string;
}

export interface TwilioSmsWebhookCheck {
  ok: boolean;
  number: string;
  smsUrl?: string;
  smsMethod?: string;
  smsFallbackUrl?: string;
  smsFallbackMethod?: string;
  matchesCurrentHost: boolean;
  message: string;
  numbers?: TwilioNumberSmsCheck[];
}

export interface TwilioSmsMessageRecord {
  sid: string;
  direction: 'inbound' | 'outbound';
  from: string;
  to: string;
  body: string;
  status: string;
  errorMessage: string;
  timestamp: string;
}

export interface TwilioSmsMessagesResponse {
  configured: boolean;
  mode: 'twilio_live' | 'unconfigured';
  defaultCallerId: string;
  messages: TwilioSmsMessageRecord[];
}

export interface TwilioSmsReplyResponse {
  ok: boolean;
  message: TwilioSmsMessageRecord;
}

export interface TwilioSetupVerification {
  ok: boolean;
  expectedVoiceUrl: string;
  expectedSmsUrl?: string;
  account: { ok: boolean; status?: string; type?: string; message: string };
  apiKey: { ok: boolean; message: string };
  twimlApp: {
    ok: boolean;
    friendlyName?: string;
    voiceUrl?: string;
    voiceMethod?: string;
    statusCallbackUrl?: string;
    matchesCurrentHost: boolean;
    message: string;
  };
  callerId: {
    ok: boolean;
    number: string;
    verifiedCount: number;
    message: string;
  };
  smsWebhook?: TwilioSmsWebhookCheck;
  recentAlerts?: TwilioAlertItem[];
  recentCalls?: TwilioRecentCallItem[];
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
      causes?: string[];
      solutions?: string[];
      originalError?: { message?: string; code?: number | string };
      twilioError?: { code?: number | string; message?: string; description?: string };
    };
    const numericCode = Number(
      obj.code || obj.twilioError?.code || obj.originalError?.code || 0
    );
    const code = numericCode ? `[${numericCode}] ` : '';
    const detail =
      obj.originalError?.message ||
      obj.twilioError?.description ||
      obj.description ||
      obj.message ||
      obj.explanation ||
      fallback;

    if (numericCode === 31401 || numericCode === 31402 || /NotAllowedError|PermissionDenied/i.test(String(detail))) {
      return `${code}Microphone permission was blocked. Allow microphone access in your browser, open https://phonepro.ai.studio directly in a new tab, or use Phone Bridge mode.`;
    }
    if (numericCode === 31201 || numericCode === 31204 || numericCode === 20101) {
      return `${code}${detail} — Verify TWILIO_API_KEY (must start with SK), TWILIO_API_SECRET, TWILIO_ACCOUNT_SID (AC), and TWILIO_TWIML_APP_SID (AP) belong to the same Twilio account.`;
    }
    if (numericCode === 31205) {
      return `${code}Voice token expired. Click dial again to refresh your Twilio session.`;
    }
    if (numericCode === 31404 || numericCode === 31403) {
      return `${code}${detail} — Check your Twilio TwiML App Voice URL (https://phonepro.ai.studio/api/twilio/voice) and verify the destination number is reachable.`;
    }
    if (numericCode === 31005 || numericCode === 53000 || /ConnectionError/i.test(String(obj.message || ''))) {
      return `${code}${detail} — Run "Verify Live Calling" in Settings to inspect Twilio Debugger alerts, confirm your TwiML App URL is https://phonepro.ai.studio/api/twilio/voice, and verify TWILIO_API_KEY starts with SK.`;
    }
    return `${code}${detail}`;
  }

  private async ensureMicrophoneAccess(): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        'Browser microphone API is unavailable in this window. Open https://phonepro.ai.studio directly in Chrome/Safari or use Phone Bridge mode.'
      );
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
    } catch (err) {
      const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: string }).name) : '';
      if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
        throw new Error(
          'Microphone permission is blocked in this browser or preview frame. Allow microphone access, open https://phonepro.ai.studio directly in its own browser tab, or use Phone Bridge mode.'
        );
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        throw new Error(
          'No microphone was detected on this device. Connect a headset/mic or use Phone Bridge mode.'
        );
      }
      throw new Error(
        err instanceof Error
          ? `Unable to access microphone (${err.message}). Try Phone Bridge mode.`
          : 'Unable to access microphone. Try Phone Bridge mode.'
      );
    }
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
        enableImprovedSignalingErrorPrecision: true,
        logLevel: 3,
      });
      device.on('tokenWillExpire', () => {
        void this.fetchToken()
          .then((fresh) => device.updateToken(fresh))
          .catch(() => undefined);
      });
      device.on('error', (err) => {
        const msg = this.formatTwilioError(err, 'Twilio Device error.');
        console.warn('Twilio Device error:', msg, err);
        const code = err && typeof err === 'object' && 'code' in err ? Number(err.code) : 0;
        if (code === 31204 || code === 31205 || code === 31201 || code === 31005 || code === 53000) {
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

    await this.ensureMicrophoneAccess();
    const device = await this.ensureDevice();
    this.disconnect();
    this.activeErrorHandler = params.onError;

    // Never pass reserved "From" parameter in device.connect params (Twilio sets From=client:<identity>)
    const call = await device.connect({
      params: {
        call_id: params.callId,
        To: normalizedTo,
        ...(normalizedFrom ? { CallerId: normalizedFrom } : {}),
      },
    });
    this.activeCall = call;

    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      if (this.activeCall === call) {
        this.activeCall = null;
        this.activeErrorHandler = null;
      }
      params.onDisconnect();
    };

    call.on('ringing', (hasEarlyMedia: boolean) => {
      params.onRinging?.(Boolean(hasEarlyMedia));
    });
    call.on('accept', () => params.onAccept());
    call.on('disconnect', finish);
    call.on('cancel', finish);
    call.on('reject', finish);
    call.on('error', (err) => {
      const msg = this.formatTwilioError(err, 'Twilio call encountered an error.');
      console.warn('Twilio Call error:', msg, err);
      params.onError(msg);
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

  async syncNumberSmsWebhooks(phoneNumberSid?: string): Promise<{
    ok: boolean;
    smsUrl: string;
    updated: Array<{ sid: string; number: string; smsUrl: string; smsMethod: string }>;
    failed: Array<{ sid: string; number: string; detail: string }>;
  }> {
    const headers = await this.fetchAuthHeader();
    const res = await fetch('/api/twilio/sync-number-webhooks', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(phoneNumberSid ? { phoneNumberSid } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Unable to update number SMS webhooks (HTTP ${res.status}).`);
    }
    return data as {
      ok: boolean;
      smsUrl: string;
      updated: Array<{ sid: string; number: string; smsUrl: string; smsMethod: string }>;
      failed: Array<{ sid: string; number: string; detail: string }>;
    };
  }

  async placeTestCall(to: string, from?: string): Promise<{
    ok: boolean;
    callSid: string;
    status: string;
    from: string;
    to: string;
  }> {
    const headers = await this.fetchAuthHeader();
    const res = await fetch('/api/twilio/test-call', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to, from }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Unable to place test call (HTTP ${res.status}).`);
    }
    return data as { ok: boolean; callSid: string; status: string; from: string; to: string };
  }

  async placeBridgeCall(params: {
    to: string;
    agentPhone: string;
    from?: string;
  }): Promise<{
    ok: boolean;
    callSid: string;
    status: string;
    from: string;
    agentPhone: string;
    to: string;
  }> {
    const headers = await this.fetchAuthHeader();
    const res = await fetch('/api/twilio/bridge-call', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Unable to start Phone Bridge call (HTTP ${res.status}).`);
    }
    return data as {
      ok: boolean;
      callSid: string;
      status: string;
      from: string;
      agentPhone: string;
      to: string;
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

  async fetchSmsMessages(limit = 100): Promise<TwilioSmsMessagesResponse> {
    const headers = await this.fetchAuthHeader();
    const bounded = Math.min(Math.max(Math.floor(limit) || 100, 1), 100);
    const res = await fetch(`/api/twilio/sms/messages?limit=${bounded}`, { headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Unable to sync Twilio SMS messages (HTTP ${res.status}).`);
    }
    return {
      configured: Boolean(data.configured),
      mode: data.mode === 'twilio_live' ? 'twilio_live' : 'unconfigured',
      defaultCallerId: typeof data.defaultCallerId === 'string' ? data.defaultCallerId : '',
      messages: Array.isArray(data.messages) ? data.messages : [],
    };
  }

  async sendSmsReply(params: {
    to: string;
    body: string;
    from?: string;
  }): Promise<TwilioSmsReplyResponse> {
    const headers = await this.fetchAuthHeader();
    const res = await fetch('/api/twilio/sms/reply', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Unable to send SMS reply (HTTP ${res.status}).`);
    }
    return data as TwilioSmsReplyResponse;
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
