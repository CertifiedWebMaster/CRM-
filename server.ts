import crypto from 'crypto';
import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import {
  clampLookbackDays,
  getRecentScrapedPermits,
  getScraperStatus,
  requireFirebaseAuth,
  runPermitScrape,
  sanitizeCounties,
  startPermitScraperScheduler,
  updateScraperConfig,
  type CountySourceId,
} from './server/permitScraper.ts';
import {
  fsCreateDoc,
  fsDeleteDoc,
  fsGetDoc,
  fsListCollection,
  fsPatchDoc,
  isMainAdminEmail,
  MAIN_ADMIN_EMAIL,
  PIPELINE_STAGE_TO_STATUS,
  requireActiveAuth,
  requireMainAdmin,
  requireRole,
  requireVerifiedAuth,
  SETTER_ALLOWED_STAGES,
  writeServerAuditLog,
  type RbacRequest,
  type ServerAccountStatus,
  type ServerUserRole,
} from './server/rbac.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

const VALID_OUTCOMES = [
  'interested',
  'appointment',
  'not_interested',
  'voicemail',
  'no_answer',
  'busy',
  'wrong_number',
  'callback',
  'do_not_call',
] as const;

class AiConfigError extends Error {
  status = 503;
  constructor(message: string) {
    super(message);
    this.name = 'AiConfigError';
  }
}

function isGeminiConfigured(): boolean {
  return Boolean((process.env.GEMINI_API_KEY || '').trim());
}

function getAiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new AiConfigError(
      'AI features require GEMINI_API_KEY. Set GEMINI_API_KEY in Settings > Secrets.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function formatAiError(err: unknown, fallback: string): { status: number; message: string; isConfig: boolean } {
  if (err instanceof AiConfigError) {
    return { status: err.status, message: err.message, isConfig: true };
  }
  const raw = err instanceof Error ? err.message : fallback;
  if (/API_KEY_INVALID|PERMISSION_DENIED/i.test(raw)) {
    return {
      status: 403,
      message: 'The configured GEMINI_API_KEY was rejected. Verify it in Settings > Secrets.',
      isConfig: true,
    };
  }
  if (/RESOURCE_EXHAUSTED|\b429\b/i.test(raw)) {
    return {
      status: 429,
      message: 'Gemini quota reached. Check your plan or API key in Settings > Secrets.',
      isConfig: false,
    };
  }
  return { status: 502, message: raw || fallback, isConfig: false };
}

// Simple in-memory geocode cache to avoid redundant Nominatim requests
const geocodeCache = new Map<string, { lat: number; lng: number } | null>();

const TWILIO_DOMAIN_VERIFICATION_ID = '8769c2a1a634c538b5744d106fd4a2b0';
const TWILIO_DOMAIN_VERIFICATION_TOKEN = `twilio-domain-verification=${TWILIO_DOMAIN_VERIFICATION_ID}`;

function normalizeE164(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase().startsWith('client:')) return '';
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (digits.length >= 7 && digits.length <= 15) return `+${digits}`;
  return '';
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getRequestBaseUrl(req: express.Request): string {
  const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '')
    .split(',')[0]
    .trim()
    .replace(/:443$/, '');
  if (host && !/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(host)) {
    const proto = rawProto === 'http' ? 'https' : rawProto || 'https';
    return `${proto}://${host}`;
  }
  const configured = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return host ? `${rawProto || 'http'}://${host}` : '';
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '2mb' }));

  // Twilio Domain Verification root HTML endpoint (works in both dev and production)
  app.get(`/${TWILIO_DOMAIN_VERIFICATION_ID}.html`, (_req, res) => {
    res
      .status(200)
      .set('Content-Type', 'text/html; charset=utf-8')
      .set('Cache-Control', 'no-cache')
      .send(TWILIO_DOMAIN_VERIFICATION_TOKEN);
  });

  // Health / Twilio Voice status endpoint
  app.get('/api/twilio/status', (req, res) => {
    const accountSid = Boolean((process.env.TWILIO_ACCOUNT_SID || '').trim());
    const authToken = Boolean((process.env.TWILIO_AUTH_TOKEN || '').trim());
    const apiKey = Boolean(
      (process.env.TWILIO_API_KEY || '').trim() && (process.env.TWILIO_API_SECRET || '').trim()
    );
    const twimlApp = Boolean((process.env.TWILIO_TWIML_APP_SID || '').trim());
    const callerId = normalizeE164((process.env.TWILIO_CALLER_ID || '').trim()) || (process.env.TWILIO_CALLER_ID || '').trim();
    const liveReady = accountSid && authToken && apiKey && twimlApp && Boolean(callerId);
    const baseUrl = getRequestBaseUrl(req);

    res.json({
      configured: liveReady,
      mode: liveReady ? 'twilio_live' : 'browser_softphone',
      checks: {
        accountSid,
        authToken,
        apiKey,
        twimlApp,
        callerId: Boolean(callerId),
      },
      defaultCallerId: callerId,
      voiceWebhookUrl: `${baseUrl}/api/twilio/voice`,
      statusCallbackUrl: `${baseUrl}/api/twilio/voice/status`,
      smsInboundWebhookUrl: `${baseUrl}/api/twilio/sms/inbound`,
      smsStatusCallbackUrl: `${baseUrl}/api/twilio/sms/status`,
      domainVerificationUrl: `${baseUrl}/${TWILIO_DOMAIN_VERIFICATION_ID}.html`,
      domainVerificationFile: `${TWILIO_DOMAIN_VERIFICATION_ID}.html`,
      domainVerified: true,
    });
  });

  // -------- AUTH & RBAC PROTECTED ENDPOINTS --------

  app.get('/api/auth/me', requireVerifiedAuth, (req: RbacRequest, res) => {
    const caller = req.caller!;
    res.json({
      uid: caller.uid,
      email: caller.email,
      displayName: caller.displayName,
      photoUrl: caller.photoUrl,
      role: caller.role,
      accountStatus: caller.accountStatus,
      suspended: caller.suspended,
      isMainAdmin: caller.isMainAdmin,
      canDeleteStaffAndLeads: caller.isMainAdmin,
      profileExists: caller.profileExists,
    });
  });

  app.get('/api/employees', requireRole('admin', 'manager'), async (req: RbacRequest, res) => {
    try {
      const caller = req.caller!;
      const employees = await fsListCollection(caller.idToken, 'users', 500);
      res.json({ employees });
    } catch (err) {
      const status = Number((err as { status?: number })?.status) || 500;
      res.status(status).json({
        detail: err instanceof Error ? err.message : 'Unable to load employees.',
      });
    }
  });

  app.post(
    '/api/employees/:uid/status',
    requireRole('admin', 'manager'),
    async (req: RbacRequest, res) => {
      try {
        const caller = req.caller!;
        const targetUid = String(req.params.uid || '').trim();
        const nextStatus = req.body?.accountStatus as ServerAccountStatus;
        if (!targetUid || !/^[a-zA-Z0-9_-]{1,128}$/.test(targetUid)) {
          res.status(400).json({ detail: 'Invalid employee ID.' });
          return;
        }
        if (!['active', 'deactivated', 'pending_approval'].includes(nextStatus)) {
          res.status(400).json({ detail: 'Invalid accountStatus value.' });
          return;
        }

        const targetDoc = await fsGetDoc(caller.idToken, `users/${targetUid}`);
        if (!targetDoc) {
          res.status(404).json({ detail: 'Employee not found.' });
          return;
        }
        const targetEmail = String(targetDoc.email || '');
        if (isMainAdminEmail(targetEmail)) {
          await writeServerAuditLog(caller, {
            action: 'blocked_main_admin_modification',
            category: 'security',
            targetType: 'employee',
            targetId: targetUid,
            targetLabel: targetEmail,
            details: `Blocked attempt to set main admin status to ${nextStatus}.`,
          });
          res.status(403).json({
            detail: `The main administrator (${MAIN_ADMIN_EMAIL}) cannot be deactivated or suspended.`,
          });
          return;
        }
        if (caller.role === 'manager' && targetDoc.role === 'admin') {
          res.status(403).json({
            detail: 'Managers cannot modify administrator accounts.',
          });
          return;
        }

        const patch: Record<string, unknown> = {
          accountStatus: nextStatus,
          suspended: nextStatus === 'deactivated',
        };
        if (nextStatus === 'active') {
          patch.approvedBy = caller.uid;
          patch.approvedByName = caller.displayName;
          patch.approvedAt = new Date().toISOString();
        }

        await fsPatchDoc(caller.idToken, `users/${targetUid}`, patch, ['updatedAt']);
        await writeServerAuditLog(caller, {
          action:
            nextStatus === 'active'
              ? 'employee_activated'
              : nextStatus === 'deactivated'
                ? 'employee_deactivated'
                : 'employee_status_pending',
          category: 'employee',
          targetType: 'employee',
          targetId: targetUid,
          targetLabel: `${String(targetDoc.name || targetEmail)} (${targetEmail})`,
          details: `Changed account status to ${nextStatus}.`,
          metadata: { previousStatus: String(targetDoc.accountStatus || 'active'), nextStatus },
        });
        res.json({ ok: true, uid: targetUid, accountStatus: nextStatus });
      } catch (err) {
        const status = Number((err as { status?: number })?.status) || 500;
        res.status(status).json({
          detail: err instanceof Error ? err.message : 'Unable to update employee status.',
        });
      }
    }
  );

  app.patch('/api/employees/:uid/role', requireRole('admin'), async (req: RbacRequest, res) => {
    try {
      const caller = req.caller!;
      const targetUid = String(req.params.uid || '').trim();
      const nextRole = req.body?.role as ServerUserRole;
      const validRoles: ServerUserRole[] = ['admin', 'manager', 'sales_rep', 'appointment_setter'];

      if (!targetUid || !/^[a-zA-Z0-9_-]{1,128}$/.test(targetUid)) {
        res.status(400).json({ detail: 'Invalid employee ID.' });
        return;
      }
      if (!validRoles.includes(nextRole)) {
        res.status(400).json({ detail: 'Invalid employee role.' });
        return;
      }

      const targetDoc = await fsGetDoc(caller.idToken, `users/${targetUid}`);
      if (!targetDoc) {
        res.status(404).json({ detail: 'Employee not found.' });
        return;
      }
      const targetEmail = String(targetDoc.email || '');
      if (isMainAdminEmail(targetEmail) && nextRole !== 'admin') {
        await writeServerAuditLog(caller, {
          action: 'blocked_main_admin_demotion',
          category: 'security',
          targetType: 'employee',
          targetId: targetUid,
          targetLabel: targetEmail,
          details: `Blocked attempt to demote main admin to ${nextRole}.`,
        });
        res.status(403).json({
          detail: `The main administrator (${MAIN_ADMIN_EMAIL}) cannot be demoted.`,
        });
        return;
      }

      await fsPatchDoc(caller.idToken, `users/${targetUid}`, { role: nextRole }, ['updatedAt']);
      await writeServerAuditLog(caller, {
        action: 'employee_role_changed',
        category: 'employee',
        targetType: 'employee',
        targetId: targetUid,
        targetLabel: `${String(targetDoc.name || targetEmail)} (${targetEmail})`,
        details: `Changed role from ${String(targetDoc.role || 'unknown')} to ${nextRole}.`,
        metadata: { previousRole: String(targetDoc.role || ''), nextRole },
      });
      res.json({ ok: true, uid: targetUid, role: nextRole });
    } catch (err) {
      const status = Number((err as { status?: number })?.status) || 500;
      res.status(status).json({
        detail: err instanceof Error ? err.message : 'Unable to update employee role.',
      });
    }
  });

  // CRITICAL SECURITY RULE: ONLY floridaroofconsultants@gmail.com may delete staff accounts
  app.delete('/api/employees/:uid', requireMainAdmin, async (req: RbacRequest, res) => {
    try {
      const caller = req.caller!;
      const targetUid = String(req.params.uid || '').trim();
      if (!targetUid || !/^[a-zA-Z0-9_-]{1,128}$/.test(targetUid)) {
        res.status(400).json({ detail: 'Invalid employee ID.' });
        return;
      }
      if (targetUid === caller.uid) {
        res.status(400).json({ detail: 'You cannot delete your own main administrator account.' });
        return;
      }

      const targetDoc = await fsGetDoc(caller.idToken, `users/${targetUid}`);
      if (!targetDoc) {
        res.status(404).json({ detail: 'Employee not found.' });
        return;
      }
      const targetEmail = String(targetDoc.email || '');
      if (isMainAdminEmail(targetEmail)) {
        res.status(403).json({ detail: 'The main administrator account cannot be deleted.' });
        return;
      }

      await fsDeleteDoc(caller.idToken, `users/${targetUid}`);
      await writeServerAuditLog(caller, {
        action: 'employee_deleted',
        category: 'employee',
        targetType: 'employee',
        targetId: targetUid,
        targetLabel: `${String(targetDoc.name || targetEmail)} (${targetEmail})`,
        details: `Permanently deleted employee account (role: ${String(targetDoc.role || 'unknown')}).`,
      });
      res.json({ ok: true, deletedUid: targetUid });
    } catch (err) {
      const status = Number((err as { status?: number })?.status) || 500;
      res.status(status).json({
        detail: err instanceof Error ? err.message : 'Unable to delete employee.',
      });
    }
  });

  app.get('/api/leads', requireActiveAuth, async (req: RbacRequest, res) => {
    try {
      const caller = req.caller!;
      const allLeads = await fsListCollection(caller.idToken, 'leads', 500);
      const isManager = caller.isMainAdmin || caller.role === 'admin' || caller.role === 'manager';
      const leads = isManager
        ? allLeads
        : allLeads.filter(
            (l) =>
              l.agentId === caller.uid ||
              l.submittedBy === caller.uid ||
              l.setterId === caller.uid
          );
      res.json({ leads });
    } catch (err) {
      const status = Number((err as { status?: number })?.status) || 500;
      res.status(status).json({
        detail: err instanceof Error ? err.message : 'Unable to load leads.',
      });
    }
  });

  app.post('/api/leads/:leadId/stage', requireActiveAuth, async (req: RbacRequest, res) => {
    try {
      const caller = req.caller!;
      const leadId = String(req.params.leadId || '').trim();
      const nextStage = String(req.body?.pipelineStage || '').trim();
      const notes = String(req.body?.notes || '').trim().slice(0, 2000);

      if (!leadId || !/^[a-zA-Z0-9_-]{1,128}$/.test(leadId)) {
        res.status(400).json({ detail: 'Invalid lead ID.' });
        return;
      }
      if (!(nextStage in PIPELINE_STAGE_TO_STATUS)) {
        res.status(400).json({ detail: 'Invalid pipeline stage.' });
        return;
      }
      if (caller.role === 'appointment_setter' && !caller.isMainAdmin && !SETTER_ALLOWED_STAGES.has(nextStage)) {
        await writeServerAuditLog(caller, {
          action: 'blocked_stage_transition',
          category: 'security',
          targetType: 'lead',
          targetId: leadId,
          targetLabel: leadId,
          details: `Appointment setter attempted restricted pipeline stage "${nextStage}".`,
        });
        res.status(403).json({
          detail: 'Appointment setters can only update leads through appointment-setting stages or Lost / Not Interested.',
        });
        return;
      }

      const lead = await fsGetDoc(caller.idToken, `leads/${leadId}`);
      if (!lead) {
        res.status(404).json({ detail: 'Lead not found.' });
        return;
      }

      const previousStage = String(lead.pipelineStage || lead.status || 'new_lead');
      const previousStatus = String(lead.status || 'new');
      const nextStatus = PIPELINE_STAGE_TO_STATUS[nextStage];

      await fsPatchDoc(
        caller.idToken,
        `leads/${leadId}`,
        { pipelineStage: nextStage, status: nextStatus },
        ['updatedAt']
      );

      await fsCreateDoc(
        caller.idToken,
        `leads/${leadId}/stageHistory`,
        {
          leadId,
          previousStage,
          newStage: nextStage,
          previousStatus,
          newStatus: nextStatus,
          changedBy: caller.uid,
          changedByName: caller.displayName,
          changedByRole: caller.role,
          notes,
        },
        ['createdAt']
      );

      await writeServerAuditLog(caller, {
        action: 'lead_stage_changed',
        category: 'lead',
        targetType: 'lead',
        targetId: leadId,
        targetLabel: String(lead.name || leadId),
        details: `Pipeline stage changed from ${previousStage} to ${nextStage}.`,
      });

      res.json({ ok: true, leadId, pipelineStage: nextStage, status: nextStatus });
    } catch (err) {
      const status = Number((err as { status?: number })?.status) || 500;
      res.status(status).json({
        detail: err instanceof Error ? err.message : 'Unable to update lead stage.',
      });
    }
  });

  // CRITICAL SECURITY RULE: ONLY floridaroofconsultants@gmail.com may delete leads
  app.delete('/api/leads/:leadId', requireMainAdmin, async (req: RbacRequest, res) => {
    try {
      const caller = req.caller!;
      const leadId = String(req.params.leadId || '').trim();
      if (!leadId || !/^[a-zA-Z0-9_-]{1,128}$/.test(leadId)) {
        res.status(400).json({ detail: 'Invalid lead ID.' });
        return;
      }

      const lead = await fsGetDoc(caller.idToken, `leads/${leadId}`);
      if (!lead) {
        res.status(404).json({ detail: 'Lead not found.' });
        return;
      }

      await fsDeleteDoc(caller.idToken, `leads/${leadId}`);
      await writeServerAuditLog(caller, {
        action: 'lead_deleted',
        category: 'lead',
        targetType: 'lead',
        targetId: leadId,
        targetLabel: String(lead.name || leadId),
        details: `Permanently deleted lead record (${String(lead.address || lead.phone || leadId)}).`,
      });
      res.json({ ok: true, deletedLeadId: leadId });
    } catch (err) {
      const status = Number((err as { status?: number })?.status) || 500;
      res.status(status).json({
        detail: err instanceof Error ? err.message : 'Unable to delete lead.',
      });
    }
  });

  app.get(
    '/api/financial/adjustments',
    requireRole('admin', 'manager'),
    async (req: RbacRequest, res) => {
      try {
        const caller = req.caller!;
        const adjustments = await fsListCollection(caller.idToken, 'financialAdjustments', 300);
        res.json({ adjustments });
      } catch (err) {
        const status = Number((err as { status?: number })?.status) || 500;
        res.status(status).json({
          detail: err instanceof Error ? err.message : 'Unable to load financial adjustments.',
        });
      }
    }
  );

  app.post(
    '/api/financial/adjust',
    requireRole('admin', 'manager'),
    async (req: RbacRequest, res) => {
      try {
        const caller = req.caller!;
        const { targetType, targetId, targetLabel, field, originalValue, newValue, reason } =
          req.body || {};
        const validTypes = ['job', 'estimate', 'revenue_total', 'commission', 'company_report'];
        if (!validTypes.includes(targetType)) {
          res.status(400).json({ detail: 'Invalid targetType.' });
          return;
        }
        const cleanReason = String(reason || '').trim().slice(0, 1000);
        if (cleanReason.length < 3) {
          res.status(400).json({ detail: 'Provide a clear reason (at least 3 characters) for financial adjustments.' });
          return;
        }
        const origNum = Number(originalValue);
        const newNum = Number(newValue);
        if (!Number.isFinite(origNum) || !Number.isFinite(newNum)) {
          res.status(400).json({ detail: 'Original and new values must be valid numbers.' });
          return;
        }
        const cleanField = String(field || '').trim().slice(0, 80);
        const cleanTargetId = String(targetId || 'company').trim().slice(0, 128);
        const cleanLabel = String(targetLabel || cleanTargetId).trim().slice(0, 180);

        // Apply update to live target record when targeting a job or estimate
        if (targetType === 'job' && /^[a-zA-Z0-9_-]{1,128}$/.test(cleanTargetId)) {
          const allowedJobFields = ['jobValue', 'commissionRate', 'commissionAmount'];
          if (!allowedJobFields.includes(cleanField)) {
            res.status(400).json({ detail: `Field "${cleanField}" cannot be adjusted on jobs.` });
            return;
          }
          await fsPatchDoc(caller.idToken, `jobs/${cleanTargetId}`, { [cleanField]: newNum }, [
            'updatedAt',
          ]);
        } else if (targetType === 'estimate' && /^[a-zA-Z0-9_-]{1,128}$/.test(cleanTargetId)) {
          const allowedEstFields = ['subtotal', 'taxRate', 'total', 'depositAmount'];
          if (!allowedEstFields.includes(cleanField)) {
            res.status(400).json({ detail: `Field "${cleanField}" cannot be adjusted on estimates.` });
            return;
          }
          await fsPatchDoc(caller.idToken, `estimates/${cleanTargetId}`, { [cleanField]: newNum }, [
            'updatedAt',
          ]);
        }

        const adjustmentId = await fsCreateDoc(
          caller.idToken,
          'financialAdjustments',
          {
            targetType,
            targetId: cleanTargetId,
            targetLabel: cleanLabel,
            field: cleanField,
            originalValue: origNum,
            newValue: newNum,
            reason: cleanReason,
            adjustedBy: caller.uid,
            adjustedByName: caller.displayName,
            adjustedByRole: caller.isMainAdmin || caller.role === 'admin' ? 'admin' : 'manager',
          },
          ['createdAt']
        );

        await writeServerAuditLog(caller, {
          action: 'financial_adjustment',
          category: 'financial',
          targetType,
          targetId: cleanTargetId,
          targetLabel: cleanLabel,
          details: `Adjusted ${cleanField} from ${origNum} to ${newNum}. Reason: ${cleanReason}`,
          metadata: { originalValue: origNum, newValue: newNum, field: cleanField },
        });

        res.json({ ok: true, id: adjustmentId });
      } catch (err) {
        const status = Number((err as { status?: number })?.status) || 500;
        res.status(status).json({
          detail: err instanceof Error ? err.message : 'Unable to record financial adjustment.',
        });
      }
    }
  );

  app.get('/api/audit-logs', requireRole('admin'), async (req: RbacRequest, res) => {
    try {
      const caller = req.caller!;
      const logs = await fsListCollection(caller.idToken, 'auditLogs', 500);
      res.json({ logs });
    } catch (err) {
      const status = Number((err as { status?: number })?.status) || 500;
      res.status(status).json({
        detail: err instanceof Error ? err.message : 'Unable to load audit logs.',
      });
    }
  });

  const TWILIO_ACCOUNT_SID_RE = /^AC[a-f0-9]{32}$/i;
  const TWILIO_API_KEY_RE = /^SK[a-f0-9]{32}$/i;
  const TWILIO_TWIML_APP_SID_RE = /^AP[a-f0-9]{32}$/i;

  // Authenticated Twilio Voice AccessToken (HS256 JWT matching Twilio's AccessToken spec)
  app.get('/api/twilio/token', requireActiveAuth, (req: RbacRequest, res) => {
    const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const apiKey = (process.env.TWILIO_API_KEY || '').trim();
    const apiSecret = (process.env.TWILIO_API_SECRET || '').trim();
    const twimlAppSid = (process.env.TWILIO_TWIML_APP_SID || '').trim();

    if (!accountSid || !apiKey || !apiSecret || !twimlAppSid) {
      res.status(503).json({
        configured: false,
        mode: 'browser_softphone',
        detail: 'Live Twilio Voice credentials are not configured. Using built-in browser softphone.',
      });
      return;
    }

    if (!TWILIO_ACCOUNT_SID_RE.test(accountSid)) {
      res.status(503).json({
        configured: false,
        mode: 'browser_softphone',
        detail: 'TWILIO_ACCOUNT_SID is invalid — it must be a 34-character SID starting with AC.',
      });
      return;
    }

    if (!TWILIO_API_KEY_RE.test(apiKey)) {
      res.status(503).json({
        configured: false,
        mode: 'browser_softphone',
        detail:
          'TWILIO_API_KEY must be a Twilio REST API Key SID starting with SK (not your Account SID AC...). Create an API Key in Twilio Console -> Account -> API keys & tokens.',
      });
      return;
    }

    if (!TWILIO_TWIML_APP_SID_RE.test(twimlAppSid)) {
      res.status(503).json({
        configured: false,
        mode: 'browser_softphone',
        detail: 'TWILIO_TWIML_APP_SID is invalid — it must be a 34-character TwiML App SID starting with AP.',
      });
      return;
    }

    const rawIdentity = (req.caller?.uid || 'agent').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'agent';
    const now = Math.floor(Date.now() / 1000);
    const exp = now + 3600;

    const b64url = (input: string | Buffer) =>
      Buffer.from(input)
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');

    const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'HS256', cty: 'twilio-fpa;v=1' }));
    const payload = b64url(
      JSON.stringify({
        jti: `${apiKey}-${now}-${crypto.randomBytes(4).toString('hex')}`,
        iss: apiKey,
        sub: accountSid,
        iat: now,
        nbf: now - 30,
        exp,
        grants: {
          identity: rawIdentity,
          voice: {
            outgoing: { application_sid: twimlAppSid },
          },
        },
      })
    );
    const signature = b64url(
      crypto.createHmac('sha256', apiSecret).update(`${header}.${payload}`).digest()
    );

    res.json({
      configured: true,
      mode: 'twilio_live',
      identity: rawIdentity,
      expiresAt: new Date(exp * 1000).toISOString(),
      token: `${header}.${payload}.${signature}`,
    });
  });

  type VerifiedCallerIdItem = { number: string; label: string; source: 'incoming' | 'verified' };
  let verifiedCallerIdsCache: {
    expiresAt: number;
    numbers: VerifiedCallerIdItem[];
    defaultCallerId: string;
  } | null = null;

  const getVerifiedTwilioCallerIds = async (
    forceRefresh = false
  ): Promise<{
    configured: boolean;
    defaultCallerId: string;
    numbers: VerifiedCallerIdItem[];
    incOk: boolean;
    verOk: boolean;
    errorMessage?: string;
  }> => {
    const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    const defaultCallerId =
      normalizeE164((process.env.TWILIO_CALLER_ID || '').trim()) ||
      (process.env.TWILIO_CALLER_ID || '').trim();

    if (!accountSid || !authToken) {
      return { configured: false, defaultCallerId, numbers: [], incOk: false, verOk: false };
    }

    if (!forceRefresh && verifiedCallerIdsCache && verifiedCallerIdsCache.expiresAt > Date.now()) {
      return {
        configured: true,
        defaultCallerId: verifiedCallerIdsCache.defaultCallerId,
        numbers: verifiedCallerIdsCache.numbers,
        incOk: true,
        verOk: true,
      };
    }

    try {
      const authHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
      const base = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
      const [incRes, verRes] = await Promise.all([
        fetch(`${base}/IncomingPhoneNumbers.json?PageSize=30`, {
          headers: { Authorization: authHeader },
          signal: AbortSignal.timeout(8000),
        }),
        fetch(`${base}/OutgoingCallerIds.json?PageSize=30`, {
          headers: { Authorization: authHeader },
          signal: AbortSignal.timeout(8000),
        }),
      ]);

      const numbers: VerifiedCallerIdItem[] = [];
      const seen = new Set<string>();
      const pushNum = (num: unknown, label: unknown, source: 'incoming' | 'verified') => {
        const norm = typeof num === 'string' ? normalizeE164(num) || num.trim() : '';
        if (!norm || seen.has(norm)) return;
        seen.add(norm);
        numbers.push({
          number: norm,
          label: typeof label === 'string' && label.trim() ? label.trim() : norm,
          source,
        });
      };

      if (incRes.ok) {
        const inc = (await incRes.json()) as {
          incoming_phone_numbers?: Array<{ phone_number?: string; friendly_name?: string }>;
        };
        (inc.incoming_phone_numbers || []).forEach((n) => pushNum(n.phone_number, n.friendly_name, 'incoming'));
      }
      if (verRes.ok) {
        const ver = (await verRes.json()) as {
          outgoing_caller_ids?: Array<{ phone_number?: string; friendly_name?: string }>;
        };
        (ver.outgoing_caller_ids || []).forEach((n) => pushNum(n.phone_number, n.friendly_name, 'verified'));
      }

      const resolvedDefault = defaultCallerId || numbers[0]?.number || '';
      if (incRes.ok || verRes.ok) {
        verifiedCallerIdsCache = {
          expiresAt: Date.now() + 60_000,
          numbers,
          defaultCallerId: resolvedDefault,
        };
      }

      return {
        configured: true,
        defaultCallerId: resolvedDefault,
        numbers,
        incOk: incRes.ok,
        verOk: verRes.ok,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('Twilio caller-ids lookup error:', msg);
      return {
        configured: true,
        defaultCallerId,
        numbers: verifiedCallerIdsCache?.numbers || [],
        incOk: false,
        verOk: false,
        errorMessage: 'Unable to reach Twilio REST API for caller IDs.',
      };
    }
  };

  // Authenticated Twilio Caller IDs listing (reads real Twilio incoming + verified numbers when configured)
  app.get('/api/twilio/caller-ids', requireActiveAuth, async (_req, res) => {
    const result = await getVerifiedTwilioCallerIds();
    if (!result.configured) {
      res.json({
        configured: false,
        default: result.defaultCallerId,
        numbers: [],
      });
      return;
    }
    if (result.errorMessage && result.numbers.length === 0) {
      res.status(502).json({
        configured: true,
        default: result.defaultCallerId,
        numbers: [],
        detail: result.errorMessage,
      });
      return;
    }
    res.json({
      configured: true,
      default: result.defaultCallerId,
      numbers: result.numbers,
    });
  });

  // Live Twilio outbound calling configuration verification (admins & managers only; never returns secrets)
  app.get('/api/twilio/verify-setup', requireRole('admin', 'manager'), async (req, res) => {
    const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    const apiKey = (process.env.TWILIO_API_KEY || '').trim();
    const apiSecret = (process.env.TWILIO_API_SECRET || '').trim();
    const twimlAppSid = (process.env.TWILIO_TWIML_APP_SID || '').trim();
    const envCallerId = normalizeE164((process.env.TWILIO_CALLER_ID || '').trim());
    const expectedVoiceUrl = `${getRequestBaseUrl(req)}/api/twilio/voice`;
    const expectedSmsUrl = `${getRequestBaseUrl(req)}/api/twilio/sms/inbound`;

    const result: {
      ok: boolean;
      expectedVoiceUrl: string;
      expectedSmsUrl: string;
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
      smsWebhook: {
        ok: boolean;
        number: string;
        smsUrl?: string;
        smsMethod?: string;
        smsFallbackUrl?: string;
        smsFallbackMethod?: string;
        matchesCurrentHost: boolean;
        message: string;
        numbers?: Array<{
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
        }>;
      };
      recentAlerts: Array<{
        errorCode: string;
        logLevel: string;
        alertText: string;
        requestUrl: string;
        dateGenerated: string;
      }>;
      recentCalls: Array<{
        sid: string;
        to: string;
        from: string;
        status: string;
        direction: string;
        duration: string;
        startTime: string;
      }>;
    } = {
      ok: false,
      expectedVoiceUrl,
      expectedSmsUrl,
      account: { ok: false, message: 'TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN is missing.' },
      apiKey: { ok: false, message: 'TWILIO_API_KEY or TWILIO_API_SECRET is missing.' },
      twimlApp: {
        ok: false,
        matchesCurrentHost: false,
        message: 'TWILIO_TWIML_APP_SID is missing.',
      },
      callerId: {
        ok: false,
        number: envCallerId,
        verifiedCount: 0,
        message: 'TWILIO_CALLER_ID is missing or invalid.',
      },
      smsWebhook: {
        ok: false,
        number: envCallerId,
        matchesCurrentHost: false,
        message: 'SMS inbound webhook has not been checked yet.',
      },
      recentAlerts: [],
      recentCalls: [],
    };

    if (!accountSid || !authToken) {
      res.json(result);
      return;
    }

    if (!TWILIO_ACCOUNT_SID_RE.test(accountSid)) {
      result.account = {
        ok: false,
        message: 'TWILIO_ACCOUNT_SID format is invalid (must start with AC followed by 32 hex chars).',
      };
      res.json(result);
      return;
    }

    const base = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
    const basicHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;

    try {
      const acctRes = await fetch(`${base}.json`, {
        headers: { Authorization: basicHeader },
        signal: AbortSignal.timeout(8000),
      });
      const acctBody = (await acctRes.json().catch(() => ({}))) as {
        status?: string;
        type?: string;
        message?: string;
      };
      if (acctRes.ok) {
        const active = acctBody.status === 'active';
        result.account = {
          ok: active,
          status: acctBody.status,
          type: acctBody.type,
          message: active
            ? `Account active (${acctBody.type || 'standard'}).`
            : `Account status is "${acctBody.status || 'unknown'}".`,
        };
      } else {
        result.account = {
          ok: false,
          message: acctBody.message || `Account auth failed (HTTP ${acctRes.status}).`,
        };
      }
    } catch {
      result.account = { ok: false, message: 'Could not reach Twilio API to verify account.' };
    }

    if (apiKey && apiSecret) {
      if (!TWILIO_API_KEY_RE.test(apiKey)) {
        result.apiKey = {
          ok: false,
          message:
            'TWILIO_API_KEY must start with SK (a REST API Key SID), not AC. Generate one in Twilio Console -> Account -> API keys & tokens.',
        };
      } else {
        try {
          const keyHeader = `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString('base64')}`;
          const keyRes = await fetch(`${base}.json`, {
            headers: { Authorization: keyHeader },
            signal: AbortSignal.timeout(8000),
          });
          const keyBody = (await keyRes.json().catch(() => ({}))) as { message?: string };
          result.apiKey = keyRes.ok
            ? { ok: true, message: 'API Key (SK...) & Secret authenticated cleanly against this account.' }
            : {
                ok: false,
                message: keyBody.message || `API Key auth failed (HTTP ${keyRes.status}). Confirm TWILIO_API_KEY and TWILIO_API_SECRET belong to this account.`,
              };
        } catch {
          result.apiKey = { ok: false, message: 'Could not verify Twilio API Key.' };
        }
      }
    }

    if (twimlAppSid) {
      if (!TWILIO_TWIML_APP_SID_RE.test(twimlAppSid)) {
        result.twimlApp = {
          ok: false,
          matchesCurrentHost: false,
          message: 'TWILIO_TWIML_APP_SID must start with AP followed by 32 hex chars.',
        };
      } else {
        try {
          const appRes = await fetch(
            `${base}/Applications/${encodeURIComponent(twimlAppSid)}.json`,
            {
              headers: { Authorization: basicHeader },
              signal: AbortSignal.timeout(8000),
            }
          );
          const appBody = (await appRes.json().catch(() => ({}))) as {
            friendly_name?: string;
            voice_url?: string;
            voice_method?: string;
            voice_fallback_url?: string;
            status_callback?: string;
            status_callback_method?: string;
            message?: string;
          };
          if (appRes.ok) {
            const voiceUrl = String(appBody.voice_url || '').trim();
            const voiceMethod = String(appBody.voice_method || 'POST').toUpperCase();
            const statusCb = String(appBody.status_callback || '').trim();
            const hasPath = /\/api\/twilio\/voice\/?$/i.test(voiceUrl);
            const isPrivatePreviewUrl = /https?:\/\/ais-(dev|pre)-/i.test(voiceUrl);
            const statusCbWrong =
              Boolean(statusCb) &&
              (/\/api\/twilio\/voice\/?$/i.test(statusCb) || /https?:\/\/ais-(dev|pre)-/i.test(statusCb));
            const matchesHost =
              Boolean(voiceUrl) &&
              voiceUrl.replace(/\/+$/, '').toLowerCase() ===
                expectedVoiceUrl.replace(/\/+$/, '').toLowerCase();
            result.twimlApp = {
              ok: Boolean(voiceUrl) && hasPath && !isPrivatePreviewUrl && !statusCbWrong,
              friendlyName: appBody.friendly_name,
              voiceUrl,
              voiceMethod,
              statusCallbackUrl: statusCb,
              matchesCurrentHost: matchesHost,
              message: !voiceUrl
                ? 'TwiML App Voice URL is empty. Click Auto-Fix TwiML App URLs to set https://phonepro.ai.studio/api/twilio/voice.'
                : isPrivatePreviewUrl
                  ? `TwiML App points to a private preview URL (${voiceUrl}) that redirects Twilio to login (302). Click Auto-Fix TwiML App URLs.`
                  : !hasPath
                    ? `TwiML App Voice URL (${voiceUrl}) does not end with /api/twilio/voice.`
                    : statusCbWrong
                      ? `Status callback URL (${statusCb}) should be ${voiceUrl.replace(/\/+$/, '')}/status (not /api/twilio/voice). Click Auto-Fix TwiML App URLs.`
                      : matchesHost
                        ? `TwiML App points to this host (${voiceMethod}).`
                        : `TwiML App points to ${voiceUrl} (${voiceMethod}) — verify this matches your published domain.`,
            };
          } else {
            result.twimlApp = {
              ok: false,
              matchesCurrentHost: false,
              message: appBody.message || `TwiML App lookup failed (HTTP ${appRes.status}).`,
            };
          }
        } catch {
          result.twimlApp = {
            ok: false,
            matchesCurrentHost: false,
            message: 'Could not verify TwiML App configuration.',
          };
        }
      }
    }

    const [callerCheck, incomingNumsRes, alertsRes, callsRes] = await Promise.all([
      getVerifiedTwilioCallerIds(true),
      fetch(`${base}/IncomingPhoneNumbers.json?PageSize=30`, {
        headers: { Authorization: basicHeader },
        signal: AbortSignal.timeout(6000),
      }).catch(() => null),
      fetch('https://monitor.twilio.com/v1/Alerts?PageSize=5', {
        headers: { Authorization: basicHeader },
        signal: AbortSignal.timeout(6000),
      }).catch(() => null),
      fetch(`${base}/Calls.json?PageSize=5`, {
        headers: { Authorization: basicHeader },
        signal: AbortSignal.timeout(6000),
      }).catch(() => null),
    ]);

    const verifiedSet = new Set(callerCheck.numbers.map((n) => n.number));
    const callerMatched = Boolean(envCallerId && verifiedSet.has(envCallerId));
    result.callerId = {
      ok: callerMatched,
      number: envCallerId || callerCheck.defaultCallerId,
      verifiedCount: callerCheck.numbers.length,
      message: !envCallerId
        ? callerCheck.numbers.length > 0
          ? `TWILIO_CALLER_ID is unset; ${callerCheck.numbers.length} verified number(s) found.`
          : 'TWILIO_CALLER_ID is unset and no verified Twilio numbers were found.'
        : callerMatched
          ? `${envCallerId} is verified on your Twilio account.`
          : `${envCallerId} was not found among ${callerCheck.numbers.length} verified Twilio number(s).`,
    };

    if (incomingNumsRes && incomingNumsRes.ok) {
      const incJson = (await incomingNumsRes.json().catch(() => ({}))) as {
        incoming_phone_numbers?: Array<{
          sid?: string;
          phone_number?: string;
          sms_url?: string;
          sms_method?: string;
          sms_fallback_url?: string;
          sms_fallback_method?: string;
        }>;
      };
      const incList = incJson.incoming_phone_numbers || [];

      if (incList.length === 0) {
        result.smsWebhook = {
          ok: false,
          number: envCallerId,
          matchesCurrentHost: false,
          message: 'No incoming Twilio phone number was found on this account.',
          numbers: [],
        };
      } else {
        // Also check Messaging Services to detect if any number is overridden by a Messaging Service
        const serviceByPhoneSid = new Map<string, { sid: string; name: string; useNumberWebhook: boolean }>();
        try {
          const svcRes = await fetch('https://messaging.twilio.com/v1/Services?PageSize=20', {
            headers: { Authorization: basicHeader },
            signal: AbortSignal.timeout(5000),
          });
          if (svcRes.ok) {
            const svcJson = (await svcRes.json().catch(() => ({}))) as {
              services?: Array<{
                sid?: string;
                friendly_name?: string;
                use_inbound_webhook_on_number?: boolean;
              }>;
            };
            const services = (svcJson.services || []).slice(0, 10);
            await Promise.all(
              services.map(async (svc) => {
                if (!svc.sid) return;
                const pnRes = await fetch(
                  `https://messaging.twilio.com/v1/Services/${encodeURIComponent(svc.sid)}/PhoneNumbers?PageSize=50`,
                  {
                    headers: { Authorization: basicHeader },
                    signal: AbortSignal.timeout(5000),
                  }
                ).catch(() => null);
                if (!pnRes || !pnRes.ok) return;
                const pnJson = (await pnRes.json().catch(() => ({}))) as {
                  phone_numbers?: Array<{ sid?: string }>;
                };
                for (const pn of pnJson.phone_numbers || []) {
                  if (pn.sid) {
                    serviceByPhoneSid.set(pn.sid, {
                      sid: svc.sid,
                      name: String(svc.friendly_name || svc.sid),
                      useNumberWebhook: Boolean(svc.use_inbound_webhook_on_number),
                    });
                  }
                }
              })
            );
          }
        } catch {
          // Non-fatal: still report number-level SMS webhook checks
        }

        const checkedNumbers = incList.map((n) => {
          const sid = String(n.sid || '');
          const phoneNum = normalizeE164(n.phone_number || '') || String(n.phone_number || '');
          const smsUrl = String(n.sms_url || '').trim();
          const smsMethod = String(n.sms_method || 'POST').toUpperCase();
          const smsFallbackUrl = String(n.sms_fallback_url || '').trim();
          const smsFallbackMethod = String(n.sms_fallback_method || 'POST').toUpperCase();
          const hasPath = /\/api\/twilio\/sms\/inbound\/?$/i.test(smsUrl);
          const isPrivatePreviewUrl = /https?:\/\/ais-(dev|pre)-/i.test(smsUrl);
          const fallbackWrong =
            Boolean(smsFallbackUrl) &&
            (/\/api\/twilio\/voice\/?$/i.test(smsFallbackUrl) ||
              /https?:\/\/ais-(dev|pre)-/i.test(smsFallbackUrl) ||
              smsFallbackMethod !== 'POST');
          const svc = sid ? serviceByPhoneSid.get(sid) : undefined;
          const messagingServiceOverride = Boolean(svc && !svc.useNumberWebhook);

          const issues: string[] = [];
          if (!smsUrl) {
            issues.push('Primary SMS Webhook URL is empty');
          } else if (isPrivatePreviewUrl) {
            issues.push('Primary SMS URL points to a private ais-dev/ais-pre preview URL (not reachable by Twilio)');
          } else if (!hasPath) {
            issues.push(`Primary SMS URL (${smsUrl}) does not end with /api/twilio/sms/inbound`);
          } else if (smsMethod !== 'POST') {
            issues.push(`Primary SMS method is ${smsMethod} (must be POST)`);
          }
          if (fallbackWrong) {
            issues.push(
              `Backup/Fallback URL (${smsFallbackUrl}, ${smsFallbackMethod}) should be blank`
            );
          }
          if (messagingServiceOverride && svc) {
            issues.push(
              `Bound to Messaging Service "${svc.name}" which overrides this number's webhook (enable "Defer to sender's webhook" or remove from service in Twilio Console)`
            );
          }

          return {
            sid,
            number: phoneNum,
            smsUrl,
            smsMethod,
            smsFallbackUrl,
            smsFallbackMethod,
            messagingServiceSid: svc?.sid || '',
            messagingServiceOverride,
            ok: issues.length === 0,
            issue: issues.join('; '),
          };
        });

        const failing = checkedNumbers.find((c) => !c.ok);
        const primary =
          failing ||
          (envCallerId && checkedNumbers.find((c) => c.number === envCallerId)) ||
          checkedNumbers[0];
        const matchesHost =
          Boolean(primary.smsUrl) &&
          primary.smsUrl.replace(/\/+$/, '').toLowerCase() ===
            expectedSmsUrl.replace(/\/+$/, '').toLowerCase();

        result.smsWebhook = {
          ok: checkedNumbers.every((c) => c.ok),
          number: primary.number,
          smsUrl: primary.smsUrl,
          smsMethod: primary.smsMethod,
          smsFallbackUrl: primary.smsFallbackUrl,
          smsFallbackMethod: primary.smsFallbackMethod,
          matchesCurrentHost: matchesHost,
          numbers: checkedNumbers,
          message: failing
            ? `${failing.number}: ${failing.issue}. Click Auto-Fix Number SMS Webhooks.`
            : checkedNumbers.length === 1
              ? `${primary.number} inbound SMS webhook points to ${primary.smsUrl} (POST) with no bad fallback.`
              : `All ${checkedNumbers.length} Twilio numbers have valid inbound SMS webhooks (POST).`,
        };
      }
    } else {
      result.smsWebhook = {
        ok: false,
        number: envCallerId || callerCheck.defaultCallerId,
        matchesCurrentHost: false,
        message: 'Could not read Twilio Incoming Phone Numbers to check the SMS webhook URL.',
      };
    }

    if (alertsRes && alertsRes.ok) {
      const alertsJson = (await alertsRes.json().catch(() => ({}))) as {
        alerts?: Array<{
          error_code?: string;
          log_level?: string;
          alert_text?: string;
          request_url?: string;
          date_generated?: string;
        }>;
      };
      result.recentAlerts = (alertsJson.alerts || []).slice(0, 5).map((a) => ({
        errorCode: String(a.error_code || ''),
        logLevel: String(a.log_level || 'error'),
        alertText: String(a.alert_text || '').replace(/token=[^&\s]+/gi, 'token=[redacted]').slice(0, 260),
        requestUrl: String(a.request_url || '').split('?')[0].slice(0, 180),
        dateGenerated: String(a.date_generated || ''),
      }));
    }

    if (callsRes && callsRes.ok) {
      const callsJson = (await callsRes.json().catch(() => ({}))) as {
        calls?: Array<{
          sid?: string;
          to?: string;
          from?: string;
          status?: string;
          direction?: string;
          duration?: string;
          start_time?: string;
        }>;
      };
      result.recentCalls = (callsJson.calls || []).slice(0, 5).map((c) => ({
        sid: String(c.sid || ''),
        to: String(c.to || ''),
        from: String(c.from || ''),
        status: String(c.status || ''),
        direction: String(c.direction || ''),
        duration: String(c.duration || '0'),
        startTime: String(c.start_time || ''),
      }));
    }

    result.ok =
      result.account.ok && result.apiKey.ok && result.twimlApp.ok && result.callerId.ok;
    res.json(result);
  });

  // One-click admin sync to update the configured TwiML App's Voice, Fallback, and Status Callback URLs
  app.post('/api/twilio/sync-twiml-app', requireRole('admin'), async (req, res) => {
    const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    const twimlAppSid = (process.env.TWILIO_TWIML_APP_SID || '').trim();

    if (!accountSid || !authToken || !twimlAppSid) {
      res.status(503).json({
        detail: 'TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_TWIML_APP_SID must be configured.',
      });
      return;
    }

    const reqBase = getRequestBaseUrl(req);
    const safePublicBase =
      reqBase && !/https?:\/\/ais-(dev|pre)-/i.test(reqBase) && !/localhost|127\.0\.0\.1/i.test(reqBase)
        ? reqBase
        : 'https://phonepro.ai.studio';
    const voiceUrl = `${safePublicBase}/api/twilio/voice`;
    const statusCallbackUrl = `${safePublicBase}/api/twilio/voice/status`;

    try {
      const basicHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
      const form = new URLSearchParams({
        VoiceUrl: voiceUrl,
        VoiceMethod: 'POST',
        VoiceFallbackUrl: '',
        StatusCallback: statusCallbackUrl,
        StatusCallbackMethod: 'POST',
      });
      const updateRes = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Applications/${encodeURIComponent(twimlAppSid)}.json`,
        {
          method: 'POST',
          headers: {
            Authorization: basicHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
          signal: AbortSignal.timeout(8000),
        }
      );
      const data = (await updateRes.json().catch(() => ({}))) as {
        friendly_name?: string;
        voice_url?: string;
        status_callback?: string;
        message?: string;
      };
      if (!updateRes.ok) {
        res.status(502).json({
          detail: data.message || `Twilio rejected TwiML App update (HTTP ${updateRes.status}).`,
        });
        return;
      }
      res.json({
        ok: true,
        friendlyName: data.friendly_name || twimlAppSid,
        voiceUrl: data.voice_url || voiceUrl,
        statusCallbackUrl: data.status_callback || statusCallbackUrl,
      });
    } catch (err) {
      res.status(502).json({
        detail: err instanceof Error ? err.message : 'Unable to reach Twilio API.',
      });
    }
  });

  // One-click admin sync to fix inbound SMS webhook & clear bad fallback URL on Twilio incoming phone number(s)
  app.post('/api/twilio/sync-number-webhooks', requireRole('admin'), async (req, res) => {
    const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();

    if (!accountSid || !authToken || !TWILIO_ACCOUNT_SID_RE.test(accountSid)) {
      res.status(503).json({
        detail: 'TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must be configured.',
      });
      return;
    }

    const reqBase = getRequestBaseUrl(req);
    const safePublicBase =
      reqBase && !/https?:\/\/ais-(dev|pre)-/i.test(reqBase) && !/localhost|127\.0\.0\.1/i.test(reqBase)
        ? reqBase
        : 'https://phonepro.ai.studio';
    const smsUrl = `${safePublicBase}/api/twilio/sms/inbound`;
    const requestedSid = String((req.body as { phoneNumberSid?: string })?.phoneNumberSid || '').trim();
    if (requestedSid && !/^PN[a-fA-F0-9]{32}$/.test(requestedSid)) {
      res.status(400).json({ detail: 'Invalid Twilio Phone Number SID format (expected PN...).' });
      return;
    }

    const basicHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
    const base = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;

    try {
      let targetSids: Array<{ sid: string; number: string }> = [];
      if (requestedSid) {
        targetSids = [{ sid: requestedSid, number: requestedSid }];
      } else {
        const listRes = await fetch(`${base}/IncomingPhoneNumbers.json?PageSize=30`, {
          headers: { Authorization: basicHeader },
          signal: AbortSignal.timeout(8000),
        });
        const listJson = (await listRes.json().catch(() => ({}))) as {
          message?: string;
          incoming_phone_numbers?: Array<{ sid?: string; phone_number?: string }>;
        };
        if (!listRes.ok) {
          res.status(502).json({
            detail: listJson.message || `Unable to list Twilio phone numbers (HTTP ${listRes.status}).`,
          });
          return;
        }
        targetSids = (listJson.incoming_phone_numbers || [])
          .filter((n) => typeof n.sid === 'string' && /^PN[a-fA-F0-9]{32}$/.test(n.sid))
          .map((n) => ({
            sid: String(n.sid),
            number: normalizeE164(n.phone_number || '') || String(n.phone_number || n.sid),
          }));
      }

      if (targetSids.length === 0) {
        res.status(404).json({ detail: 'No incoming Twilio phone numbers found on this account.' });
        return;
      }

      const form = new URLSearchParams({
        SmsUrl: smsUrl,
        SmsMethod: 'POST',
        SmsFallbackUrl: '',
        SmsFallbackMethod: 'POST',
      });

      const updated: Array<{ sid: string; number: string; smsUrl: string; smsMethod: string }> = [];
      const failed: Array<{ sid: string; number: string; detail: string }> = [];

      for (const target of targetSids) {
        const updRes = await fetch(
          `${base}/IncomingPhoneNumbers/${encodeURIComponent(target.sid)}.json`,
          {
            method: 'POST',
            headers: {
              Authorization: basicHeader,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: form.toString(),
            signal: AbortSignal.timeout(8000),
          }
        );
        const updJson = (await updRes.json().catch(() => ({}))) as {
          phone_number?: string;
          sms_url?: string;
          sms_method?: string;
          message?: string;
        };
        if (updRes.ok) {
          updated.push({
            sid: target.sid,
            number: normalizeE164(updJson.phone_number || '') || target.number,
            smsUrl: String(updJson.sms_url || smsUrl),
            smsMethod: String(updJson.sms_method || 'POST'),
          });
        } else {
          failed.push({
            sid: target.sid,
            number: target.number,
            detail: updJson.message || `HTTP ${updRes.status}`,
          });
        }
      }

      if (updated.length === 0) {
        res.status(502).json({
          detail: failed[0]?.detail || 'Failed to update Twilio phone number SMS webhooks.',
        });
        return;
      }

      res.json({
        ok: failed.length === 0,
        smsUrl,
        updated,
        failed,
      });
    } catch (err) {
      res.status(502).json({
        detail: err instanceof Error ? err.message : 'Unable to reach Twilio API.',
      });
    }
  });

  // Helper to resolve a verified outbound caller ID on the Twilio account
  const resolveVerifiedCallerId = async (requestedRaw?: string): Promise<string> => {
    const envCallerId = normalizeE164((process.env.TWILIO_CALLER_ID || '').trim());
    const requested = normalizeE164(requestedRaw || '');
    if (requested && requested === envCallerId) return requested;
    if (!requested && envCallerId) return envCallerId;
    const verified = await getVerifiedTwilioCallerIds();
    const verifiedSet = new Set(verified.numbers.map((n) => n.number));
    if (requested && verifiedSet.has(requested)) return requested;
    if (envCallerId && (verifiedSet.size === 0 || verifiedSet.has(envCallerId))) return envCallerId;
    return verified.numbers[0]?.number || envCallerId || '';
  };

  // Admin-only direct Twilio REST outbound test call (verifies Twilio PSTN dialing independent of browser WebRTC)
  app.post('/api/twilio/test-call', requireRole('admin'), async (req, res) => {
    const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    if (!accountSid || !authToken) {
      res.status(503).json({ detail: 'Twilio Account SID and Auth Token are not configured.' });
      return;
    }

    const safeTo = normalizeE164((req.body as { to?: string })?.to || '');
    if (!safeTo || safeTo.replace(/\D/g, '').length < 10) {
      res.status(400).json({ detail: 'Enter a valid 10+ digit destination phone number.' });
      return;
    }

    const safeFrom = await resolveVerifiedCallerId((req.body as { from?: string })?.from);
    if (!safeFrom) {
      res.status(503).json({ detail: 'No verified outbound Twilio Caller ID is configured.' });
      return;
    }

    const reqBase = getRequestBaseUrl(req);
    const isPublicHost =
      Boolean(reqBase) &&
      !/https?:\/\/ais-(dev|pre)-/i.test(reqBase) &&
      !/localhost|127\.0\.0\.1/i.test(reqBase);

    const twiml =
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="alice">Hello from PhonePro. Your Twilio live outbound calling connection is verified and working properly.</Say></Response>';

    const form = new URLSearchParams({
      To: safeTo,
      From: safeFrom,
      Twiml: twiml,
    });
    if (isPublicHost) {
      form.set('StatusCallback', `${reqBase}/api/twilio/voice/status`);
      form.set('StatusCallbackMethod', 'POST');
    }

    try {
      const basicHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
      const callRes = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls.json`,
        {
          method: 'POST',
          headers: {
            Authorization: basicHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
          signal: AbortSignal.timeout(10000),
        }
      );
      const data = (await callRes.json().catch(() => ({}))) as {
        sid?: string;
        status?: string;
        code?: number;
        message?: string;
      };
      if (!callRes.ok) {
        res.status(502).json({
          detail: data.message
            ? `[${data.code || callRes.status}] ${data.message}`
            : `Twilio rejected test call (HTTP ${callRes.status}).`,
        });
        return;
      }
      res.json({
        ok: true,
        callSid: data.sid || '',
        status: data.status || 'queued',
        from: safeFrom,
        to: safeTo,
      });
    } catch (err) {
      res.status(502).json({
        detail: err instanceof Error ? err.message : 'Unable to reach Twilio REST API.',
      });
    }
  });

  // Phone-Bridge outbound call (Twilio calls the agent's phone first, then bridges to the prospect)
  app.post('/api/twilio/bridge-call', requireActiveAuth, async (req, res) => {
    const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    if (!accountSid || !authToken) {
      res.status(503).json({ detail: 'Twilio Account SID and Auth Token are not configured.' });
      return;
    }

    const body = (req.body || {}) as { to?: string; agentPhone?: string; from?: string };
    const safeTo = normalizeE164(body.to || '');
    const safeAgent = normalizeE164(body.agentPhone || '');
    if (!safeTo || safeTo.replace(/\D/g, '').length < 10) {
      res.status(400).json({ detail: 'Destination phone number must include at least 10 digits.' });
      return;
    }
    if (!safeAgent || safeAgent.replace(/\D/g, '').length < 10) {
      res.status(400).json({ detail: 'Enter your callback phone number (at least 10 digits) to bridge the call.' });
      return;
    }
    if (safeTo === safeAgent) {
      res.status(400).json({ detail: 'Your callback phone number cannot be the same as the destination number.' });
      return;
    }

    const safeFrom = await resolveVerifiedCallerId(body.from);
    if (!safeFrom) {
      res.status(503).json({ detail: 'No verified outbound Twilio Caller ID is configured.' });
      return;
    }

    const reqBase = getRequestBaseUrl(req);
    const isPublicHost =
      Boolean(reqBase) &&
      !/https?:\/\/ais-(dev|pre)-/i.test(reqBase) &&
      !/localhost|127\.0\.0\.1/i.test(reqBase);
    const statusCallbackAttr = isPublicHost
      ? ` statusCallback="${xmlEscape(`${reqBase}/api/twilio/voice/status`)}" statusCallbackEvent="initiated ringing answered completed" statusCallbackMethod="POST"`
      : '';
    const recordAttr =
      String(process.env.TWILIO_RECORD_CALLS || '').toLowerCase() === 'false'
        ? ''
        : ' record="record-from-answer-dual"';

    const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="alice">Connecting your PhonePro call now.</Say><Dial callerId="${xmlEscape(safeFrom)}" answerOnBridge="true"${recordAttr}><Number${statusCallbackAttr}>${xmlEscape(safeTo)}</Number></Dial></Response>`;

    const form = new URLSearchParams({
      To: safeAgent,
      From: safeFrom,
      Twiml: twiml,
    });
    if (isPublicHost) {
      form.set('StatusCallback', `${reqBase}/api/twilio/voice/status`);
      form.set('StatusCallbackMethod', 'POST');
    }

    try {
      const basicHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
      const callRes = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls.json`,
        {
          method: 'POST',
          headers: {
            Authorization: basicHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
          signal: AbortSignal.timeout(10000),
        }
      );
      const data = (await callRes.json().catch(() => ({}))) as {
        sid?: string;
        status?: string;
        code?: number;
        message?: string;
      };
      if (!callRes.ok) {
        res.status(502).json({
          detail: data.message
            ? `[${data.code || callRes.status}] ${data.message}`
            : `Twilio rejected bridge call (HTTP ${callRes.status}).`,
        });
        return;
      }
      res.json({
        ok: true,
        callSid: data.sid || '',
        status: data.status || 'queued',
        from: safeFrom,
        agentPhone: safeAgent,
        to: safeTo,
      });
    } catch (err) {
      res.status(502).json({
        detail: err instanceof Error ? err.message : 'Unable to reach Twilio REST API.',
      });
    }
  });

  type TwilioWebhookCategory = 'voice' | 'voice_status' | 'sms_inbound' | 'sms_status';
  interface TwilioWebhookLogEntry {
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

  const MAX_TWILIO_WEBHOOK_LOGS = 200;
  const twilioWebhookLogs: TwilioWebhookLogEntry[] = [];
  const REDACTED_PAYLOAD_KEY_RE = /token|secret|password|authorization|signature|cookie|api[-_]?key/i;

  const sanitizeTwilioPayload = (raw: unknown): Record<string, string> => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (count >= 40) break;
      const key = String(k).slice(0, 64);
      if (!key) continue;
      out[key] = REDACTED_PAYLOAD_KEY_RE.test(key)
        ? '[redacted]'
        : String(v ?? '').slice(0, 500);
      count += 1;
    }
    return out;
  };

  const resolveTwilioCategory = (reqPath: string): TwilioWebhookCategory => {
    if (reqPath.includes('/sms/status')) return 'sms_status';
    if (reqPath.includes('/sms/inbound')) return 'sms_inbound';
    if (reqPath.includes('/voice/status')) return 'voice_status';
    return 'voice';
  };

  const recordTwilioWebhookEvent = (params: {
    category: TwilioWebhookCategory;
    method: string;
    path: string;
    statusCode: number;
    signatureValid: boolean | null;
    summary: string;
    payload: unknown;
  }) => {
    const cleanPayload = sanitizeTwilioPayload(params.payload);
    const entry: TwilioWebhookLogEntry = {
      id: `tw_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      category: params.category,
      method: String(params.method || 'POST').toUpperCase().slice(0, 10),
      path: String(params.path || '').split('?')[0].slice(0, 120),
      statusCode: Math.max(100, Math.min(599, Number(params.statusCode) || 200)),
      signatureValid: params.signatureValid,
      summary: String(params.summary || '').slice(0, 260),
      callSid: cleanPayload.CallSid || undefined,
      messageSid: cleanPayload.MessageSid || cleanPayload.SmsSid || undefined,
      eventStatus:
        cleanPayload.CallStatus ||
        cleanPayload.MessageStatus ||
        cleanPayload.SmsStatus ||
        undefined,
      from: cleanPayload.From || cleanPayload.Caller || undefined,
      to: cleanPayload.To || cleanPayload.Called || undefined,
      payload: cleanPayload,
    };
    twilioWebhookLogs.unshift(entry);
    if (twilioWebhookLogs.length > MAX_TWILIO_WEBHOOK_LOGS) {
      twilioWebhookLogs.length = MAX_TWILIO_WEBHOOK_LOGS;
    }
  };

  // Twilio webhook HMAC-SHA1 signature verification (enforced whenever TWILIO_AUTH_TOKEN is set)
  const verifyTwilioSignature: express.RequestHandler = (req, res, next) => {
    const tokens = [
      (process.env.TWILIO_AUTH_TOKEN || '').trim(),
      (process.env.TWILIO_SECONDARY_AUTH_TOKEN || '').trim(),
    ].filter(Boolean);
    if (tokens.length === 0) {
      next();
      return;
    }
    const provided = String(req.headers['x-twilio-signature'] || '').trim();
    if (!provided) {
      recordTwilioWebhookEvent({
        category: resolveTwilioCategory(req.path),
        method: req.method,
        path: req.originalUrl,
        statusCode: 403,
        signatureValid: false,
        summary: 'Rejected: missing X-Twilio-Signature header.',
        payload: req.method === 'GET' ? req.query : req.body,
      });
      res.status(403).type('text/plain').send('Missing Twilio signature.');
      return;
    }

    const candidates = new Set<string>();
    const addHostCandidates = (rawHostStr: string) => {
      const cleaned = rawHostStr.split(',')[0].trim();
      if (!cleaned) return;
      const noPort443 = cleaned.replace(/:443$/, '');
      candidates.add(`https://${noPort443}${req.originalUrl}`);
      candidates.add(`https://${cleaned}${req.originalUrl}`);
      candidates.add(`http://${cleaned}${req.originalUrl}`);
    };
    const baseUrl = getRequestBaseUrl(req);
    if (baseUrl) {
      candidates.add(`${baseUrl}${req.originalUrl}`);
      if (baseUrl.startsWith('http://')) {
        candidates.add(`https://${baseUrl.slice('http://'.length)}${req.originalUrl}`);
      }
    }
    addHostCandidates(String(req.headers['x-forwarded-host'] || ''));
    addHostCandidates(String(req.get('host') || ''));
    const configuredAppUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
    if (configuredAppUrl) candidates.add(`${configuredAppUrl}${req.originalUrl}`);

    const postParams =
      req.method === 'POST' && req.body && typeof req.body === 'object'
        ? Object.keys(req.body)
            .sort()
            .map((k) => {
              const val = (req.body as Record<string, unknown>)[k];
              if (Array.isArray(val)) {
                return [...val]
                  .map((item) => String(item ?? ''))
                  .sort()
                  .map((item) => `${k}${item}`)
                  .join('');
              }
              return `${k}${String(val ?? '')}`;
            })
            .join('')
        : '';

    const providedBuf = Buffer.from(provided, 'utf8');
    let valid = false;
    outer: for (const token of tokens) {
      for (const url of candidates) {
        const expected = crypto
          .createHmac('sha1', token)
          .update(`${url}${postParams}`, 'utf8')
          .digest('base64');
        const expectedBuf = Buffer.from(expected, 'utf8');
        if (
          expectedBuf.length === providedBuf.length &&
          crypto.timingSafeEqual(expectedBuf, providedBuf)
        ) {
          valid = true;
          break outer;
        }
      }
    }

    if (!valid) {
      console.warn(
        `Twilio signature mismatch for ${req.method} ${req.originalUrl}. Tried candidates: ${Array.from(candidates).join(', ')}`
      );
      recordTwilioWebhookEvent({
        category: resolveTwilioCategory(req.path),
        method: req.method,
        path: req.originalUrl,
        statusCode: 403,
        signatureValid: false,
        summary: `Rejected: invalid X-Twilio-Signature (verify TWILIO_AUTH_TOKEN matches this Twilio account).`,
        payload: req.method === 'GET' ? req.query : req.body,
      });
      res.status(403).type('text/plain').send('Invalid Twilio signature.');
      return;
    }
    next();
  };

  // TwiML Voice webhook for live Twilio Voice apps (supports both POST and GET)
  const handleTwimlVoice = async (req: express.Request, res: express.Response) => {
    const params = (req.method === 'GET' ? req.query : req.body || {}) as Record<string, unknown>;
    const sigValid = (process.env.TWILIO_AUTH_TOKEN || '').trim() ? true : null;

    // Gracefully handle Status Callback events if Twilio TwiML App Status Callback URL points here
    const callStatus = String(params.CallStatus || '').toLowerCase();
    const callbackSource = String(params.CallbackSource || '').toLowerCase();
    if (
      callbackSource === 'call-progress-events' ||
      ['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(callStatus)
    ) {
      const duration = params.CallDuration ? ` · ${String(params.CallDuration)}s` : '';
      recordTwilioWebhookEvent({
        category: 'voice_status',
        method: req.method,
        path: req.originalUrl,
        statusCode: 204,
        signatureValid: sigValid,
        summary: `Call status (${callStatus || 'event'}${duration}) — update Status Callback URL to /api/twilio/voice/status`,
        payload: params,
      });
      res.status(204).end();
      return;
    }

    const rawTo = typeof params.To === 'string' ? params.To.trim() : '';
    const safeTo = normalizeE164(rawTo);
    // Prefer explicit CallerId param (Voice SDK overrides From with "client:<identity>")
    const requestedCallerId =
      normalizeE164(typeof params.CallerId === 'string' ? params.CallerId : '') ||
      normalizeE164(typeof params.From === 'string' ? params.From : '');

    // Enforce that outbound caller ID belongs to this Twilio account (never pass placeholder 555 numbers)
    const safeFrom = await resolveVerifiedCallerId(requestedCallerId);

    // Twilio Console "Test call with Twilio Client" sends an empty To parameter
    if (!rawTo) {
      recordTwilioWebhookEvent({
        category: 'voice',
        method: req.method,
        path: req.originalUrl,
        statusCode: 200,
        signatureValid: sigValid,
        summary: 'Twilio Console test call connected (no destination number provided).',
        payload: params,
      });
      res
        .type('text/xml')
        .send(
          '<?xml version="1.0" encoding="UTF-8"?><Response><Say>PhonePro Voice webhook is connected and ready for outbound calls.</Say></Response>'
        );
      return;
    }

    if (!safeTo || safeTo.replace(/\D/g, '').length < 10) {
      recordTwilioWebhookEvent({
        category: 'voice',
        method: req.method,
        path: req.originalUrl,
        statusCode: 200,
        signatureValid: sigValid,
        summary: `TwiML returned error: invalid destination phone number (${rawTo}).`,
        payload: params,
      });
      res
        .type('text/xml')
        .send(
          '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Invalid destination phone number.</Say></Response>'
        );
      return;
    }
    if (!safeFrom) {
      recordTwilioWebhookEvent({
        category: 'voice',
        method: req.method,
        path: req.originalUrl,
        statusCode: 200,
        signatureValid: sigValid,
        summary: 'TwiML returned error: no valid outbound caller ID configured.',
        payload: params,
      });
      res
        .type('text/xml')
        .send(
          '<?xml version="1.0" encoding="UTF-8"?><Response><Say>No valid outbound caller ID is configured.</Say></Response>'
        );
      return;
    }

    const baseUrl = getRequestBaseUrl(req);
    const isPublicCallbackHost =
      Boolean(baseUrl) &&
      !/https?:\/\/ais-(dev|pre)-/i.test(baseUrl) &&
      !/localhost|127\.0\.0\.1/i.test(baseUrl);
    const statusCallbackAttr = isPublicCallbackHost
      ? ` statusCallback="${xmlEscape(`${baseUrl}/api/twilio/voice/status`)}" statusCallbackEvent="initiated ringing answered completed" statusCallbackMethod="POST"`
      : '';
    const recordAttr =
      String(process.env.TWILIO_RECORD_CALLS || '').toLowerCase() === 'false'
        ? ''
        : ' record="record-from-answer-dual"';

    recordTwilioWebhookEvent({
      category: 'voice',
      method: req.method,
      path: req.originalUrl,
      statusCode: 200,
      signatureValid: sigValid,
      summary: `Dialing ${safeTo} from ${safeFrom}`,
      payload: params,
    });

    res
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Dial callerId="${xmlEscape(safeFrom)}" answerOnBridge="true"${recordAttr}><Number${statusCallbackAttr}>${xmlEscape(safeTo)}</Number></Dial></Response>`
      );
  };

  app.post(
    '/api/twilio/voice',
    express.urlencoded({ extended: false }),
    verifyTwilioSignature,
    (req, res) => {
      void handleTwimlVoice(req, res);
    }
  );
  app.get('/api/twilio/voice', verifyTwilioSignature, (req, res) => {
    void handleTwimlVoice(req, res);
  });

  // Twilio Voice call status callback receiver
  app.post(
    '/api/twilio/voice/status',
    express.urlencoded({ extended: false }),
    verifyTwilioSignature,
    (req, res) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const status = String(body.CallStatus || 'updated');
      const duration = body.CallDuration ? ` · ${String(body.CallDuration)}s` : '';
      recordTwilioWebhookEvent({
        category: 'voice_status',
        method: req.method,
        path: req.originalUrl,
        statusCode: 204,
        signatureValid: (process.env.TWILIO_AUTH_TOKEN || '').trim() ? true : null,
        summary: `Call status: ${status}${duration}`,
        payload: body,
      });
      res.status(204).end();
    }
  );

  // Twilio Inbound SMS webhook receiver
  app.post(
    '/api/twilio/sms/inbound',
    express.urlencoded({ extended: false }),
    verifyTwilioSignature,
    (req, res) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const from = String(body.From || 'unknown');
      const preview = String(body.Body || '').trim().slice(0, 80);
      recordTwilioWebhookEvent({
        category: 'sms_inbound',
        method: req.method,
        path: req.originalUrl,
        statusCode: 200,
        signatureValid: (process.env.TWILIO_AUTH_TOKEN || '').trim() ? true : null,
        summary: `Inbound SMS from ${from}${preview ? `: "${preview}"` : ''}`,
        payload: body,
      });
      res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    }
  );

  // Twilio SMS delivery status callback receiver
  app.post(
    '/api/twilio/sms/status',
    express.urlencoded({ extended: false }),
    verifyTwilioSignature,
    (req, res) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const smsStatus = String(body.MessageStatus || body.SmsStatus || 'updated');
      const errCode = body.ErrorCode ? ` (error ${String(body.ErrorCode)})` : '';
      recordTwilioWebhookEvent({
        category: 'sms_status',
        method: req.method,
        path: req.originalUrl,
        statusCode: 204,
        signatureValid: (process.env.TWILIO_AUTH_TOKEN || '').trim() ? true : null,
        summary: `SMS status: ${smsStatus}${errCode}`,
        payload: body,
      });
      res.status(204).end();
    }
  );

  // Authenticated Twilio SMS history proxy (reads durable inbound/outbound messages from Twilio REST API)
  app.get('/api/twilio/sms/messages', requireActiveAuth, async (req, res) => {
    const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    const defaultCallerId = normalizeE164((process.env.TWILIO_CALLER_ID || '').trim());

    if (!accountSid || !authToken || !TWILIO_ACCOUNT_SID_RE.test(accountSid)) {
      res.json({
        configured: false,
        mode: 'unconfigured',
        defaultCallerId,
        messages: [],
      });
      return;
    }

    const pageSize = Math.min(Math.max(Number(req.query.limit) || 100, 1), 100);
    try {
      const basicHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
      const smsRes = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json?PageSize=${pageSize}`,
        {
          headers: { Authorization: basicHeader },
          signal: AbortSignal.timeout(10000),
        }
      );
      const data = (await smsRes.json().catch(() => ({}))) as {
        message?: string;
        messages?: Array<{
          sid?: string;
          from?: string;
          to?: string;
          body?: string;
          status?: string;
          direction?: string;
          error_code?: number | string | null;
          error_message?: string | null;
          date_sent?: string | null;
          date_created?: string | null;
        }>;
      };

      if (!smsRes.ok) {
        res.status(502).json({
          detail: data.message || `Twilio SMS history lookup failed (HTTP ${smsRes.status}).`,
        });
        return;
      }

      const messages = (data.messages || []).map((m) => {
        const dirRaw = String(m.direction || '').toLowerCase();
        const direction: 'inbound' | 'outbound' = dirRaw.includes('inbound')
          ? 'inbound'
          : 'outbound';
        const tsRaw = m.date_sent || m.date_created || '';
        const parsedDate = tsRaw ? new Date(tsRaw) : null;
        const timestamp =
          parsedDate && !Number.isNaN(parsedDate.getTime())
            ? parsedDate.toISOString()
            : new Date().toISOString();
        const errCode = m.error_code ? String(m.error_code) : '';
        const errMsg = m.error_message ? String(m.error_message) : '';
        const errorMessage = errCode
          ? `[${errCode}] ${errMsg || 'Delivery error'}`.slice(0, 300)
          : errMsg.slice(0, 300);

        return {
          sid: String(m.sid || '').slice(0, 128),
          direction,
          from: normalizeE164(m.from || '') || String(m.from || '').slice(0, 40),
          to: normalizeE164(m.to || '') || String(m.to || '').slice(0, 40),
          body: String(m.body || '').slice(0, 1600),
          status: String(m.status || (direction === 'inbound' ? 'received' : 'queued'))
            .toLowerCase()
            .slice(0, 40),
          errorMessage,
          timestamp,
        };
      });

      res.json({
        configured: true,
        mode: 'twilio_live',
        defaultCallerId,
        messages,
      });
    } catch (err) {
      res.status(502).json({
        detail: err instanceof Error ? err.message : 'Unable to reach Twilio SMS API.',
      });
    }
  });

  // Authenticated two-way SMS reply sender via Twilio REST API
  app.post('/api/twilio/sms/reply', requireActiveAuth, async (req, res) => {
    const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    if (!accountSid || !authToken || !TWILIO_ACCOUNT_SID_RE.test(accountSid)) {
      res.status(503).json({ detail: 'Twilio SMS credentials are not configured on the server.' });
      return;
    }

    const payload = (req.body || {}) as { to?: string; body?: string; from?: string };
    const safeTo = normalizeE164(payload.to || '');
    const safeBody = String(payload.body || '').trim();
    if (!safeTo || safeTo.replace(/\D/g, '').length < 10) {
      res.status(400).json({ detail: 'Enter a valid 10+ digit recipient phone number.' });
      return;
    }
    if (!safeBody || safeBody.length > 1600) {
      res.status(400).json({ detail: 'Reply message must be between 1 and 1,600 characters.' });
      return;
    }

    const safeFrom = await resolveVerifiedCallerId(payload.from);
    if (!safeFrom) {
      res.status(503).json({ detail: 'No verified Twilio sender phone number is configured.' });
      return;
    }

    const reqBase = getRequestBaseUrl(req);
    const isPublicHost =
      Boolean(reqBase) &&
      !/https?:\/\/ais-(dev|pre)-/i.test(reqBase) &&
      !/localhost|127\.0\.0\.1/i.test(reqBase);

    const form = new URLSearchParams({
      To: safeTo,
      From: safeFrom,
      Body: safeBody,
    });
    if (isPublicHost) {
      form.set('StatusCallback', `${reqBase}/api/twilio/sms/status`);
    }

    try {
      const basicHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
      const sendRes = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
        {
          method: 'POST',
          headers: {
            Authorization: basicHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
          signal: AbortSignal.timeout(10000),
        }
      );
      const data = (await sendRes.json().catch(() => ({}))) as {
        sid?: string;
        status?: string;
        code?: number;
        message?: string;
        error_code?: number | string | null;
        error_message?: string | null;
        date_created?: string | null;
      };
      if (!sendRes.ok) {
        res.status(502).json({
          detail: data.message
            ? `[${data.code || sendRes.status}] ${data.message}`
            : `Twilio rejected SMS reply (HTTP ${sendRes.status}).`,
        });
        return;
      }

      const parsedDate = data.date_created ? new Date(data.date_created) : null;
      const timestamp =
        parsedDate && !Number.isNaN(parsedDate.getTime())
          ? parsedDate.toISOString()
          : new Date().toISOString();
      const normalizedStatus = String(data.status || 'queued').toLowerCase();
      const errorMessage = data.error_code
        ? `[${String(data.error_code)}] ${String(data.error_message || 'Delivery error')}`.slice(0, 300)
        : String(data.error_message || '').slice(0, 300);

      recordTwilioWebhookEvent({
        category: 'sms_status',
        method: 'POST',
        path: '/api/twilio/sms/reply',
        statusCode: 200,
        signatureValid: true,
        summary: `Outbound reply to ${safeTo}: ${normalizedStatus}`,
        payload: {
          MessageSid: String(data.sid || ''),
          From: safeFrom,
          To: safeTo,
          MessageStatus: normalizedStatus,
        },
      });

      res.json({
        ok: true,
        message: {
          sid: String(data.sid || ''),
          direction: 'outbound' as const,
          from: safeFrom,
          to: safeTo,
          body: safeBody,
          status: normalizedStatus,
          errorMessage,
          timestamp,
        },
      });
    } catch (err) {
      res.status(502).json({
        detail: err instanceof Error ? err.message : 'Unable to reach Twilio SMS API.',
      });
    }
  });

  // Admin & manager endpoints to inspect or clear live Twilio webhook logs
  app.get('/api/twilio/webhook-logs', requireRole('admin', 'manager'), (req, res) => {
    const categoryFilter = String(req.query.category || '').trim();
    const statusFilter = String(req.query.status || '').trim();
    const search = String(req.query.q || '').trim().toLowerCase();
    const limitParam = Math.min(Math.max(Number(req.query.limit) || 100, 1), MAX_TWILIO_WEBHOOK_LOGS);

    const filtered = twilioWebhookLogs.filter((entry) => {
      if (categoryFilter && categoryFilter !== 'all' && entry.category !== categoryFilter) {
        return false;
      }
      if (statusFilter === 'ok' && entry.statusCode >= 400) return false;
      if (statusFilter === 'error' && entry.statusCode < 400) return false;
      if (search) {
        const hay = `${entry.summary} ${entry.callSid || ''} ${entry.messageSid || ''} ${entry.from || ''} ${entry.to || ''} ${entry.eventStatus || ''} ${JSON.stringify(entry.payload)}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const baseUrl = getRequestBaseUrl(req);
    res.json({
      events: filtered.slice(0, limitParam),
      total: twilioWebhookLogs.length,
      filteredTotal: filtered.length,
      counts: {
        voice: twilioWebhookLogs.filter((e) => e.category === 'voice').length,
        voiceStatus: twilioWebhookLogs.filter((e) => e.category === 'voice_status').length,
        smsInbound: twilioWebhookLogs.filter((e) => e.category === 'sms_inbound').length,
        smsStatus: twilioWebhookLogs.filter((e) => e.category === 'sms_status').length,
        errors: twilioWebhookLogs.filter((e) => e.statusCode >= 400).length,
      },
      urls: {
        voice: `${baseUrl}/api/twilio/voice`,
        voiceStatus: `${baseUrl}/api/twilio/voice/status`,
        smsInbound: `${baseUrl}/api/twilio/sms/inbound`,
        smsStatus: `${baseUrl}/api/twilio/sms/status`,
      },
    });
  });

  app.delete('/api/twilio/webhook-logs', requireRole('admin', 'manager'), (_req, res) => {
    const cleared = twilioWebhookLogs.length;
    twilioWebhookLogs.length = 0;
    res.json({ cleared });
  });

  // AI configuration status (safe boolean check; never exposes key)
  app.get('/api/ai/status', (_req, res) => {
    res.json({ configured: isGeminiConfigured() });
  });

  // AI Talking Points (Interactions API with gemini-helium)
  app.post('/api/ai/talking-points', requireActiveAuth, async (req, res) => {
    try {
      const { contact, listName, providerStyle } = req.body || {};
      if (!contact || typeof contact !== 'object') {
        res.status(400).json({ detail: 'Contact details are required.' });
        return;
      }

      const ai = getAiClient();
      const contactSummary = [
        contact.name ? `Homeowner: ${String(contact.name).slice(0, 120)}` : '',
        contact.address ? `Property Address: ${String(contact.address).slice(0, 240)}` : '',
        contact.phone ? `Phone: ${String(contact.phone).slice(0, 40)}` : '',
        listName ? `Campaign List: ${String(listName).slice(0, 120)}` : '',
        contact.notes ? `Prior Notes: ${String(contact.notes).slice(0, 500)}` : '',
        contact.extraFields && typeof contact.extraFields === 'object'
          ? `Additional Record Fields: ${JSON.stringify(contact.extraFields).slice(0, 500)}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      const toneHint =
        providerStyle === 'concise' || providerStyle === 'gemini_concise'
          ? 'Keep each bullet ultra-brief (under 14 words) for fast cold-call scanning.'
          : 'Make each bullet warm, conversational, and directly usable verbatim on a live call.';

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction:
          'You are a top-performing outbound sales coach for Renova Restoration & Roofing. Generate tailored, compliant call talking points for scheduling qualified free roof, attic, and interior moisture inspections (8+ year old roof, active leaks or storm exposure, active homeowners insurance, decision-makers present). Never promise insurance approval or claim coverage. Return valid JSON only.',
        input: `${toneHint}\n\nGenerate 4 tailored talking points and 1 likely objection response for this contact:\n${contactSummary}`,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              points: {
                type: 'array',
                items: { type: 'string' },
                description: '4 short, tailored talking points for the rep.',
              },
              objectionTip: {
                type: 'string',
                description: '1 concise rebuttal tip for the most likely homeowner hesitation.',
              },
            },
            required: ['points', 'objectionTip'],
          },
        },
      });

      const parsed = JSON.parse((interaction.output_text || '{}').trim());
      res.json({
        points: Array.isArray(parsed.points) ? parsed.points.slice(0, 6) : [],
        objectionTip: typeof parsed.objectionTip === 'string' ? parsed.objectionTip : '',
      });
    } catch (err) {
      const { status, message, isConfig } = formatAiError(err, 'Failed to generate talking points.');
      if (!isConfig) console.error('AI talking-points error:', message);
      res.status(status).json({ detail: message });
    }
  });

  // AI Suggest Outcome from raw call notes
  app.post('/api/ai/suggest-outcome', requireActiveAuth, async (req, res) => {
    try {
      const { notes, local_now, contactName, qualified } = req.body || {};
      const cleanNotes = typeof notes === 'string' ? notes.trim().slice(0, 2000) : '';
      if (!cleanNotes) {
        res.status(400).json({ detail: 'Call notes are required to suggest an outcome.' });
        return;
      }

      const ai = getAiClient();
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction: `You classify outbound roofing inspection call notes into one of these exact outcome keys: ${VALID_OUTCOMES.join(', ')}. If the notes mention a specific callback date/time or appointment date/time relative to the provided local_now, convert it to an HTML datetime-local string (YYYY-MM-DDTHH:MM). If the contact is NOT marked qualified (${Boolean(qualified)}), prefer "callback" or "interested" over "appointment" unless notes explicitly state an inspection was booked. Return JSON only.`,
        input: `Local current time: ${String(local_now || new Date().toISOString()).slice(0, 80)}\nContact: ${String(contactName || 'Homeowner').slice(0, 120)}\nQualification checklist complete: ${Boolean(qualified)}\nCall notes:\n${cleanNotes}`,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              outcome: {
                type: 'string',
                enum: [...VALID_OUTCOMES],
              },
              reason: {
                type: 'string',
                description: 'One short sentence explaining why this outcome fits.',
              },
              callback_at: {
                type: 'string',
                description: 'Optional YYYY-MM-DDTHH:MM if a callback time was mentioned, else empty string.',
              },
              appointment_at: {
                type: 'string',
                description: 'Optional YYYY-MM-DDTHH:MM if an appointment time was mentioned, else empty string.',
              },
            },
            required: ['outcome', 'reason'],
          },
        },
      });

      const parsed = JSON.parse((interaction.output_text || '{}').trim());
      const outcome = VALID_OUTCOMES.includes(parsed.outcome) ? parsed.outcome : 'interested';
      res.json({
        outcome,
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
        callback_at: typeof parsed.callback_at === 'string' ? parsed.callback_at : '',
        appointment_at: typeof parsed.appointment_at === 'string' ? parsed.appointment_at : '',
      });
    } catch (err) {
      const { status, message, isConfig } = formatAiError(err, 'Failed to suggest outcome.');
      if (!isConfig) console.error('AI suggest-outcome error:', message);
      res.status(status).json({ detail: message });
    }
  });

  // AI Tidy Notes (streaming SSE text response)
  app.post('/api/ai/tidy-notes', requireActiveAuth, async (req, res) => {
    try {
      const { notes, outcome } = req.body || {};
      const cleanNotes = typeof notes === 'string' ? notes.trim().slice(0, 2000) : '';
      if (!cleanNotes) {
        res.status(400).json({ detail: 'Enter some rough notes first.' });
        return;
      }

      const ai = getAiClient();
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');

      const stream = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        stream: true,
        system_instruction:
          'Rewrite messy outbound sales call notes into crisp, professional, factual CRM notes (2-4 concise sentences or short bullet points). Preserve every concrete detail (roof age, insurance carrier, decision-maker, agreed time, phone/address notes). Do not invent details. Output plain text only, no markdown headers.',
        input: `Selected outcome: ${String(outcome || 'unspecified').slice(0, 40)}\nRough notes:\n${cleanNotes}`,
        generation_config: { thinking_level: 'minimal' },
      });

      for await (const event of stream) {
        if (event.event_type === 'step.delta' && event.delta.type === 'text' && event.delta.text) {
          res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
        }
      }
      res.write('data: [DONE]\n\n');
      res.end();
    } catch (err) {
      const { status, message, isConfig } = formatAiError(err, 'Failed to tidy notes.');
      if (!isConfig) console.error('AI tidy-notes error:', message);
      if (!res.headersSent) {
        res.status(status).json({ detail: message });
      } else {
        res.write(`data: ${JSON.stringify({ error: message })}\n\n`);
        res.end();
      }
    }
  });

  // Geocode proxy for Live Map (Google Maps Geocoding API v4 server-side, Nominatim fallback)
  app.post('/api/geocode', async (req, res) => {
    try {
      const address = typeof req.body?.address === 'string' ? req.body.address.trim().slice(0, 240) : '';
      if (!address) {
        res.status(400).json({ detail: 'Address required.' });
        return;
      }
      if (geocodeCache.has(address)) {
        res.json({ coords: geocodeCache.get(address) });
        return;
      }

      const gmpKey = process.env.VITE_GOOGLE_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '';
      if (gmpKey) {
        try {
          const encoded = encodeURIComponent(address);
          const gmpRes = await fetch(
            `https://geocode.googleapis.com/v4/geocode/address/${encoded}?regionCode=us&languageCode=en`,
            {
              headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': gmpKey,
                'X-Goog-FieldMask': 'results.location,results.formattedAddress',
                'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
              },
            }
          );
          if (gmpRes.status === 429) {
            res.status(429).json({
              coords: null,
              quotaExceeded: true,
              error: { status: 'RESOURCE_EXHAUSTED' },
            });
            return;
          }
          if (gmpRes.ok) {
            const gmpData = (await gmpRes.json()) as {
              results?: Array<{ location?: { latitude?: number; longitude?: number } }>;
              error?: { status?: string };
            };
            if (gmpData.error?.status === 'RESOURCE_EXHAUSTED') {
              res.status(429).json({ coords: null, quotaExceeded: true, error: gmpData.error });
              return;
            }
            const loc = gmpData.results?.[0]?.location;
            if (typeof loc?.latitude === 'number' && typeof loc?.longitude === 'number') {
              const coords = { lat: loc.latitude, lng: loc.longitude };
              geocodeCache.set(address, coords);
              res.json({ coords, provider: 'google_maps' });
              return;
            }
          }
        } catch {
          // Fall through to Nominatim backup if network hiccups
        }
      }

      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(address)}`;
      const response = await fetch(url, {
        headers: { 'User-Agent': 'AutoDialer-Workspace/1.0' },
      });
      if (!response.ok) {
        res.json({ coords: null });
        return;
      }
      const data = (await response.json()) as Array<{ lat?: string; lon?: string }>;
      const first = data?.[0];
      const coords =
        first && first.lat && first.lon
          ? { lat: Number(first.lat), lng: Number(first.lon) }
          : null;
      geocodeCache.set(address, coords);
      res.json({ coords, provider: 'nominatim' });
    } catch {
      res.json({ coords: null });
    }
  });

  // Mass SMS Marketing Batch Sender (Twilio REST API when configured, or Built-In Simulator)
  app.post('/api/sms/send-batch', requireActiveAuth, async (req, res) => {
    try {
      const fromRaw = typeof req.body?.from === 'string' ? req.body.from.trim() : '';
      const recipients = Array.isArray(req.body?.recipients) ? req.body.recipients : [];

      if (recipients.length === 0 || recipients.length > 250) {
        res.status(400).json({ detail: 'Provide between 1 and 250 recipients per batch.' });
        return;
      }

      const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
      const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
      const envFrom = (process.env.TWILIO_CALLER_ID || '').trim();
      const twilioLive = Boolean(sid && token);
      const effectiveFrom = normalizeE164(envFrom || fromRaw);

      const results: Array<{
        contactId: string;
        to: string;
        status: 'queued' | 'sent' | 'simulated' | 'failed';
        providerSid: string;
        errorMessage: string;
      }> = [];

      for (const item of recipients) {
        const contactId = String(item?.contactId || '').slice(0, 128);
        const toRaw = String(item?.phone || '').trim();
        const digits = toRaw.replace(/\D/g, '');
        const normalizedTo = digits.length === 10 ? `+1${digits}` : toRaw.startsWith('+') ? `+${digits}` : `+${digits}`;
        const body = String(item?.body || '').trim().slice(0, 1200);

        if (digits.length < 10 || !body) {
          results.push({
            contactId,
            to: toRaw || 'Invalid',
            status: 'failed',
            providerSid: '',
            errorMessage: digits.length < 10 ? 'Invalid phone number format.' : 'Empty message body.',
          });
          continue;
        }

        if (twilioLive && effectiveFrom) {
          try {
            const authHeader = Buffer.from(`${sid}:${token}`).toString('base64');
            const params = new URLSearchParams({
              To: normalizedTo,
              From: effectiveFrom,
              Body: body,
            });
            const twRes = await fetch(
              `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Basic ${authHeader}`,
                  'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: params.toString(),
              }
            );
            const twData = (await twRes.json()) as { sid?: string; message?: string };
            if (!twRes.ok) {
              results.push({
                contactId,
                to: toRaw,
                status: 'failed',
                providerSid: '',
                errorMessage: String(twData.message || `Twilio error (${twRes.status})`).slice(0, 280),
              });
            } else {
              results.push({
                contactId,
                to: toRaw,
                status: 'queued',
                providerSid: String(twData.sid || '').slice(0, 128),
                errorMessage: '',
              });
            }
          } catch (err) {
            results.push({
              contactId,
              to: toRaw,
              status: 'failed',
              providerSid: '',
              errorMessage: (err instanceof Error ? err.message : 'Network error').slice(0, 280),
            });
          }
        } else {
          // Built-in Simulator mode when Twilio credentials are not set
          const simSid = `SM_SIM_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
          results.push({
            contactId,
            to: toRaw,
            status: 'simulated',
            providerSid: simSid,
            errorMessage: '',
          });
        }
      }

      res.json({
        mode: twilioLive && effectiveFrom ? 'twilio_live' : 'simulated',
        results,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to process SMS batch.';
      console.error('SMS batch error:', message);
      res.status(500).json({ detail: message });
    }
  });

  // AI Marketing SMS Copywriter (Gemini Interactions API)
  app.post('/api/ai/draft-sms', requireActiveAuth, async (req, res) => {
    try {
      const goal = typeof req.body?.goal === 'string' ? req.body.goal.trim().slice(0, 400) : '';
      const category = typeof req.body?.category === 'string' ? req.body.category.slice(0, 60) : 'storm_alert';
      const includeOptOut = req.body?.includeOptOut !== false;

      if (!goal) {
        res.status(400).json({ detail: 'Describe your SMS marketing goal first.' });
        return;
      }

      const ai = getAiClient();
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction:
          'You write high-converting, compliant outbound SMS marketing copy for Florida Roof Consultants. Keep messages crisp and human (aim for 150-290 characters total). Use merge tags like {{first_name}}, {{address}}, or {{rep_name}} naturally where helpful. Never promise insurance claim approval or guaranteed coverage. Return JSON only.',
        input: `Campaign category: ${category}\nGoal: ${goal}\nInclude opt-out footer ("Reply STOP to opt out."): ${includeOptOut}\n\nGenerate a suggested campaign title and SMS message body.`,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              campaignName: { type: 'string', description: 'Short descriptive campaign name.' },
              message: { type: 'string', description: 'Ready-to-send SMS copy with merge tags.' },
            },
            required: ['campaignName', 'message'],
          },
        },
      });

      const parsed = JSON.parse((interaction.output_text || '{}').trim());
      res.json({
        campaignName: typeof parsed.campaignName === 'string' ? parsed.campaignName : '',
        message: typeof parsed.message === 'string' ? parsed.message : '',
      });
    } catch (err) {
      const { status, message, isConfig } = formatAiError(err, 'Failed to draft SMS message.');
      if (!isConfig) console.error('AI draft-sms error:', message);
      res.status(status).json({ detail: message });
    }
  });

  // AI Jarvis Workspace Command Center (Gemini Interactions API)
  app.post('/api/ai/jarvis', requireActiveAuth, async (req, res) => {
    try {
      const question = typeof req.body?.question === 'string' ? req.body.question.trim().slice(0, 800) : '';
      const tradeName = typeof req.body?.tradeName === 'string' ? req.body.tradeName.slice(0, 80) : 'Home Services';
      const context = req.body?.context && typeof req.body.context === 'object' ? req.body.context : {};

      if (!question) {
        res.status(400).json({ detail: 'Enter a question or command for Jarvis.' });
        return;
      }

      const ai = getAiClient();
      const contextJson = JSON.stringify(context).slice(0, 12000);
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction: `You are Jarvis, the AI Operations & Sales Intelligence Assistant for Renova Restoration & Roofing (${tradeName}). Answer questions strictly from the provided live workspace snapshot (leads, calls, estimates, jobs, team reps). Be concrete, cite exact customer names, rep names, dollar amounts, and counts when present. If a dataset is empty, state that clearly and give the next step. Return valid JSON only.`,
        input: `Manager / Rep Question:\n${question}\n\nLive Workspace Snapshot:\n${contextJson}`,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              answer: { type: 'string', description: 'Clear, direct executive answer grounded in the live data.' },
              highlights: {
                type: 'array',
                items: { type: 'string' },
                description: '3 to 5 bullet insights with specific names, counts, or dollar amounts.',
              },
              recommendedActions: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    detail: { type: 'string' },
                    route: { type: 'string', description: 'App route like /leads, /dialer, /estimates, /jobs, /calendar, /map, /campaigns, /team' },
                  },
                  required: ['label', 'detail', 'route'],
                },
              },
            },
            required: ['answer', 'highlights', 'recommendedActions'],
          },
        },
      });

      const parsed = JSON.parse((interaction.output_text || '{}').trim());
      res.json({
        answer: typeof parsed.answer === 'string' ? parsed.answer : 'Analysis complete.',
        highlights: Array.isArray(parsed.highlights) ? parsed.highlights.slice(0, 6) : [],
        recommendedActions: Array.isArray(parsed.recommendedActions) ? parsed.recommendedActions.slice(0, 4) : [],
      });
    } catch (err) {
      const { status, message, isConfig } = formatAiError(err, 'Jarvis could not process your request.');
      if (!isConfig) console.error('AI jarvis error:', message);
      res.status(status).json({ detail: message });
    }
  });

  // AI Call Summary, Lead Temperature & Live Objection Handling
  app.post('/api/ai/call-summary', requireActiveAuth, async (req, res) => {
    try {
      const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 2500) : '';
      const contactName = typeof req.body?.contactName === 'string' ? req.body.contactName.slice(0, 120) : 'Customer';
      const tradeName = typeof req.body?.tradeName === 'string' ? req.body.tradeName.slice(0, 80) : 'Home Services';
      const objection = typeof req.body?.objection === 'string' ? req.body.objection.trim().slice(0, 300) : '';

      if (!notes && !objection) {
        res.status(400).json({ detail: 'Provide call notes or an objection to analyze.' });
        return;
      }

      const ai = getAiClient();
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction: `You are an elite real-time outbound sales coach for ${tradeName}. Summarize the call, score lead quality (1-100), classify temperature (hot, warm, or cold), suggest the single best next follow-up action, and give a verbatim compliant rebuttal for any homeowner objection. Return JSON only.`,
        input: `Contact: ${contactName}\nCall notes / transcript:\n${notes || '(none yet)'}\nHomeowner objection:\n${objection || '(none specified)'}`,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              summary: { type: 'string' },
              temperature: { type: 'string', enum: ['hot', 'warm', 'cold'] },
              leadScore: { type: 'integer' },
              nextAction: { type: 'string' },
              objectionRebuttal: { type: 'string' },
            },
            required: ['summary', 'temperature', 'leadScore', 'nextAction', 'objectionRebuttal'],
          },
        },
      });

      const parsed = JSON.parse((interaction.output_text || '{}').trim());
      res.json({
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',
        temperature: ['hot', 'warm', 'cold'].includes(parsed.temperature) ? parsed.temperature : 'warm',
        leadScore: Math.max(1, Math.min(100, Math.round(Number(parsed.leadScore) || 65))),
        nextAction: typeof parsed.nextAction === 'string' ? parsed.nextAction : '',
        objectionRebuttal: typeof parsed.objectionRebuttal === 'string' ? parsed.objectionRebuttal : '',
      });
    } catch (err) {
      const { status, message, isConfig } = formatAiError(err, 'Failed to analyze call.');
      if (!isConfig) console.error('AI call-summary error:', message);
      res.status(status).json({ detail: message });
    }
  });

  // -------- COUNTY RE-ROOF PERMIT SCRAPER (AUTHENTICATED) --------

  app.get('/api/permits/scraper/status', requireFirebaseAuth, (_req, res) => {
    res.json(getScraperStatus());
  });

  app.get('/api/permits/scraper/recent', requireFirebaseAuth, (req, res) => {
    const days = clampLookbackDays(req.query.days ?? 7);
    const rawCounty = typeof req.query.county === 'string' ? req.query.county : 'all';
    const county: CountySourceId | 'all' =
      rawCounty === 'miami-dade' ||
      rawCounty === 'orlando' ||
      rawCounty === 'volusia' ||
      rawCounty === 'seminole'
        ? rawCounty
        : 'all';
    const data = getRecentScrapedPermits({ days, county });
    const status = getScraperStatus();
    res.json({
      ...data,
      total: data.permits.length,
      lastRunAt: status.lastRunAt,
      nextRunAt: status.nextRunAt,
      isRunning: status.isRunning,
    });
  });

  app.post('/api/permits/scraper/run', requireFirebaseAuth, async (req, res) => {
    try {
      const lookbackDays =
        req.body?.lookbackDays !== undefined ? clampLookbackDays(req.body.lookbackDays) : undefined;
      const counties =
        req.body?.counties !== undefined ? sanitizeCounties(req.body.counties) : undefined;
      const run = await runPermitScrape({
        trigger: 'manual',
        lookbackDays,
        counties,
      });
      const recent = getRecentScrapedPermits({ days: run.lookbackDays });
      res.json({
        run,
        status: getScraperStatus(),
        cutoffDate: recent.cutoffDate,
        lookbackDays: recent.lookbackDays,
        permits: recent.permits,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to run permit scraper.';
      const statusCode = message.includes('already running') ? 409 : 502;
      res.status(statusCode).json({ detail: message });
    }
  });

  app.post('/api/permits/scraper/config', requireFirebaseAuth, (req, res) => {
    const patch: {
      autoRunEnabled?: boolean;
      lookbackDays?: number;
      counties?: CountySourceId[];
    } = {};
    if (typeof req.body?.autoRunEnabled === 'boolean') {
      patch.autoRunEnabled = req.body.autoRunEnabled;
    }
    if (req.body?.lookbackDays !== undefined) {
      patch.lookbackDays = clampLookbackDays(req.body.lookbackDays);
    }
    if (req.body?.counties !== undefined) {
      patch.counties = sanitizeCounties(req.body.counties);
    }
    const updated = updateScraperConfig(patch);
    res.json({ config: updated, status: getScraperStatus() });
  });

  // -------- External CRM & Canvassing Tool API Integrations --------

  type IntegrationKind = 'crm' | 'canvassing';

  const getIntegrationEnv = (kind: IntegrationKind) => {
    if (kind === 'crm') {
      return {
        apiKey: (process.env.CRM_API_KEY || '').trim(),
        webhookSecret: (process.env.CRM_WEBHOOK_SECRET || '').trim(),
        apiKeyEnvName: 'CRM_API_KEY',
        webhookSecretEnvName: 'CRM_WEBHOOK_SECRET',
      };
    }
    return {
      apiKey: (process.env.CANVASSING_API_KEY || '').trim(),
      webhookSecret: (process.env.CANVASSING_WEBHOOK_SECRET || '').trim(),
      apiKeyEnvName: 'CANVASSING_API_KEY',
      webhookSecretEnvName: 'CANVASSING_WEBHOOK_SECRET',
    };
  };

  const isPrivateOrUnsafeHost = (hostname: string): boolean => {
    const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!h) return true;
    if (
      h === 'localhost' ||
      h.endsWith('.localhost') ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      h === 'metadata.google.internal' ||
      h === '::1' ||
      h === '0.0.0.0' ||
      h.startsWith('fe80:') ||
      h.startsWith('fc') ||
      h.startsWith('fd')
    ) {
      return true;
    }
    const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (ipv4Match) {
      const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
      if (a === 0 || a === 10 || a === 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a >= 224) return true;
    }
    return false;
  };

  const validateExternalUrl = (raw: unknown): { ok: true; url: URL } | { ok: false; reason: string } => {
    if (typeof raw !== 'string' || !raw.trim()) {
      return { ok: false, reason: 'Endpoint URL is required.' };
    }
    let parsed: URL;
    try {
      parsed = new URL(raw.trim());
    } catch {
      return { ok: false, reason: 'Enter a valid http:// or https:// URL.' };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, reason: 'Only https:// or http:// URLs are allowed.' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reason: 'Embedded credentials in URLs are not permitted.' };
    }
    if (isPrivateOrUnsafeHost(parsed.hostname)) {
      return { ok: false, reason: 'Local, private-network, and metadata addresses are blocked.' };
    }
    return { ok: true, url: parsed };
  };

  const buildAuthHeaders = (
    authType: unknown,
    authHeaderName: unknown,
    apiKey: string,
    webhookSecret: string
  ): Record<string, string> => {
    const headers: Record<string, string> = {};
    const headerName =
      typeof authHeaderName === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(authHeaderName.trim())
        ? authHeaderName.trim()
        : 'X-API-Key';
    if (authType === 'webhook_secret' && webhookSecret) {
      headers[headerName] = webhookSecret;
    } else if (apiKey) {
      if (authType === 'bearer') {
        headers['Authorization'] = `Bearer ${apiKey}`;
      } else if (authType === 'basic') {
        headers['Authorization'] = `Basic ${Buffer.from(apiKey).toString('base64')}`;
      } else {
        headers[headerName] = apiKey;
      }
    }
    return headers;
  };

  const safeEqualSecret = (expected: string, provided: string): boolean => {
    if (!expected || !provided) return false;
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  app.get(
    '/api/integrations/status',
    requireRole('admin', 'manager'),
    (req: RbacRequest, res) => {
      const baseUrl = getRequestBaseUrl(req);
      const crm = getIntegrationEnv('crm');
      const canvassing = getIntegrationEnv('canvassing');
      res.json({
        crm: {
          apiKeyConfigured: Boolean(crm.apiKey),
          webhookSecretConfigured: Boolean(crm.webhookSecret),
          inboundWebhookUrl: `${baseUrl}/api/integrations/crm/webhook`,
          apiKeyEnvName: crm.apiKeyEnvName,
          webhookSecretEnvName: crm.webhookSecretEnvName,
        },
        canvassing: {
          apiKeyConfigured: Boolean(canvassing.apiKey),
          webhookSecretConfigured: Boolean(canvassing.webhookSecret),
          inboundWebhookUrl: `${baseUrl}/api/integrations/canvassing/webhook`,
          apiKeyEnvName: canvassing.apiKeyEnvName,
          webhookSecretEnvName: canvassing.webhookSecretEnvName,
        },
      });
    }
  );

  app.post(
    '/api/integrations/:kind/test',
    requireRole('admin', 'manager'),
    async (req: RbacRequest, res) => {
      const kind = req.params.kind;
      if (kind !== 'crm' && kind !== 'canvassing') {
        res.status(400).json({ detail: 'Unknown integration type.' });
        return;
      }
      const { targetUrl, authType, authHeaderName } = req.body || {};
      const check = validateExternalUrl(targetUrl);
      if (!check.ok) {
        res.status(400).json({ ok: false, httpStatus: 0, latencyMs: 0, message: check.reason });
        return;
      }

      const env = getIntegrationEnv(kind);
      const authHeaders = buildAuthHeaders(authType, authHeaderName, env.apiKey, env.webhookSecret);
      const startedAt = Date.now();
      try {
        const upstream = await fetch(check.url.toString(), {
          method: 'GET',
          headers: {
            Accept: 'application/json, text/plain, */*',
            'User-Agent': 'Renova-PhonePro-CRM/1.0',
            'X-PhonePro-Event': 'connection.test',
            ...authHeaders,
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
        });
        const latencyMs = Date.now() - startedAt;
        const ok = upstream.status >= 200 && upstream.status < 400;
        const hasCred = Boolean(env.apiKey || env.webhookSecret);
        const message = ok
          ? `Endpoint responded HTTP ${upstream.status} in ${latencyMs}ms${hasCred ? ' (authenticated)' : ' (no server key set)'}.`
          : `Endpoint responded HTTP ${upstream.status} in ${latencyMs}ms. Verify URL and server secret (${env.apiKeyEnvName}).`;
        res.json({ ok, httpStatus: upstream.status, latencyMs, message });
      } catch (err) {
        const latencyMs = Date.now() - startedAt;
        res.status(502).json({
          ok: false,
          httpStatus: 0,
          latencyMs,
          message:
            err instanceof Error
              ? `Connection failed: ${err.message.slice(0, 180)}`
              : 'Unable to reach remote API endpoint.',
        });
      }
    }
  );

  app.post(
    '/api/integrations/:kind/push',
    requireRole('admin', 'manager'),
    async (req: RbacRequest, res) => {
      const kind = req.params.kind;
      if (kind !== 'crm' && kind !== 'canvassing') {
        res.status(400).json({ detail: 'Unknown integration type.' });
        return;
      }
      const { webhookUrl, event, payload, authType, authHeaderName } = req.body || {};
      const check = validateExternalUrl(webhookUrl);
      if (!check.ok) {
        res.status(400).json({ ok: false, httpStatus: 0, latencyMs: 0, message: check.reason });
        return;
      }
      const env = getIntegrationEnv(kind);
      const authHeaders = buildAuthHeaders(authType, authHeaderName, env.apiKey, env.webhookSecret);
      const cleanEvent =
        typeof event === 'string' && event.trim() ? event.trim().slice(0, 80) : `${kind}.sync_test`;
      const bodyStr = JSON.stringify({
        event: cleanEvent,
        source: 'renova-phonepro-crm',
        category: kind,
        sentAt: new Date().toISOString(),
        sentBy: req.caller?.displayName || 'Administrator',
        data: payload && typeof payload === 'object' ? payload : {},
      });

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'Renova-PhonePro-CRM/1.0',
        'X-PhonePro-Event': cleanEvent,
        ...authHeaders,
      };
      if (env.webhookSecret) {
        const sig = crypto
          .createHmac('sha256', env.webhookSecret)
          .update(bodyStr, 'utf8')
          .digest('hex');
        headers['X-PhonePro-Signature'] = `sha256=${sig}`;
      }

      const startedAt = Date.now();
      try {
        const upstream = await fetch(check.url.toString(), {
          method: 'POST',
          headers,
          body: bodyStr,
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
        });
        const latencyMs = Date.now() - startedAt;
        const ok = upstream.status >= 200 && upstream.status < 300;
        res.json({
          ok,
          httpStatus: upstream.status,
          latencyMs,
          message: ok
            ? `Webhook delivered (HTTP ${upstream.status}, ${latencyMs}ms).`
            : `Webhook returned HTTP ${upstream.status} (${latencyMs}ms). Check endpoint and auth secret.`,
        });
      } catch (err) {
        const latencyMs = Date.now() - startedAt;
        res.status(502).json({
          ok: false,
          httpStatus: 0,
          latencyMs,
          message:
            err instanceof Error
              ? `Webhook push failed: ${err.message.slice(0, 180)}`
              : 'Unable to deliver webhook.',
        });
      }
    }
  );

  // Inbound webhook receiver for external CRM & Canvassing tools (fail-closed secret check)
  app.post('/api/integrations/:kind/webhook', (req, res) => {
    const kind = req.params.kind;
    if (kind !== 'crm' && kind !== 'canvassing') {
      res.status(404).json({ detail: 'Unknown integration webhook.' });
      return;
    }
    const env = getIntegrationEnv(kind);
    const configuredSecret = env.webhookSecret || env.apiKey;
    if (!configuredSecret) {
      res.status(503).json({
        detail: `Inbound webhook is disabled until ${env.webhookSecretEnvName} or ${env.apiKeyEnvName} is set in Settings > Secrets.`,
      });
      return;
    }

    const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const provided =
      String(req.headers['x-webhook-secret'] || '').trim() ||
      String(req.headers['x-api-key'] || '').trim() ||
      bearer;
    if (!safeEqualSecret(configuredSecret, provided)) {
      res.status(401).json({ detail: 'Invalid or missing webhook secret.' });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    res.status(202).json({
      accepted: true,
      category: kind,
      receivedAt: new Date().toISOString(),
      keysReceived: Object.keys(body).slice(0, 40),
    });
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AutoDialer server listening on http://0.0.0.0:${PORT}`);
    startPermitScraperScheduler();
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
