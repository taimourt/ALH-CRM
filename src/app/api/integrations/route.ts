import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export async function GET() {
  try {
    // Return connectors status list & recent lead sources summary
    const [googleSheetsLeadsCount, googleAdsLeadsCount, facebookAdsLeadsCount, whatsappLeadsCount, totalLeadsCount] =
      await Promise.all([
        prisma.lead.count({ where: { source: 'GOOGLE_SHEETS' } }),
        prisma.lead.count({ where: { source: 'GOOGLE_ADS' } }),
        prisma.lead.count({ where: { source: { in: ['FACEBOOK_ADS', 'FACEBOOK', 'META_ADS', 'INSTAGRAM'] } } }),
        prisma.lead.count({ where: { source: 'WHATSAPP' } }),
        prisma.lead.count(),
      ]);

    const metaConfig = {
      verifyTokenConfigured: Boolean(process.env.META_VERIFY_TOKEN),
      pageAccessTokenConfigured: Boolean(process.env.META_PAGE_ACCESS_TOKEN),
      appSecretConfigured: Boolean(process.env.META_APP_SECRET),
    };

    const connectors = [
      {
        id: 'google-sheets',
        name: 'Google Sheets API Lead Sync Connector',
        category: 'LEAD_IMPORT',
        status: 'CONNECTED',
        lastSync: new Date().toISOString(),
        ingestedLeads: googleSheetsLeadsCount,
        description: 'Auto-ingests new leads from Google Sheets, deduplicates phone numbers, and triggers CRM workflows.',
      },
      {
        id: 'google-ads',
        name: 'Google Ads Lead Form Webhook',
        category: 'MARKETING',
        status: 'ACTIVE',
        ingestedLeads: googleAdsLeadsCount,
        description: 'Receives instant lead form submissions from Google Ads.',
      },
      {
        id: 'whatsapp-business',
        name: 'Official WhatsApp Business Graph API Abstraction',
        category: 'COMMUNICATION',
        status: 'CONNECTED',
        lastSync: new Date().toISOString(),
        ingestedLeads: whatsappLeadsCount,
        description: 'Sends automated WhatsApp greetings, site visit reminders, and payment alerts.',
      },
      {
        id: 'facebook-lead-ads',
        name: 'Facebook Lead Ads Webhook Integration',
        category: 'MARKETING',
        status: metaConfig.pageAccessTokenConfigured ? 'CONNECTED' : 'SETUP_REQUIRED',
        ingestedLeads: facebookAdsLeadsCount,
        metaConfig,
        description: 'Receives instant lead ads webhooks from Meta Page forms and fetches full contact fields via Graph API.',
      },
      {
        id: 'zameen-graana',
        name: 'Zameen.com & Graana Portal Webhook Importer',
        category: 'PORTAL_SYNC',
        status: 'ACTIVE',
        description: 'Ingests inquiries submitted on Pakistani property portals.',
      },
    ];

    return NextResponse.json({ connectors, totalLeadsCount });
  } catch (error) {
    console.error('Integrations API error:', error);
    return NextResponse.json({ error: 'Failed to fetch integrations status' }, { status: 500 });
  }
}
