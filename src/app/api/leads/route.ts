import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { assignLeadRoundRobin } from '@/lib/lead-assignment';
import { createCRMNotification } from '@/lib/notifications';
import { sendPushToUsers } from '@/lib/push-notifications';
import { triggerWorkflow } from '@/lib/automation';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const stage = searchParams.get('stage');
  const archived = searchParams.get('archived');
  const nurtureBucket = searchParams.get('nurtureBucket');
  const reason = searchParams.get('reason');
  const serviceCategory = searchParams.get('serviceCategory');
  const agentId = searchParams.get('agentId');

  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const userRole = (user.role || '').toUpperCase().replace(/\s+/g, '_');
    const isAgentOnly = userRole === 'SALES_AGENT' || userRole === 'AGENT';

    const categoryCondition = serviceCategory && serviceCategory !== 'ALL'
      ? serviceCategory === 'CONSTRUCTION'
        ? { serviceCategory: { in: ['CONSTRUCTION_TURNKEY', 'CONSTRUCTION_GREY_STRUCTURE', 'RENOVATION_INTERIOR', 'ARCHITECTURAL_DESIGN'] } }
        : { serviceCategory }
      : {};

    const whereConditions: any = {
      ...(stage ? { stage: stage as any } : {}),
      ...(archived === 'true'
        ? { isArchived: true }
        : archived === 'all'
        ? {}
        : { isArchived: false, NOT: { stage: 'DISQUALIFIED' } }),
      ...(nurtureBucket && nurtureBucket !== 'ALL' ? { nurtureBucket } : {}),
      ...(reason && reason !== 'ALL' ? { disqualifiedReason: reason } : {}),
      ...categoryCondition,
    };

    if (isAgentOnly) {
      // STRICT TENANCY: Sales Agents can ONLY view leads assigned to them.
      // In the archive tab, they can only view their own assigned leads or leads they personally archived.
      if (archived === 'true') {
        whereConditions.OR = [
          { assignedAgentId: user.id },
          { disqualifiedById: user.id },
        ];
      } else {
        whereConditions.assignedAgentId = user.id;
      }
    } else if (agentId && agentId !== 'ALL') {
      // Management can filter by agent or inspect unassigned leads
      whereConditions.assignedAgentId = agentId === 'UNASSIGNED' ? null : agentId;
    }

    const leads = await prisma.lead.findMany({
      where: whereConditions,
      include: {
        assignedAgent: true,
        siteVisits: { include: { property: true } },
        communications: { orderBy: { createdAt: 'desc' }, take: 5 },
        deals: true,
      },
      orderBy: { updatedAt: 'desc' },
    });

    return NextResponse.json(leads);
  } catch (error) {
    console.error('Leads API error:', error);
    return NextResponse.json({ error: 'Failed to fetch leads' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const userRole = (user.role || '').toUpperCase().replace(/\s+/g, '_');
    const isAgentOnly = userRole === 'SALES_AGENT' || userRole === 'AGENT';

    const body = await request.json();

    // Determine initial target agent
    const isExplicitAgent = body.assignedAgentId && body.assignedAgentId !== 'UNASSIGNED' && body.assignedAgentId !== '';
    const isExplicitUnassigned = body.assignedAgentId === 'UNASSIGNED';

    let initialAgentId: string | null = null;
    if (isAgentOnly) {
      // Sales Agents can ONLY create leads assigned directly to themselves
      initialAgentId = user.id;
    } else if (isExplicitAgent) {
      initialAgentId = body.assignedAgentId;
    } else if (isExplicitUnassigned) {
      initialAgentId = null;
    }

    const newLead = await prisma.lead.create({
      data: {
        name: body.name,
        phone: body.phone,
        email: body.email || null,
        stage: body.stage || 'NEW',
        source: body.source || 'WEBSITE',
        score: body.score || 70,
        budgetMin: body.budgetMin ? parseFloat(body.budgetMin) : null,
        budgetMax: body.budgetMax ? parseFloat(body.budgetMax) : null,
        preferredType: body.preferredType || 'RESIDENTIAL_PLOT',
        preferredSize: body.preferredSize || '10 MARLA',
        preferredSociety: body.preferredSociety || 'Kohistan Enclave',
        notes: body.notes || null,
        serviceCategory: body.serviceCategory || 'PROPERTY_PURCHASE',
        coveredAreaSqFt: body.coveredAreaSqFt ? parseFloat(body.coveredAreaSqFt) : null,
        constructionQuality: body.constructionQuality || null,
        estimatedConstructionCost: body.estimatedConstructionCost ? parseFloat(body.estimatedConstructionCost) : null,
        assignedAgentId: initialAgentId,
        assignedAt: initialAgentId ? new Date() : null,
        slaStatus: 'ON_TRACK',
      },
    });

    // If no explicit agent was chosen and not explicitly set to Unassigned, attempt Round-Robin if active
    if (!initialAgentId && !isExplicitUnassigned && !isAgentOnly) {
      try {
        await assignLeadRoundRobin(newLead.id);
      } catch (assignErr) {
        console.error('Auto Round-Robin error on lead create:', assignErr);
      }
    } else if (initialAgentId && initialAgentId !== user.id) {
      // Explicit assignment by management -> notify target sales agent (in-app + PWA push)
      await createCRMNotification({
        userIds: [initialAgentId],
        notifyManagement: false,
        title: '👤 New Lead Assigned to You',
        message: `Lead "${newLead.name}" (${newLead.phone}) was assigned to you by ${user.name || 'Management'}.`,
        type: 'LEAD',
        link: '/leads',
      });
      await sendPushToUsers([initialAgentId], {
        title: '👤 New Lead Assigned to You',
        body: `${newLead.name} (${newLead.phone}) • ${newLead.preferredSociety || 'New Inquiry'}`,
        url: '/leads',
        tag: `lead-assigned-${newLead.id}`,
      });
    }

    // Trigger workflow (WhatsApp greeting, agent task or unassigned manager alert)
    try {
      await triggerWorkflow('NEW_LEAD_CREATED', { leadId: newLead.id });
    } catch (wfErr) {
      console.error('Lead automation workflow error:', wfErr);
    }

    const leadWithAgent = await prisma.lead.findUnique({
      where: { id: newLead.id },
      include: { assignedAgent: true },
    });

    return NextResponse.json(leadWithAgent || newLead);
  } catch (error) {
    console.error('Create Lead error:', error);
    return NextResponse.json({ error: 'Failed to create lead' }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const userRole = (user.role || '').toUpperCase().replace(/\s+/g, '_');
    const isAgentOnly = userRole === 'SALES_AGENT' || userRole === 'AGENT';

    const body = await request.json();
    const {
      id,
      name,
      phone,
      email,
      source,
      score,
      stage,
      notes,
      assignedAgentId,
      serviceCategory,
      coveredAreaSqFt,
      constructionQuality,
      estimatedConstructionCost,
      budgetMin,
      budgetMax,
      preferredSociety,
      preferredSize,
      preferredType,
    } = body;

    const existingLead = await prisma.lead.findUnique({ where: { id } });
    if (!existingLead) return NextResponse.json({ error: 'Lead not found' }, { status: 404 });

    // Sales Agent can only update their own assigned leads and CANNOT reassign to other agents
    if (isAgentOnly && existingLead.assignedAgentId !== user.id) {
      return NextResponse.json({ error: 'Forbidden: You can only update leads assigned to you.' }, { status: 403 });
    }

    const isContactStage = stage && stage !== 'NEW';

    const agentUpdateData =
      !isAgentOnly && assignedAgentId !== undefined
        ? {
            assignedAgentId: assignedAgentId === 'UNASSIGNED' || !assignedAgentId ? null : assignedAgentId,
            assignedAt: assignedAgentId === 'UNASSIGNED' || !assignedAgentId ? null : new Date(),
          }
        : {};

    const updated = await prisma.lead.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name } : {}),
        ...(phone !== undefined ? { phone } : {}),
        ...(email !== undefined ? { email: email || null } : {}),
        ...(source !== undefined ? { source } : {}),
        ...(score !== undefined ? { score: score ? parseInt(score, 10) : 50 } : {}),
        ...(stage ? { stage } : {}),
        ...(notes !== undefined ? { notes } : {}),
        ...(serviceCategory !== undefined ? { serviceCategory } : {}),
        ...(coveredAreaSqFt !== undefined ? { coveredAreaSqFt: coveredAreaSqFt ? parseFloat(coveredAreaSqFt) : null } : {}),
        ...(constructionQuality !== undefined ? { constructionQuality } : {}),
        ...(estimatedConstructionCost !== undefined ? { estimatedConstructionCost: estimatedConstructionCost ? parseFloat(estimatedConstructionCost) : null } : {}),
        ...(budgetMin !== undefined ? { budgetMin: budgetMin ? parseFloat(budgetMin) : null } : {}),
        ...(budgetMax !== undefined ? { budgetMax: budgetMax ? parseFloat(budgetMax) : null } : {}),
        ...(preferredSociety !== undefined ? { preferredSociety } : {}),
        ...(preferredSize !== undefined ? { preferredSize } : {}),
        ...(preferredType !== undefined ? { preferredType } : {}),
        ...agentUpdateData,
        ...(isContactStage ? { lastContactedAt: new Date(), slaStatus: 'ON_TRACK' } : {}),
      },
      include: {
        assignedAgent: true,
      },
    });

    // Notify newly assigned sales agent if assignment changed via PATCH edit
    if (
      updated.assignedAgentId &&
      updated.assignedAgentId !== existingLead.assignedAgentId
    ) {
      await createCRMNotification({
        userIds: [updated.assignedAgentId],
        notifyManagement: false,
        title: '👤 Lead Assigned to You',
        message: `Lead "${updated.name}" (${updated.phone}) was assigned to you by ${user.name || 'Management'}.`,
        type: 'LEAD',
        link: '/leads',
      });
      await sendPushToUsers([updated.assignedAgentId], {
        title: '👤 New Lead Assigned to You',
        body: `${updated.name} (${updated.phone}) assigned by ${user.name || 'Management'}`,
        url: '/leads',
        tag: `lead-assigned-${updated.id}`,
      });
    }

    // Notify on lead update / stage change
    if (stage && stage !== existingLead.stage) {
      await createCRMNotification({
        userIds: updated.assignedAgentId ? [updated.assignedAgentId] : [],
        notifyManagement: true,
        title: `📊 Lead Stage: ${stage.replace(/_/g, ' ')}`,
        message: `Lead "${updated.name}" updated to stage ${stage.replace(/_/g, ' ')}.`,
        type: 'LEAD',
        link: '/leads',
      });
    }

    // If moved to CLOSED_WON or TOKEN, sync to Deal and Commission tables
    if (stage === 'CLOSED_WON' || stage === 'TOKEN') {
      try {
        const existingDeal = await prisma.deal.findFirst({ where: { leadId: id } });
        const dealAmount = existingLead.budgetMax || 15000000;
        const agentId = updated.assignedAgentId || (user ? user.id : (await prisma.user.findFirst({ where: { role: 'SALES_AGENT' } }))?.id);

        let defaultProp = await prisma.property.findFirst();
        if (!defaultProp) {
          defaultProp = await prisma.property.create({
            data: {
              title: `Plot in ${existingLead.preferredSociety || 'Kohistan Enclave'}`,
              size: 10,
              sizeUnit: 'MARLA',
              demandPrice: dealAmount,
              status: 'AVAILABLE',
            },
          });
        }

        if (!existingDeal && agentId) {
          const createdDeal = await prisma.deal.create({
            data: {
              title: `${stage === 'CLOSED_WON' ? 'Closed Deal' : 'Token Booking'} • ${updated.name}`,
              leadId: updated.id,
              propertyId: defaultProp.id,
              agentId: agentId,
              amount: dealAmount,
              tokenAmount: dealAmount * 0.1,
              stage: stage === 'CLOSED_WON' ? 'CLOSED_WON' : 'TOKEN',
              agreedCommission: 1.0,
            },
          });

          if (stage === 'CLOSED_WON') {
            const totalCommission = dealAmount * 0.01;
            await prisma.commission.create({
              data: {
                dealId: createdDeal.id,
                agentId: agentId,
                amount: totalCommission,
                percentage: 1.0,
                totalDealCommission: totalCommission,
                agentShare: totalCommission * 0.7,
                managerShare: totalCommission * 0.15,
                companyShare: totalCommission * 0.15,
                status: 'APPROVED',
              },
            });
          }
        } else if (existingDeal) {
          await prisma.deal.update({
            where: { id: existingDeal.id },
            data: {
              stage: stage === 'CLOSED_WON' ? 'CLOSED_WON' : 'TOKEN',
            },
          });
        }
      } catch (dealSyncErr) {
        console.error('Error syncing deal upon lead stage update:', dealSyncErr);
      }
    }

    return NextResponse.json(updated);
  } catch (error) {
    console.error('Update Lead error:', error);
    return NextResponse.json({ error: 'Failed to update lead' }, { status: 500 });
  }
}
