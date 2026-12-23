import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';

const META_GRAPH_VERSION = 'v21.0';

function stripQuotesAndTrim(val: string | undefined): string {
  if (!val) return '';
  return val.trim().replace(/^["']|["']$/g, '').trim();
}

export async function GET() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const rawToken = process.env.META_PAGE_ACCESS_TOKEN || '';
    const token = stripQuotesAndTrim(rawToken);
    const rawSecret = process.env.META_APP_SECRET || '';
    const secret = stripQuotesAndTrim(rawSecret);
    const rawVerify = process.env.META_VERIFY_TOKEN || '';
    const verifyToken = stripQuotesAndTrim(rawVerify);

    const envCheck = {
      pageAccessTokenSet: Boolean(token),
      pageAccessTokenLooksValid: token.startsWith('EAA') && token.length > 80,
      pageAccessTokenHadExtraChars: rawToken !== token,
      appSecretSet: Boolean(secret),
      appSecretHadExtraChars: rawSecret !== secret,
      verifyTokenSet: Boolean(verifyToken),
      verifyTokenHadExtraChars: rawVerify !== verifyToken,
    };

    const diagnostics: {
      page: { ok: boolean; id?: string; name?: string; error?: string };
      subscribedApps: { ok: boolean; apps?: any[]; leadgenSubscribed?: boolean; error?: string };
      leadForms: { ok: boolean; forms?: any[]; error?: string };
    } = {
      page: { ok: false },
      subscribedApps: { ok: false },
      leadForms: { ok: false },
    };

    if (token) {
      try {
        const meRes = await fetch(
          `https://graph.facebook.com/${META_GRAPH_VERSION}/me?fields=id,name`,
          { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' }
        );
        const meData = await meRes.json();
        if (meRes.ok && meData?.id) {
          diagnostics.page = { ok: true, id: meData.id, name: meData.name };

          // Check subscribed_apps on this Page
          try {
            const subRes = await fetch(
              `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(meData.id)}/subscribed_apps?fields=id,name,subscribed_fields`,
              { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' }
            );
            const subData = await subRes.json();
            if (subRes.ok && Array.isArray(subData?.data)) {
              const leadgenSubscribed = subData.data.some(
                (app: any) =>
                  Array.isArray(app?.subscribed_fields) &&
                  app.subscribed_fields.includes('leadgen')
              );
              diagnostics.subscribedApps = {
                ok: true,
                apps: subData.data.map((a: any) => ({
                  id: a.id,
                  name: a.name,
                  subscribed_fields: a.subscribed_fields || [],
                })),
                leadgenSubscribed,
              };
            } else {
              diagnostics.subscribedApps = {
                ok: false,
                error: subData?.error?.message || `HTTP ${subRes.status}`,
              };
            }
          } catch (err: any) {
            diagnostics.subscribedApps = { ok: false, error: err?.message || 'Fetch failed' };
          }

          // Check leadgen_forms on this Page
          try {
            const formRes = await fetch(
              `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(meData.id)}/leadgen_forms?fields=id,name,status,leads_count&limit=10`,
              { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' }
            );
            const formData = await formRes.json();
            if (formRes.ok && Array.isArray(formData?.data)) {
              diagnostics.leadForms = {
                ok: true,
                forms: formData.data,
              };
            } else {
              diagnostics.leadForms = {
                ok: false,
                error: formData?.error?.message || `HTTP ${formRes.status}`,
              };
            }
          } catch (err: any) {
            diagnostics.leadForms = { ok: false, error: err?.message || 'Fetch failed' };
          }
        } else {
          diagnostics.page = {
            ok: false,
            error: meData?.error?.message || `HTTP ${meRes.status}`,
          };
        }
      } catch (err: any) {
        diagnostics.page = { ok: false, error: err?.message || 'Network error calling Meta Graph API' };
      }
    } else {
      diagnostics.page = { ok: false, error: 'META_PAGE_ACCESS_TOKEN is not set on this server.' };
    }

    const recentEvents = await prisma.auditLog.findMany({
      where: {
        action: { in: ['FACEBOOK_WEBHOOK_EVENT', 'WEBHOOK_LEAD_INGESTED'] },
      },
      orderBy: { createdAt: 'desc' },
      take: 15,
      select: {
        id: true,
        action: true,
        targetId: true,
        afterValue: true,
        createdAt: true,
      },
    });

    const parsedEvents = recentEvents.map((e) => {
      let data: any = null;
      try {
        data = e.afterValue ? JSON.parse(e.afterValue) : null;
      } catch {
        data = e.afterValue;
      }
      return { id: e.id, action: e.action, targetId: e.targetId, createdAt: e.createdAt, data };
    });

    const roundRobinSetting = await prisma.systemSetting.findUnique({
      where: { key: 'ROUND_ROBIN_LEAD_DISTRIBUTION' },
      select: { value: true },
    });
    let roundRobinEnabled = true;
    try {
      const parsed = roundRobinSetting?.value ? JSON.parse(roundRobinSetting.value) : null;
      if (parsed && typeof parsed.enabled === 'boolean') roundRobinEnabled = parsed.enabled;
    } catch {}

    return NextResponse.json({
      envCheck,
      diagnostics,
      roundRobinEnabled,
      recentEvents: parsedEvents,
    });
  } catch (err: any) {
    console.error('Facebook diagnostics error:', err);
    return NextResponse.json({ error: err?.message || 'Failed to run diagnostics' }, { status: 500 });
  }
}
