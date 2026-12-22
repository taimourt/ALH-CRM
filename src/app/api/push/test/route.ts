import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { isPushConfigured, sendPushToUsers } from '@/lib/push-notifications';

export async function POST() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!isPushConfigured()) {
      return NextResponse.json(
        { error: 'Push notifications are not configured on the server (missing VAPID keys).' },
        { status: 503 }
      );
    }

    const result = await sendPushToUsers([user.id], {
      title: '🔔 ALH CRM Push Alerts Active',
      body: 'You will now receive instant alerts when a new lead is assigned to you.',
      url: '/leads',
      tag: 'alh-crm-test',
    });

    return NextResponse.json({
      success: result.sent > 0,
      ...result,
    });
  } catch (error: any) {
    console.error('Test push error:', error);
    return NextResponse.json({ error: 'Failed to send test push notification' }, { status: 500 });
  }
}
