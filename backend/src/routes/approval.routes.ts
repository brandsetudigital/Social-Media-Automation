import { Router, Response } from 'express';
import { AuthRequest, authenticateToken, requireAdmin } from '../middleware/auth.middleware';
import prisma from '../prisma';
import { AuditService } from '../services/AuditService';
import { NotificationService } from '../services/NotificationService';
import { PublishingService } from '../services/PublishingService';

const router = Router();

function getKnownSocialAccountDetails(businessName: string, platform: string) {
  const name = (businessName || '').toLowerCase();
  const isAirawati = name.includes('airawati');
  const isPropBabu = name.includes('property babu');
  const isPanna = name.includes('panna');
  const isCocodan = name.includes('cocodan');
  const isBrandSetu = name.includes('brandsetu');

  if (platform === 'INSTAGRAM') {
    if (isAirawati) return { accountId: '17841446137902662', accountName: '@airawatifashions (Airawati Fashions)' };
    if (isPropBabu) return { accountId: '17841449083241879', accountName: '@propertybabu (Property Babu)' };
    if (isPanna) return { accountId: '17841461043662339', accountName: '@pannasweetsindore (Panna Sweets & Restaurant)' };
    if (isCocodan) return { accountId: '17841440788234966', accountName: '@hotel__cocodan (Hotel Cocodan)' };
    if (isBrandSetu) return { accountId: '17841479535088692', accountName: '@brandsetudigital (BrandSetu Digital)' };
    return { accountId: `acc_ig_${Date.now()}`, accountName: `${businessName} (Instagram)` };
  }

  if (platform === 'FACEBOOK') {
    if (isAirawati) return { accountId: '122095747568993917', accountName: 'Airawati fashions' };
    if (isPropBabu) return { accountId: '122101064349278583', accountName: '@propertybabu (Property Babu)' };
    if (isPanna) return { accountId: '561414760858271', accountName: '@pannasweetsrestaurant (Panna Sweets & Restaurant)' };
    if (isCocodan) return { accountId: '1325402517319139', accountName: 'Hotel cocodan' };
    if (isBrandSetu) return { accountId: '122146725447159763', accountName: 'BrandSetu Digital (Facebook Page)' };
    return { accountId: `acc_fb_${Date.now()}`, accountName: `${businessName} (Facebook)` };
  }

  if (platform === 'GOOGLE_BUSINESS') {
    if (isPropBabu) return { accountId: '2359884925523845124', accountName: '@propertybabu (Property Babu - Google Maps)' };
    if (isBrandSetu) return { accountId: '4475899898765251271', accountName: '@brandsetudigital (BrandSetu Digital)' };
    if (name.includes('swastik')) return { accountId: '17351278565741155079', accountName: '@swastikthal (Swastik Thal - Google Maps)' };
    if (name.includes('panna')) return { accountId: '8473854511257071766', accountName: '@pannasweets (Panna Sweets - Google Maps)' };
    if (name.includes('about us')) return { accountId: '13634092792569209757', accountName: '@aboutusthefamilystore (About Us - Google Maps)' };
    if (name.includes('7th cloud')) return { accountId: '1350171775561702559', accountName: '@7thcloudresorts (7th Cloud Resorts - Google Maps)' };
    if (name.includes('dagur')) return { accountId: '4124265293265226187', accountName: '@dagurinfrarealitypvtltd (DagurInfra - Google Maps)' };
    if (name.includes('microbhumi')) return { accountId: '14128130160644012570', accountName: '@microbhumi (Microbhumi - Google Maps)' };
    if (name.includes('radha')) return { accountId: '2470688750552893176', accountName: '@radhakirasoi (Radha Ki Rasoi - Google Maps)' };
    return { accountId: '17351278565741155079', accountName: `${businessName} (Google Maps)` };
  }

  return { accountId: `${platform.toLowerCase()}_${Date.now()}`, accountName: `@${name.replace(/[^a-z0-9]/g, '')}` };
}

// GET pending approvals (Admin view)
router.get('/pending', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { clientId } = req.query;

    const pending = await prisma.approvalRequest.findMany({
      where: {
        status: { in: ['PENDING', 'CHANGES_REQUESTED'] },
        ...((clientId && clientId !== 'ALL' && clientId !== 'undefined' && clientId !== 'null') ? { contentItem: { clientId: clientId as string } } : {}),
      },
      include: {
        contentItem: {
          include: {
            client: { select: { id: true, businessName: true, category: true, logo: true } },
            variants: true,
            driveFile: true,
          },
        },
        requestedBy: { select: { name: true, email: true, role: true } },
      },
      orderBy: { requestedAt: 'desc' },
    });

    pending.forEach((p) => {
      if (p.contentItem?.thumbnailUrl?.startsWith('blob:')) {
        p.contentItem.thumbnailUrl = p.contentItem.mediaUrl;
        prisma.contentItem.update({
          where: { id: p.contentItem.id },
          data: { thumbnailUrl: p.contentItem.mediaUrl },
        }).catch(() => {});
      }
    });

    return res.json(pending);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// POST Approve content (Admin only)
router.post('/:id/approve', authenticateToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params; // ApprovalRequest ID or ContentItem ID
    const { feedbackNote, publishMode: reqPublishMode } = req.body;

    let approval = await prisma.approvalRequest.findFirst({
      where: { OR: [{ id }, { contentItemId: id }] },
      include: { contentItem: { include: { client: true, variants: true } } },
    });

    if (!approval) {
      const item = await prisma.contentItem.findUnique({
        where: { id },
        include: { client: true, variants: true },
      });
      if (!item) return res.status(404).json({ error: 'Content item or approval request not found' });

      approval = await prisma.approvalRequest.create({
        data: {
          contentItemId: item.id,
          requestedById: req.user?.id || 'admin',
          status: 'PENDING',
          feedbackNote: feedbackNote || 'Approved directly by Admin',
        },
        include: { contentItem: { include: { client: true, variants: true } } },
      });
    }

    // Parse scheduling metadata from submission if available
    let scheduleMeta: any = null;
    try {
      if (approval.feedbackNote && approval.feedbackNote.startsWith('{')) {
        scheduleMeta = JSON.parse(approval.feedbackNote);
      }
    } catch {
      // not JSON
    }

    // Update approval record
    await prisma.approvalRequest.update({
      where: { id: approval.id },
      data: {
        status: 'APPROVED',
        feedbackNote: feedbackNote || 'Approved by Admin',
        reviewedById: req.user?.id,
        reviewedAt: new Date(),
      },
    });

    // CRITICAL FIX: Mark contentItem as APPROVED immediately so PublishingService does not block immediate publication
    await prisma.contentItem.update({
      where: { id: approval.contentItemId },
      data: { status: 'APPROVED' },
    });

    const targetPlatforms = (scheduleMeta?.platforms && scheduleMeta.platforms.length > 0)
      ? scheduleMeta.platforms
      : (approval.contentItem?.variants && approval.contentItem.variants.length > 0)
      ? [...new Set(approval.contentItem.variants.map((v: any) => v.platform))]
      : ['INSTAGRAM', 'FACEBOOK'];

    const existingSched = await prisma.scheduledPost.findFirst({
      where: { contentItemId: approval.contentItemId },
    });

    const scheduledDate = scheduleMeta?.scheduledAt
      ? new Date(scheduleMeta.scheduledAt)
      : existingSched?.scheduledAt
      ? existingSched.scheduledAt
      : new Date(Date.now() + 86400000);

    const publishMode = reqPublishMode || scheduleMeta?.publishMode || 'SCHEDULED';

    let finalStatus = 'SCHEDULED';
    let responseMsg = `Content approved and scheduled for ${approval.contentItem.client.businessName}`;

    if (publishMode === 'IMMEDIATE') {
      // 1. Publish immediately to all selected platforms
      let allSuccess = true;
      let lastFailureMsg = '';

      for (const plat of targetPlatforms) {
        let socialAccount = await prisma.socialAccount.findFirst({
          where: { clientId: approval.contentItem.clientId, platform: plat },
        });

        const knownDetails = getKnownSocialAccountDetails(approval.contentItem.client.businessName, plat);
        const isGmb = plat === 'GOOGLE_BUSINESS';
        const defaultToken = isGmb
          ? (process.env.GOOGLE_BUSINESS_ACCESS_TOKEN || '')
          : (process.env.META_DEFAULT_ACCESS_TOKEN || '');

        if (!socialAccount) {
          socialAccount = await prisma.socialAccount.create({
            data: {
              clientId: approval.contentItem.clientId,
              platform: plat,
              accountName: knownDetails.accountName,
              accountId: knownDetails.accountId,
              status: 'CONNECTED',
              accessToken: defaultToken,
              tokenExpiresAt: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
            },
          });
        } else if (socialAccount.accountId.startsWith('acc_') || socialAccount.status !== 'CONNECTED') {
          // Auto-heal account ID and status if invalid
          socialAccount = await prisma.socialAccount.update({
            where: { id: socialAccount.id },
            data: {
              accountId: (!knownDetails.accountId.startsWith('acc_') ? knownDetails.accountId : socialAccount.accountId),
              accountName: knownDetails.accountName,
              status: 'CONNECTED',
            },
          });
        }

        const idempotencyKey = `sched_now_${approval.contentItem.clientId}_${approval.contentItemId}_${plat}_${Date.now()}`;
        const post = await prisma.scheduledPost.create({
          data: {
            clientId: approval.contentItem.clientId,
            contentItemId: approval.contentItemId,
            platform: plat,
            socialAccountId: socialAccount.id,
            scheduledAt: new Date(),
            status: 'SCHEDULED',
            idempotencyKey,
          },
        });

        const pubResult = await PublishingService.executePublish(post.id);
        if (!pubResult.success) {
          allSuccess = false;
          lastFailureMsg = pubResult.message;
          await prisma.scheduledPost.update({
            where: { id: post.id },
            data: { status: 'FAILED', lastError: pubResult.message },
          }).catch(() => {});
        }
      }

      if (allSuccess) {
        finalStatus = 'PUBLISHED';
        responseMsg = `Approved! Creative published live across connected accounts (${targetPlatforms.join(', ')}).`;
      } else {
        finalStatus = 'FAILED';
        responseMsg = `Approved, but live publishing failed: ${lastFailureMsg}`;
      }
    } else if (publishMode === 'SCHEDULED' || scheduledDate) {
      // 2. Create ScheduledPost entries for Calendar view across all selected platforms
      for (const plat of targetPlatforms) {
        let socialAccount = await prisma.socialAccount.findFirst({
          where: { clientId: approval.contentItem.clientId, platform: plat },
        });

        const knownDetails = getKnownSocialAccountDetails(approval.contentItem.client.businessName, plat);
        const defaultToken = plat === 'GOOGLE_BUSINESS'
          ? (process.env.GOOGLE_BUSINESS_ACCESS_TOKEN || '')
          : (process.env.META_DEFAULT_ACCESS_TOKEN || '');

        if (!socialAccount) {
          socialAccount = await prisma.socialAccount.create({
            data: {
              clientId: approval.contentItem.clientId,
              platform: plat,
              accountName: knownDetails.accountName,
              accountId: knownDetails.accountId,
              status: 'CONNECTED',
              accessToken: defaultToken,
              tokenExpiresAt: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
            },
          });
        } else if (socialAccount.accountId.startsWith('acc_') || socialAccount.status !== 'CONNECTED') {
          socialAccount = await prisma.socialAccount.update({
            where: { id: socialAccount.id },
            data: {
              accountId: (!knownDetails.accountId.startsWith('acc_') ? knownDetails.accountId : socialAccount.accountId),
              accountName: knownDetails.accountName,
              status: 'CONNECTED',
            },
          });
        }

        const idempotencyKey = `sched_${approval.contentItem.clientId}_${approval.contentItemId}_${plat}_${scheduledDate.getTime()}`;
        await prisma.scheduledPost.upsert({
          where: { idempotencyKey },
          update: { scheduledAt: scheduledDate, status: 'SCHEDULED' },
          create: {
            clientId: approval.contentItem.clientId,
            contentItemId: approval.contentItemId,
            platform: plat,
            socialAccountId: socialAccount.id,
            scheduledAt: scheduledDate,
            status: 'SCHEDULED',
            idempotencyKey,
          },
        });
      }

      finalStatus = 'SCHEDULED';
      responseMsg = `Approved! Post scheduled on Agency Calendar for ${scheduledDate.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })} across ${targetPlatforms.join(', ')}.`;
    } else {
      // 3. Fallback: Add to client content queue for auto-scheduling cycles
      await prisma.contentQueueItem.upsert({
        where: { contentItemId: approval.contentItemId },
        update: {
          contentType: approval.contentItem.contentType,
        },
        create: {
          clientId: approval.contentItem.clientId,
          contentItemId: approval.contentItemId,
          contentType: approval.contentItem.contentType,
          priority: 0,
        },
      });
    }

    // Update content item status
    await prisma.contentItem.update({
      where: { id: approval.contentItemId },
      data: { status: finalStatus },
    });

    // Notify SMM team
    await NotificationService.create({
      userRole: 'SMM',
      clientId: approval.contentItem.clientId,
      type: 'SYSTEM',
      title: 'Content Approved ✓',
      message: `Admin approved "${approval.contentItem.title}" for ${approval.contentItem.client.businessName}. ${responseMsg}`,
    });

    await AuditService.logAction({
      actorName: req.user?.name || 'Admin',
      actorRole: 'ADMIN',
      action: 'APPROVE_CONTENT',
      entityType: 'CONTENT',
      entityId: approval.contentItemId,
      clientId: approval.contentItem.clientId,
      details: { title: approval.contentItem.title, publishMode, scheduledAt: scheduleMeta?.scheduledAt, targetPlatforms },
    });

    return res.json({ message: responseMsg });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// POST Request changes (Admin only)
router.post('/:id/request-changes', authenticateToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { comment } = req.body;

    if (!comment) {
      return res.status(400).json({ error: 'Feedback comment is required when requesting changes' });
    }

    const approval = await prisma.approvalRequest.findFirst({
      where: { OR: [{ id }, { contentItemId: id }] },
      include: { contentItem: { include: { client: true } } },
    });

    if (!approval) return res.status(404).json({ error: 'Approval request not found' });

    await prisma.approvalRequest.update({
      where: { id: approval.id },
      data: {
        status: 'CHANGES_REQUESTED',
        feedbackNote: comment,
        reviewedById: req.user?.id,
        reviewedAt: new Date(),
      },
    });

    await prisma.contentItem.update({
      where: { id: approval.contentItemId },
      data: { status: 'CHANGES_REQUESTED' },
    });

    // Notify SMM
    await NotificationService.create({
      userRole: 'SMM',
      clientId: approval.contentItem.clientId,
      type: 'CONTENT_CHANGES_REQUESTED',
      title: `Changes Requested: ${approval.contentItem.client.businessName}`,
      message: `Admin feedback on "${approval.contentItem.title}": "${comment}"`,
    });

    await AuditService.logAction({
      actorName: req.user?.name || 'Admin',
      actorRole: 'ADMIN',
      action: 'REQUEST_CHANGES',
      entityType: 'CONTENT',
      entityId: approval.contentItemId,
      clientId: approval.contentItem.clientId,
      details: { comment },
    });

    return res.json({ message: 'Changes requested successfully' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// POST Reject content (Admin only)
router.post('/:id/reject', authenticateToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { comment } = req.body;

    const approval = await prisma.approvalRequest.findFirst({
      where: { OR: [{ id }, { contentItemId: id }] },
      include: { contentItem: { include: { client: true } } },
    });

    if (!approval) return res.status(404).json({ error: 'Approval request not found' });

    await prisma.approvalRequest.update({
      where: { id: approval.id },
      data: {
        status: 'REJECTED',
        feedbackNote: comment || 'Rejected by Admin',
        reviewedById: req.user?.id,
        reviewedAt: new Date(),
      },
    });

    await prisma.contentItem.update({
      where: { id: approval.contentItemId },
      data: { status: 'REJECTED' },
    });

    await NotificationService.create({
      userRole: 'SMM',
      clientId: approval.contentItem.clientId,
      type: 'CONTENT_REJECTED',
      title: `Content Rejected: ${approval.contentItem.title}`,
      message: `Admin rejected creative for ${approval.contentItem.client.businessName}.`,
    });

    await AuditService.logAction({
      actorName: req.user?.name || 'Admin',
      actorRole: 'ADMIN',
      action: 'REJECT_CONTENT',
      entityType: 'CONTENT',
      entityId: approval.contentItemId,
      clientId: approval.contentItem.clientId,
      details: { comment },
    });

    return res.json({ message: 'Content rejected' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
