import webpush from 'web-push';
import { prisma } from '@/lib/db';

export interface PushNotificationPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

let vapidInitialized = false;

function getVapidConfig() {
  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY?.trim() || '';
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim() || '';
  const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:admin@asadlandholdings.com';
  return { publicKey, privateKey, subject };
}

export function isPushConfigured(): boolean {
  const { publicKey, privateKey } = getVapidConfig();
  return Boolean(publicKey && privateKey);
}

function ensureVapidConfigured(): boolean {
  const { publicKey, privateKey, subject } = getVapidConfig();
  if (!publicKey || !privateKey) {
    return false;
  }
  if (!vapidInitialized) {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    vapidInitialized = true;
  }
  return true;
}

/**
 * Send a Web Push notification to all registered PWA devices for the given users.
 * Automatically prunes expired/revoked subscriptions (HTTP 404/410).
 * Never throws so caller workflows (like lead assignment) are never blocked.
 */
export async function sendPushToUsers(
  userIds: (string | null | undefined)[],
  payload: PushNotificationPayload
): Promise<{ sent: number; failed: number; removed: number; skipped?: string }> {
  try {
    if (!ensureVapidConfigured()) {
      console.warn('[Web Push] VAPID keys are not configured. Skipping push delivery.');
      return { sent: 0, failed: 0, removed: 0, skipped: 'VAPID_NOT_CONFIGURED' };
    }

    const cleanIds = Array.from(
      new Set(userIds.filter((id): id is string => Boolean(id && id !== 'system' && id !== 'unassigned')))
    );

    if (cleanIds.length === 0) {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const subscriptions = await prisma.pushSubscription.findMany({
      where: { userId: { in: cleanIds } },
    });

    if (subscriptions.length === 0) {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const bodyString = JSON.stringify({
      title: payload.title,
      body: payload.body,
      url: payload.url || '/leads',
      tag: payload.tag || 'alh-crm-lead',
    });

    let sent = 0;
    let failed = 0;
    const staleEndpoints: string[] = [];

    await Promise.allSettled(
      subscriptions.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: {
                p256dh: sub.p256dh,
                auth: sub.auth,
              },
            },
            bodyString,
            { TTL: 86400, urgency: 'high' }
          );
          sent += 1;
        } catch (err: any) {
          failed += 1;
          const statusCode = err?.statusCode;
          if (statusCode === 404 || statusCode === 410) {
            staleEndpoints.push(sub.endpoint);
          } else {
            console.error(`[Web Push] Delivery failed for ${sub.endpoint}:`, err?.message || err);
          }
        }
      })
    );

    if (staleEndpoints.length > 0) {
      await prisma.pushSubscription
        .deleteMany({ where: { endpoint: { in: staleEndpoints } } })
        .catch(() => {});
    }

    return { sent, failed, removed: staleEndpoints.length };
  } catch (err: any) {
    console.error('[Web Push] Unexpected error:', err?.message || err);
    return { sent: 0, failed: 0, removed: 0, skipped: err?.message || 'ERROR' };
  }
}
