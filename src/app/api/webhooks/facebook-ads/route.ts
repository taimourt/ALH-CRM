import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { triggerWorkflow } from '@/lib/automation';
import { recordAuditLog } from '@/lib/audit';
import { assignLeadRoundRobin } from '@/lib/lead-assignment';

const META_GRAPH_VERSION = 'v21.0';
const DEFAULT_VERIFY_TOKEN = 'alh_meta_verify_2026';

interface ParsedLeadFields {
  name: string;
  phone: string;
  email: string;
  preferredSociety: string;
  preferredSize: string;
  budgetMax: number | null;
  extraNotes: string[];
}

function normalizePakistanPhone(raw: string): string {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  if (digits.startsWith('0092')) return '0' + digits.slice(4);
  if (digits.startsWith('92') && digits.length >= 12) return '0' + digits.slice(2);
  if (digits.length === 10 && digits.startsWith('3')) return '0' + digits;
  return digits;
}

function parseBudget(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;

  const str = String(raw).toLowerCase().replace(/,/g, '').trim();
  const numMatch = str.match(/(\d+(?:\.\d+)?)/);
  if (!numMatch) return null;

  const num = parseFloat(numMatch[1]);
  if (!Number.isFinite(num)) return null;

  if (str.includes('crore') || /\bcr\b/.test(str)) return Math.round(num * 10000000);
  if (str.includes('lakh') || str.includes('lac')) return Math.round(num * 100000);
  if (/\d\s*k\b/.test(str)) return Math.round(num * 1000);
  return num;
}

function stripQuotesAndTrim(val: string | undefined): string {
  if (!val) return '';
  return val.trim().replace(/^["']|["']$/g, '').trim();
}

async function logWebhookEvent(status: string, details: Record<string, any>) {
  try {
    await recordAuditLog({
      action: 'FACEBOOK_WEBHOOK_EVENT',
      targetType: 'INTEGRATION',
      afterValue: {
        status,
        ...details,
      },
    });
  } catch (err) {
    console.error('[FACEBOOK ADS WEBHOOK] Failed to record AuditLog:', err);
  }
}

function verifyMetaSignature(rawBody: string, signatureHeader: string | null, appSecret: string): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const providedSig = signatureHeader.slice('sha256='.length).trim();
  const expectedSig = crypto.createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex');

  const providedBuf = Buffer.from(providedSig, 'hex');
  const expectedBuf = Buffer.from(expectedSig, 'hex');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function extractLeadFromFieldData(fieldData: any[]): ParsedLeadFields {
  let fullName = '';
  let firstName = '';
  let lastName = '';
  let phone = '';
  let email = '';
  let preferredSociety = '';
  let preferredSize = '';
  let budgetMax: number | null = null;
  const extraNotes: string[] = [];

  for (const field of fieldData) {
    const key = String(field?.name || '').toLowerCase().trim();
    const rawVal = Array.isArray(field?.values) ? field.values[0] : field?.values;
    const val = String(rawVal ?? '').trim();
    if (!val) continue;

    if (key === 'full_name' || key === 'name' || key.includes('full_name')) {
      fullName = val;
    } else if (key === 'first_name') {
      firstName = val;
    } else if (key === 'last_name') {
      lastName = val;
    } else if (
      !fullName &&
      key.includes('name') &&
      !/(company|business|project|society|campaign|ad|page|city|branch|developer)/.test(key)
    ) {
      fullName = val;
    } else if (
      key.includes('phone') ||
      key.includes('mobile') ||
      key.includes('whatsapp') ||
      key.includes('contact_number')
    ) {
      if (!phone) phone = val;
    } else if (key.includes('email')) {
      email = val;
    } else if (
      key.includes('society') ||
      key.includes('project') ||
      key.includes('location') ||
      key.includes('area')
    ) {
      preferredSociety = val;
    } else if (key.includes('size') || key.includes('marla') || key.includes('kanal')) {
      preferredSize = val;
      extraNotes.push(`${field.name}: ${val}`);
    } else if (
      key.includes('budget') ||
      key.includes('price') ||
      key.includes('investment') ||
      key.includes('downpayment') ||
      key.includes('down_payment') ||
      key.includes('afford') ||
      key.includes('deposit')
    ) {
      const parsed = parseBudget(val);
      if (parsed && parsed >= 50000) budgetMax = parsed;
      extraNotes.push(`${field.name}: ${val}`);
    } else {
      extraNotes.push(`${field.name}: ${val}`);
    }
  }

  const name = (fullName || `${firstName} ${lastName}`).trim();

  return {
    name,
    phone,
    email,
    preferredSociety,
    preferredSize,
    budgetMax,
    extraNotes,
  };
}

async function resolveNameFromMetaProfile(
  fieldData: any[],
  pageId: string | undefined,
  accessToken: string
): Promise<{ name: string; lookupError?: string; candidateId?: string }> {
  let candidateId = '';

  for (const field of fieldData) {
    const key = String(field?.name || '').toLowerCase().trim();
    const rawVal = Array.isArray(field?.values) ? field.values[0] : field?.values;
    const val = String(rawVal ?? '').trim();
    if (!val) continue;

    if (key === 'psid' || key === 'sender_id' || key === 'user_id') {
      candidateId = val;
      break;
    }

    if (key.includes('inbox_url')) {
      const match = val.match(/business\.facebook\.com\/latest\/(\d+)/i) || val.match(/[?&](?:psid|selected_item_id)=(\d+)/i);
      if (match?.[1]) {
        candidateId = match[1];
      }
    }
  }

  if (!candidateId) {
    return { name: '', lookupError: 'No psid or inbox_url ID present in Meta field_data' };
  }

  let lastError = '';

  // Attempt 1: Direct profile lookup by PSID/user ID
  try {
    const res = await fetch(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(candidateId)}?fields=name,first_name,last_name`,
      { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' }
    );
    const data = await res.json();
    if (res.ok) {
      const resolved = String(data?.name || `${data?.first_name || ''} ${data?.last_name || ''}`).trim();
      if (resolved) return { name: resolved, candidateId };
    } else if (data?.error?.message) {
      lastError = data.error.message;
    }
  } catch (err: any) {
    lastError = err?.message || 'Profile lookup failed';
  }

  // Attempt 2: Page conversation lookup by user_id (requires pages_messaging)
  if (pageId) {
    try {
      const res = await fetch(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(pageId)}/conversations?user_id=${encodeURIComponent(candidateId)}&fields=participants`,
        { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' }
      );
      const data = await res.json();
      if (res.ok && Array.isArray(data?.data) && data.data.length > 0) {
        const participants: any[] = data.data[0]?.participants?.data || [];
        const prospect = participants.find((p) => String(p?.id) !== String(pageId) && p?.name);
        if (prospect?.name) {
          return { name: String(prospect.name).trim(), candidateId };
        }
      } else if (data?.error?.message) {
        lastError = data.error.message;
      }
    } catch (err: any) {
      lastError = err?.message || lastError;
    }
  }

  return { name: '', candidateId, lookupError: lastError || 'Meta did not return a profile name' };
}

async function fetchMetaLeadDetails(leadgenId: string, accessToken: string) {
  const fields = [
    'id',
    'created_time',
    'ad_id',
    'ad_name',
    'adset_id',
    'adset_name',
    'campaign_id',
    'campaign_name',
    'form_id',
    'is_organic',
    'platform',
    'field_data',
  ].join(',');

  const url = `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(leadgenId)}?fields=${encodeURIComponent(fields)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    cache: 'no-store',
  });

  const data = await res.json();
  if (!res.ok) {
    const errMsg = data?.error?.message || `Meta Graph API returned ${res.status}`;
    throw new Error(errMsg);
  }
  return data;
}

async function upsertLeadAndTriggerWorkflow(params: {
  name: string;
  phone: string;
  email?: string;
  preferredSociety?: string;
  preferredSize?: string;
  budgetMax?: number | null;
  notes: string;
  metaMetadata?: Record<string, any>;
}) {
  const cleanPhone = normalizePakistanPhone(params.phone);
  if (!cleanPhone) {
    throw new Error('Lead is missing a valid phone number');
  }

  const existing = await prisma.lead.findFirst({
    where: { phone: cleanPhone },
  });

  if (existing) {
    return { lead: existing, duplicate: true };
  }

  const lead = await prisma.lead.create({
    data: {
      name: params.name || `Facebook Lead (${cleanPhone})`,
      phone: cleanPhone,
      email: params.email || null,
      source: 'FACEBOOK_ADS',
      stage: 'NEW',
      score: 80,
      preferredSociety: params.preferredSociety || null,
      preferredSize: params.preferredSize || null,
      budgetMax: params.budgetMax ?? null,
      notes: params.notes,
      assignedAgentId: null,
      assignedAt: null,
      slaStatus: 'ON_TRACK',
    },
  });

  try {
    await assignLeadRoundRobin(lead.id);
  } catch (assignErr) {
    console.error('[FACEBOOK ADS] Round-robin assignment error:', assignErr);
  }

  try {
    await triggerWorkflow('NEW_LEAD_CREATED', { leadId: lead.id });
  } catch (wfErr) {
    console.error('[FACEBOOK ADS] Automation workflow error:', wfErr);
  }

  await recordAuditLog({
    action: 'WEBHOOK_LEAD_INGESTED',
    targetType: 'LEAD',
    targetId: lead.id,
    afterValue: {
      source: 'FACEBOOK_ADS',
      leadName: lead.name,
      phone: cleanPhone,
      ...(params.metaMetadata || {}),
    },
  });

  return { lead, duplicate: false };
}

// Meta Webhook Verification Handshake (GET)
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  const expectedToken = stripQuotesAndTrim(process.env.META_VERIFY_TOKEN) || DEFAULT_VERIFY_TOKEN;

  if (mode === 'subscribe' && token === expectedToken) {
    console.log('[FACEBOOK ADS WEBHOOK] Verification challenge passed.');
    return new Response(challenge || 'OK', { status: 200 });
  }

  return new Response('Forbidden', { status: 403 });
}

// Inbound Meta Lead Gen Webhook (POST)
// Supports:
// 1. Official Meta Lead Ads webhook envelope (object: "page", entry[].changes[].value.leadgen_id)
//    -> Fetches full contact details via Meta Graph API using META_PAGE_ACCESS_TOKEN
// 2. Direct JSON / Zapier / Make.com / CRM simulator payloads (flat fields or field_data[])
export async function POST(request: Request) {
  try {
    const rawBody = await request.text();
    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ status: 'error', error: 'Invalid JSON payload' }, { status: 400 });
    }

    const isMetaEnvelope = body?.object === 'page' && Array.isArray(body?.entry);
    const appSecret = stripQuotesAndTrim(process.env.META_APP_SECRET);
    const signatureHeader = request.headers.get('x-hub-signature-256');

    if (appSecret && (signatureHeader || isMetaEnvelope)) {
      const valid = verifyMetaSignature(rawBody, signatureHeader, appSecret);
      if (!valid) {
        console.warn('[FACEBOOK ADS WEBHOOK] Invalid X-Hub-Signature-256 signature.');
        await logWebhookEvent('SIGNATURE_MISMATCH', {
          signaturePresent: Boolean(signatureHeader),
          isMetaEnvelope,
          entryCount: Array.isArray(body?.entry) ? body.entry.length : 0,
          error: signatureHeader
            ? 'X-Hub-Signature-256 did not match META_APP_SECRET. Check App Secret in Vercel.'
            : 'Missing X-Hub-Signature-256 header on Meta page event.',
        });
        return NextResponse.json({ status: 'error', error: 'Invalid webhook signature' }, { status: 403 });
      }
    }

    console.log('[FACEBOOK ADS WEBHOOK RECEIVED]:', JSON.stringify(body));

    // --- Branch 1: Official Meta Leadgen Webhook Envelope ---
    if (isMetaEnvelope) {
      const leadgenEvents: Array<{
        leadgenId: string;
        formId?: string;
        adId?: string;
        pageId?: string;
        createdTime?: number;
      }> = [];

      for (const entry of body.entry) {
        for (const change of entry?.changes || []) {
          if (change?.field === 'leadgen' && change?.value?.leadgen_id) {
            leadgenEvents.push({
              leadgenId: String(change.value.leadgen_id),
              formId: change.value.form_id ? String(change.value.form_id) : undefined,
              adId: change.value.ad_id ? String(change.value.ad_id) : undefined,
              pageId: change.value.page_id ? String(change.value.page_id) : entry.id,
              createdTime: change.value.created_time,
            });
          }
        }
      }

      if (leadgenEvents.length === 0) {
        return NextResponse.json({
          status: 'ignored',
          message: 'No leadgen events found in webhook payload',
        });
      }

      const pageAccessToken = stripQuotesAndTrim(process.env.META_PAGE_ACCESS_TOKEN);
      if (!pageAccessToken) {
        console.error('[FACEBOOK ADS WEBHOOK] META_PAGE_ACCESS_TOKEN is not set. Cannot fetch lead details from Meta Graph API.');
        await logWebhookEvent('MISSING_TOKEN', {
          leadgenIds: leadgenEvents.map((e) => e.leadgenId),
          error: 'META_PAGE_ACCESS_TOKEN environment variable is not configured on the server.',
        });
        return NextResponse.json({
          status: 'configuration_required',
          error: 'META_PAGE_ACCESS_TOKEN environment variable is not configured on the server.',
          receivedLeadgenIds: leadgenEvents.map((e) => e.leadgenId),
        });
      }

      const processed: Array<{ leadgenId: string; leadId: string; leadName: string; duplicate: boolean }> = [];
      const errors: Array<{ leadgenId: string; error: string }> = [];

      for (const evt of leadgenEvents) {
        try {
          const graphLead = await fetchMetaLeadDetails(evt.leadgenId, pageAccessToken);
          const rawFieldData = Array.isArray(graphLead?.field_data) ? graphLead.field_data : [];
          const parsed = extractLeadFromFieldData(rawFieldData);

          if (!parsed.name) {
            const fieldNames = rawFieldData.map((f: any) => f?.name).filter(Boolean);
            const lookup = await resolveNameFromMetaProfile(rawFieldData, evt.pageId, pageAccessToken);
            if (lookup.name) {
              parsed.name = lookup.name;
            } else {
              await logWebhookEvent('NAME_NOT_IN_FORM', {
                leadgenId: evt.leadgenId,
                formId: graphLead.form_id || evt.formId,
                fieldNames,
                candidateId: lookup.candidateId || null,
                error: lookup.lookupError,
              });
            }
          }

          if (!parsed.phone) {
            const fieldNames = Array.isArray(graphLead?.field_data)
              ? graphLead.field_data.map((f: any) => f?.name).filter(Boolean)
              : [];
            const errMsg = `Lead returned from Meta Graph API has no phone number field. Fields received: ${fieldNames.join(', ') || 'none'}`;
            await logWebhookEvent('MISSING_PHONE', {
              leadgenId: evt.leadgenId,
              formId: evt.formId,
              fieldNames,
              error: errMsg,
            });
            errors.push({
              leadgenId: evt.leadgenId,
              error: errMsg,
            });
            continue;
          }

          const metaInfoParts = [
            graphLead.platform ? `Platform: ${graphLead.platform.toUpperCase()}` : null,
            graphLead.campaign_name ? `Campaign: ${graphLead.campaign_name}` : null,
            graphLead.adset_name ? `Ad Set: ${graphLead.adset_name}` : null,
            graphLead.ad_name ? `Ad: ${graphLead.ad_name}` : null,
            `Form ID: ${graphLead.form_id || evt.formId || 'N/A'}`,
            `Leadgen ID: ${evt.leadgenId}`,
          ].filter(Boolean);

          const notes = [
            'Ingested via Meta Lead Ads Webhook',
            ...metaInfoParts,
            ...parsed.extraNotes,
          ].join(' | ');

          const platformLabel = String(graphLead.platform || '').toLowerCase() === 'ig'
            ? 'Instagram'
            : 'Facebook';
          const fallbackName = `${platformLabel} Lead (${normalizePakistanPhone(parsed.phone)})`;

          const { lead, duplicate } = await upsertLeadAndTriggerWorkflow({
            name: parsed.name || fallbackName,
            phone: parsed.phone,
            email: parsed.email,
            preferredSociety: parsed.preferredSociety || undefined,
            preferredSize: parsed.preferredSize || undefined,
            budgetMax: parsed.budgetMax,
            notes,
            metaMetadata: {
              leadgenId: evt.leadgenId,
              formId: graphLead.form_id || evt.formId,
              campaignId: graphLead.campaign_id,
              campaignName: graphLead.campaign_name,
              adId: graphLead.ad_id || evt.adId,
              platform: graphLead.platform,
            },
          });

          processed.push({
            leadgenId: evt.leadgenId,
            leadId: lead.id,
            leadName: lead.name,
            duplicate,
          });
        } catch (err: any) {
          console.error(`[FACEBOOK ADS WEBHOOK] Failed processing leadgen_id ${evt.leadgenId}:`, err);
          await logWebhookEvent('GRAPH_API_ERROR', {
            leadgenId: evt.leadgenId,
            formId: evt.formId,
            pageId: evt.pageId,
            error: err?.message || 'Unknown error',
          });
          errors.push({ leadgenId: evt.leadgenId, error: err?.message || 'Unknown error' });
        }
      }

      return NextResponse.json({
        status: errors.length === 0 ? 'success' : processed.length > 0 ? 'partial' : 'error',
        processedCount: processed.length,
        errorCount: errors.length,
        processed,
        errors,
      });
    }

    // --- Branch 2: Direct JSON / Zapier / Make.com / Simulator Payload ---
    let name = body.name || body.fullName || '';
    let phone = body.phone || body.phoneNumber || '';
    let email = body.email || '';
    let preferredSociety = body.preferredSociety || body.society || '';
    let preferredSize = body.preferredSize || body.size || '';
    let budgetMax = parseBudget(body.budgetMax);
    let notes = body.notes || 'Ingested via Facebook / Instagram Lead Ads Webhook';

    if (Array.isArray(body.field_data)) {
      const parsed = extractLeadFromFieldData(body.field_data);
      if (!name) name = parsed.name;
      if (!phone) phone = parsed.phone;
      if (!email) email = parsed.email;
      if (!preferredSociety) preferredSociety = parsed.preferredSociety;
      if (!preferredSize) preferredSize = parsed.preferredSize;
      if (budgetMax === null) budgetMax = parsed.budgetMax;
      if (parsed.extraNotes.length > 0) notes += ` | ${parsed.extraNotes.join(' | ')}`;
    }

    if (!phone) {
      return NextResponse.json(
        { status: 'error', error: 'Missing required phone number in webhook payload.' },
        { status: 400 }
      );
    }

    const metaParts = [
      body.campaign_name ? `Campaign: ${body.campaign_name}` : null,
      body.ad_name ? `Ad: ${body.ad_name}` : null,
      `Ad Form: ${body.form_id || body.ad_id || 'Lead Form'}`,
    ].filter(Boolean);

    const { lead, duplicate } = await upsertLeadAndTriggerWorkflow({
      name: name || `Facebook Lead (${normalizePakistanPhone(phone)})`,
      phone,
      email,
      preferredSociety: preferredSociety || undefined,
      preferredSize: preferredSize || undefined,
      budgetMax,
      notes: `${notes} (${metaParts.join(' | ')})`,
      metaMetadata: {
        formId: body.form_id,
        adId: body.ad_id,
        campaignName: body.campaign_name,
      },
    });

    return NextResponse.json({
      status: 'success',
      message: duplicate
        ? 'Duplicate lead skipped (already exists in pipeline)'
        : 'Meta Lead processed successfully into pipeline',
      duplicate,
      leadId: lead.id,
      leadName: lead.name,
      stage: lead.stage,
    });
  } catch (error: any) {
    console.error('Facebook Ads Webhook Error:', error);
    return NextResponse.json({ status: 'error', error: error.message }, { status: 500 });
  }
}
