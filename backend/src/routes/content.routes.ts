import { Router, Response } from 'express';
import { AuthRequest, authenticateToken } from '../middleware/auth.middleware';
import prisma from '../prisma';
import { AuditService } from '../services/AuditService';
import { NotificationService } from '../services/NotificationService';
import { CreativeAuditService } from '../services/CreativeAuditService';
import { LiveMetricsService } from '../services/LiveMetricsService';
import path from 'path';
import fs from 'fs';

const router = Router();

// GET content inbox items with filtering
router.get('/inbox', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { clientId, status, contentType, search } = req.query;

    const where: any = {};
    if (clientId && clientId !== 'ALL' && clientId !== 'undefined' && clientId !== 'null') {
      where.clientId = clientId as string;
    }
    if (status && status !== 'ALL') where.status = status as string;
    if (contentType && contentType !== 'ALL') where.contentType = contentType as string;
    if (search) {
      where.OR = [
        { title: { contains: search as string } },
        { driveFile: { filename: { contains: search as string } } },
      ];
    }

    // Auto-sync real published Instagram media for this client if requested
    const cleanClientId = clientId && clientId !== 'ALL' && clientId !== 'undefined' && clientId !== 'null' ? (clientId as string) : undefined;
    await LiveMetricsService.syncLiveMediaForClient(cleanClientId).catch(() => {});

    const items = await prisma.contentItem.findMany({
      where,
      include: {
        client: {
          select: { id: true, businessName: true, category: true, logo: true, brandColors: true, approvalRequired: true },
        },
        driveFile: true,
        variants: true,
        approvalRequests: {
          include: {
            reviewedBy: { select: { id: true, name: true, role: true } },
          },
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
        scheduledPosts: {
          include: {
            socialAccount: { select: { accountName: true, platform: true } },
            publishingLogs: { orderBy: { executedAt: 'desc' }, take: 1 },
          },
          orderBy: { scheduledAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Auto-clean any dead blob: URLs stored in thumbnailUrl
    items.forEach((item) => {
      if (item.thumbnailUrl && item.thumbnailUrl.startsWith('blob:')) {
        item.thumbnailUrl = item.mediaUrl;
        prisma.contentItem.update({
          where: { id: item.id },
          data: { thumbnailUrl: item.mediaUrl },
        }).catch(() => { });
      }
    });

    // Attach real live Meta Graph API metrics to published items strictly by clientId
    const enrichedItems = await Promise.all(
      items.map(async (item: any) => {
        if (item.status === 'PUBLISHED') {
          let extId: string | undefined = undefined;
          const logSummary = item.scheduledPosts?.[0]?.publishingLogs?.[0]?.responseSummary;
          if (logSummary) {
            try {
              const p = JSON.parse(logSummary);
              extId = p.id || p.externalId;
            } catch {}
          }

          const metrics = await LiveMetricsService.getMetricsForPost({
            id: item.id,
            contentItemId: item.id,
            clientId: item.clientId,
            externalPostId: extId,
            title: item.title,
            caption: item.variants?.[0]?.caption || item.title,
            publishedAt: item.scheduledPosts?.[0]?.publishedAt || item.updatedAt,
            status: item.status,
            platform: item.scheduledPosts?.[0]?.platform || item.variants?.[0]?.platform,
            socialAccountId: item.scheduledPosts?.[0]?.socialAccountId,
          });
          return {
            ...item,
            reach: metrics.reach,
            impressions: metrics.impressions,
            likes: metrics.likes,
            comments: metrics.comments,
            permalink: metrics.permalink || item.permalink,
            isLiveSynced: metrics.isLiveSynced,
          };
        }
        return item;
      })
    );

    return res.json(enrichedItems);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// GET single content item
router.get('/:id', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const item = await prisma.contentItem.findUnique({
      where: { id: req.params.id },
      include: {
        client: {
          include: { brandProfile: true, socialAccounts: true },
        },
        driveFile: true,
        variants: true,
        approvalRequests: {
          include: { requestedBy: true, reviewedBy: true },
          orderBy: { requestedAt: 'desc' },
        },
        scheduledPosts: {
          include: { socialAccount: true, publishingLogs: { orderBy: { executedAt: 'desc' }, take: 1 } },
        },
      },
    });

    if (!item) return res.status(404).json({ error: 'Content item not found' });

    // Enrich single item if published
    if (item.status === 'PUBLISHED') {
      let extId: string | undefined = undefined;
      const logSummary = item.scheduledPosts?.[0]?.publishingLogs?.[0]?.responseSummary;
      if (logSummary) {
        try {
          const p = JSON.parse(logSummary);
          extId = p.id || p.externalId;
        } catch {}
      }

      const metrics = await LiveMetricsService.getMetricsForPost({
        id: item.id,
        contentItemId: item.id,
        clientId: item.clientId,
        externalPostId: extId,
        title: item.title,
        caption: item.variants?.[0]?.caption || item.title,
        publishedAt: item.scheduledPosts?.[0]?.publishedAt || item.updatedAt,
        status: item.status,
        platform: item.scheduledPosts?.[0]?.platform || item.variants?.[0]?.platform,
        socialAccountId: item.scheduledPosts?.[0]?.socialAccountId,
      });

      return res.json({
        ...item,
        reach: metrics.reach,
        impressions: metrics.impressions,
        likes: metrics.likes,
        comments: metrics.comments,
        permalink: metrics.permalink || item.scheduledPosts?.[0]?.publishingLogs?.[0]?.responseSummary,
        isLiveSynced: metrics.isLiveSynced,
      });
    }

    return res.json(item);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// PUT review & map creative (assign platforms, caption, hashtags, submit for approval)
router.put('/:id/review', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { title, contentType, platforms, caption, hashtags, cta, scheduledAt, submitForApproval } = req.body;

    const item = await prisma.contentItem.findUnique({
      where: { id },
      include: { client: true },
    });

    if (!item) return res.status(404).json({ error: 'Content item not found' });

    // Update base item
    const newStatus = submitForApproval
      ? (item.client.approvalRequired ? 'READY_FOR_APPROVAL' : 'APPROVED')
      : 'DRAFT';

    const updatedItem = await prisma.contentItem.update({
      where: { id },
      data: {
        title: title || item.title,
        contentType: contentType || item.contentType,
        status: newStatus,
      },
    });

    // Save platform variants
    if (platforms && Array.isArray(platforms)) {
      // Clear old variants
      await prisma.contentVariant.deleteMany({ where: { contentItemId: id } });

      for (const plat of platforms) {
        await prisma.contentVariant.create({
          data: {
            contentItemId: id,
            platform: plat,
            caption: caption || '',
            hashtags: hashtags || '',
            cta: cta || item.client.businessName,
          },
        });
      }
    }

    // Handle submission for approval
    const scheduleMeta = {
      publishMode: req.body.publishMode || (scheduledAt ? 'SCHEDULED' : 'IMMEDIATE'),
      scheduledAt: scheduledAt || null,
      platforms: (platforms && platforms.length > 0) ? platforms : ['INSTAGRAM', 'FACEBOOK', 'GOOGLE_BUSINESS'],
      requestedBy: req.user?.name || 'SMM',
    };

    if (submitForApproval && item.client.approvalRequired) {
      await prisma.approvalRequest.create({
        data: {
          contentItemId: id,
          requestedById: req.user?.id || 'admin',
          status: 'PENDING',
          feedbackNote: JSON.stringify(scheduleMeta),
        },
      });

      const schedText = scheduleMeta.publishMode === 'SCHEDULED' && scheduleMeta.scheduledAt
        ? ` (Scheduled for ${new Date(scheduleMeta.scheduledAt).toLocaleDateString([], { month: 'short', day: 'numeric' })})`
        : ' (Publish Immediately upon approval)';

      await NotificationService.create({
        userRole: 'ADMIN',
        clientId: item.clientId,
        type: 'PENDING_APPROVAL',
        title: `Approval Required: ${item.client.businessName}`,
        message: `${req.user?.name || 'SMM'} submitted "${updatedItem.title}" (${updatedItem.contentType})${schedText} for approval.`,
      });

      await AuditService.logAction({
        actorName: req.user?.name || 'SMM',
        actorRole: req.user?.role || 'SMM',
        action: 'SUBMIT_FOR_APPROVAL',
        entityType: 'CONTENT',
        entityId: id,
        clientId: item.clientId,
        details: { title: updatedItem.title, platforms },
      });
    } else if (submitForApproval && !item.client.approvalRequired) {
      // Direct approve & queue if approval not required
      await prisma.contentQueueItem.upsert({
        where: { contentItemId: id },
        update: { contentType: updatedItem.contentType },
        create: {
          clientId: item.clientId,
          contentItemId: id,
          contentType: updatedItem.contentType,
          priority: 0,
        },
      });
    }

    return res.json({
      message: submitForApproval ? 'Content submitted for Admin approval' : 'Draft saved successfully',
      item: updatedItem,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// POST audit graphic with AI Vision against client details (brand, phone, address)
router.post('/audit-graphic', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { clientId, mediaUrl, base64Data } = req.body;
    if (!clientId) {
      return res.status(400).json({ error: 'clientId is required' });
    }
    const auditResult = await CreativeAuditService.auditGraphic({ clientId, mediaUrl, base64Data });
    return res.json(auditResult);
  } catch (err: any) {
    console.error('[audit-graphic error]:', err);
    return res.status(500).json({ error: err.message });
  }
});

// POST create manual creative
router.post('/create', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    let { clientId, title, contentType, mediaUrl, mediaUrls, thumbnailUrl, caption, hashtags, platforms, publishMode, scheduledAt, submitForApproval, platformCaptions, platformHashtags, skipAudit } = req.body;

    // Handle Carousel / Multiple images
    if (Array.isArray(mediaUrls) && mediaUrls.length > 0) {
      mediaUrl = JSON.stringify(mediaUrls);
      if (!contentType || contentType === 'POST') {
        contentType = mediaUrls.length > 1 ? 'CAROUSEL' : 'POST';
      }
      if (!thumbnailUrl) {
        thumbnailUrl = mediaUrls[0];
      }
    } else if (mediaUrl) {
      try {
        if (typeof mediaUrl === 'string' && mediaUrl.trim().startsWith('[') && mediaUrl.trim().endsWith(']')) {
          const parsed = JSON.parse(mediaUrl.trim());
          if (Array.isArray(parsed) && parsed.length > 0) {
            mediaUrls = parsed;
            if (!contentType || contentType === 'POST') {
              contentType = parsed.length > 1 ? 'CAROUSEL' : 'POST';
            }
            if (!thumbnailUrl) {
              thumbnailUrl = parsed[0];
            }
          }
        }
      } catch {}
    }

    if (!title || !mediaUrl) {
      return res.status(400).json({ error: 'title and mediaUrl are required' });
    }

    let client: any = null;
    if (clientId && clientId !== 'ALL' && clientId !== 'demo') {
      client = await prisma.client.findUnique({ where: { id: clientId } });
    }

    if (!client) {
      client = (await prisma.client.findFirst({
        where: { businessName: { contains: 'BrandSetu' } },
      })) || (await prisma.client.findFirst());
    }

    if (!client) {
      client = await prisma.client.create({
        data: {
          businessName: 'BrandSetu Digital',
          category: 'Digital Marketing & Social Media Agency',
          location: 'Indore, India',
          approvalRequired: true,
        },
      });
    }

    clientId = client.id;

    // AI Graphic Brand & Contact Safety Gate:
    // If post is intended for schedule or immediate publish, ensure graphic matches client details
    const requestedStatus = req.body.status;
    const isSchedulingOrPublishing = requestedStatus === 'SCHEDULED' || requestedStatus === 'PUBLISHED' || !!scheduledAt;

    if (isSchedulingOrPublishing && skipAudit !== true && mediaUrl) {
      try {
        const audit = await CreativeAuditService.auditGraphic({ clientId, mediaUrl });
        if (!audit.isValid) {
          return res.status(422).json({
            error: 'GRAPHIC_VALIDATION_FAILED',
            message: audit.blockReason || 'Graphic verification failed: client information mismatch',
            auditResult: audit,
          });
        }
      } catch (auditErr: any) {
        console.warn('[CreateContent] Creative audit check warning:', auditErr.message);
      }
    }

    let finalStatus = 'DRAFT';

    // Admin Approval Master Gate:
    // All client videos, reels, and posts intended for schedule or publish MUST go to Admin for approval first.
    const isApprovalRequired = client.approvalRequired !== false;

    if (requestedStatus === 'DRAFT') {
      finalStatus = 'DRAFT';
    } else if (isApprovalRequired || contentType === 'REEL' || submitForApproval || requestedStatus === 'SCHEDULED' || requestedStatus === 'PUBLISHED' || scheduledAt) {
      finalStatus = 'READY_FOR_APPROVAL';
    } else {
      finalStatus = 'DRAFT';
    }

    if (thumbnailUrl && thumbnailUrl.startsWith('blob:')) {
      thumbnailUrl = mediaUrl;
    }

    const item = await prisma.contentItem.create({
      data: {
        clientId,
        title,
        contentType: contentType || 'POST',
        status: finalStatus,
        mediaUrl,
        thumbnailUrl: thumbnailUrl || mediaUrl,
        source: 'MANUAL',
        createdById: req.user?.id,
      },
    });

    const targetPlatforms = (platforms && Array.isArray(platforms) && platforms.length > 0)
      ? platforms
      : ['INSTAGRAM', 'FACEBOOK', 'GOOGLE_BUSINESS'];

    for (const p of targetPlatforms) {
      const pCaption = (platformCaptions && platformCaptions[p]) || caption || '';
      const pHashtags = (platformHashtags && platformHashtags[p]) || hashtags || '';
      await prisma.contentVariant.create({
        data: {
          contentItemId: item.id,
          platform: p,
          caption: pCaption,
          hashtags: pHashtags,
        },
      });
    }

    // If SCHEDULED or PUBLISHED, ensure ScheduledPost records are created
    if (finalStatus === 'SCHEDULED' || finalStatus === 'PUBLISHED') {
      const scheduledTime = scheduledAt ? new Date(scheduledAt) : new Date(Date.now() + 86400000);

      for (const p of targetPlatforms) {
        let soc =
          (await prisma.socialAccount.findFirst({
            where: { clientId, platform: p, status: 'CONNECTED' },
          })) ||
          (await prisma.socialAccount.findFirst({
            where: { clientId, platform: p },
          }));

        if (!soc) {
          const name = (client.businessName || '').toLowerCase();
          const isAirawati = name.includes('airawati');
          const isPropBabu = name.includes('property babu');
          const isPanna = name.includes('panna');
          const isCocodan = name.includes('cocodan');
          const isBrandSetu = name.includes('brandsetu');

          let defaultAccId = `acc_${p.toLowerCase()}_${Date.now()}`;
          let defaultAccName = `${client.businessName} (${p})`;

          if (p === 'INSTAGRAM') {
            if (isAirawati) { defaultAccId = '17841446137902662'; defaultAccName = '@airawatifashions (Airawati Fashions)'; }
            else if (isPropBabu) { defaultAccId = '17841449083241879'; defaultAccName = '@propertybabu (Property Babu)'; }
            else if (isPanna) { defaultAccId = '17841461043662339'; defaultAccName = '@pannasweetsindore (Panna Sweets & Restaurant)'; }
            else if (isCocodan) { defaultAccId = '17841440788234966'; defaultAccName = '@hotel__cocodan (Hotel Cocodan)'; }
            else if (isBrandSetu) { defaultAccId = '17841479535088692'; defaultAccName = '@brandsetudigital (BrandSetu Digital)'; }
          } else if (p === 'FACEBOOK') {
            if (isAirawati) { defaultAccId = '122095747568993917'; defaultAccName = 'Airawati fashions'; }
            else if (isPropBabu) { defaultAccId = '122101064349278583'; defaultAccName = '@propertybabu (Property Babu)'; }
            else if (isPanna) { defaultAccId = '561414760858271'; defaultAccName = '@pannasweetsrestaurant (Panna Sweets & Restaurant)'; }
            else if (isCocodan) { defaultAccId = '1325402517319139'; defaultAccName = 'Hotel cocodan'; }
            else if (isBrandSetu) { defaultAccId = '122146725447159763'; defaultAccName = 'BrandSetu Digital (Facebook Page)'; }
          } else if (p === 'GOOGLE_BUSINESS') {
            if (isPropBabu) { defaultAccId = '2359884925523845124'; defaultAccName = '@propertybabu (Property Babu - Google Maps)'; }
            else if (isBrandSetu) { defaultAccId = '4475899898765251271'; defaultAccName = '@brandsetudigital (BrandSetu Digital)'; }
            else if (name.includes('swastik')) { defaultAccId = '17351278565741155079'; defaultAccName = '@swastikthal (Swastik Thal - Google Maps)'; }
            else if (name.includes('panna')) { defaultAccId = '8473854511257071766'; defaultAccName = '@pannasweets (Panna Sweets - Google Maps)'; }
            else if (name.includes('about us')) { defaultAccId = '13634092792569209757'; defaultAccName = '@aboutusthefamilystore (About Us - Google Maps)'; }
            else if (name.includes('7th cloud')) { defaultAccId = '1350171775561702559'; defaultAccName = '@7thcloudresorts (7th Cloud Resorts - Google Maps)'; }
            else if (name.includes('dagur')) { defaultAccId = '4124265293265226187'; defaultAccName = '@dagurinfrarealitypvtltd (DagurInfra - Google Maps)'; }
            else if (name.includes('microbhumi')) { defaultAccId = '14128130160644012570'; defaultAccName = '@microbhumi (Microbhumi - Google Maps)'; }
            else if (name.includes('radha')) { defaultAccId = '2470688750552893176'; defaultAccName = '@radhakirasoi (Radha Ki Rasoi - Google Maps)'; }
            else { defaultAccId = '17351278565741155079'; defaultAccName = `${client.businessName} (Google Maps)`; }
          }

          const defaultToken = p === 'GOOGLE_BUSINESS'
            ? (process.env.GOOGLE_BUSINESS_ACCESS_TOKEN || '')
            : (process.env.META_DEFAULT_ACCESS_TOKEN || '');

          soc = await prisma.socialAccount.create({
            data: {
              clientId,
              platform: p,
              accountName: defaultAccName,
              accountId: defaultAccId,
              status: 'CONNECTED',
              accessToken: defaultToken,
            },
          });
        }

        const idempotencyKey = `sched_post_${clientId}_${item.id}_${p}_${Date.now()}_${Math.random()}`;

        await prisma.scheduledPost.create({
          data: {
            clientId,
            contentItemId: item.id,
            platform: p,
            socialAccountId: soc.id,
            scheduledAt: scheduledTime,
            publishedAt: finalStatus === 'PUBLISHED' ? new Date() : null,
            timezone: client.timezone || 'Asia/Kolkata',
            status: finalStatus,
            idempotencyKey,
          },
        });
      }
    }

    const scheduleMeta = {
      publishMode: publishMode || (scheduledAt ? 'SCHEDULED' : 'IMMEDIATE'),
      scheduledAt: scheduledAt || null,
      platforms: targetPlatforms,
      requestedBy: req.user?.name || 'SMM',
    };

    if (finalStatus === 'READY_FOR_APPROVAL' || (submitForApproval && client.approvalRequired)) {
      await prisma.approvalRequest.create({
        data: {
          contentItemId: item.id,
          requestedById: req.user?.id || (await prisma.user.findFirst({ select: { id: true } }))?.id || '0fde1a6f-4498-41e6-bdbf-1b207d48c28f',
          status: 'PENDING',
          feedbackNote: JSON.stringify(scheduleMeta),
        },
      });

      const schedText = scheduleMeta.publishMode === 'SCHEDULED' && scheduleMeta.scheduledAt
        ? ` (Scheduled for ${new Date(scheduleMeta.scheduledAt).toLocaleDateString([], { month: 'short', day: 'numeric' })})`
        : ' (Publish Immediately upon approval)';

      await NotificationService.create({
        userRole: 'ADMIN',
        clientId,
        type: 'PENDING_APPROVAL',
        title: `New Content Submitted: ${client.businessName}`,
        message: `"${title}" (${contentType || 'POST'}) requires Admin review${schedText}.`,
      });
    }

    return res.status(201).json(item);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// POST upload media (images and videos)
router.post('/upload', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { filename, fileData, mimeType } = req.body;
    if (!fileData) {
      return res.status(400).json({ error: 'fileData is required' });
    }

    const uploadsDir = path.join(__dirname, '../../uploads');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    // Extract base64 content
    const base64Content = fileData.includes(';base64,')
      ? fileData.split(';base64,')[1]
      : fileData;

    const buffer = Buffer.from(base64Content, 'base64');
    const isVideo = mimeType?.startsWith('video/') || (filename && /\.(mp4|mov|webm|mkv|ogg)$/i.test(filename));
    const ext = filename ? path.extname(filename) || (isVideo ? '.mp4' : '.jpg') : (isVideo ? '.mp4' : '.jpg');
    const safeBase = (filename ? path.basename(filename, ext) : 'upload').replace(/[^a-zA-Z0-9_-]/g, '_');
    const uniqueFilename = req.body.preserveFilename && filename
      ? path.basename(filename)
      : `${Date.now()}-${safeBase}${ext}`;
    const filePath = path.join(uploadsDir, uniqueFilename);

    await fs.promises.writeFile(filePath, buffer);

    const fileUrl = `/uploads/${uniqueFilename}`;
    return res.json({
      url: fileUrl,
      filename: uniqueFilename,
      size: buffer.length,
      mimeType: mimeType || (isVideo ? 'video/mp4' : 'image/jpeg'),
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// DELETE content item / post (For Admin and SMM)
router.delete('/:id', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;

    // 1. Try finding by contentItemId
    const item = await prisma.contentItem.findUnique({
      where: { id },
      include: { client: true },
    });

    if (item) {
      // Delete content item (cascades to variants, approvals, queue items, scheduled posts, logs)
      await prisma.contentItem.delete({
        where: { id },
      });

      await AuditService.logAction({
        actorName: req.user?.name || 'User',
        actorRole: req.user?.role || 'SMM',
        action: 'DELETE_POST',
        entityType: 'CONTENT_ITEM',
        entityId: id,
        clientId: item.clientId,
        details: { title: item.title },
      });

      return res.json({ success: true, message: `Post "${item.title}" deleted successfully.` });
    }

    // 2. Fallback: check if id is a scheduledPostId
    const scheduled = await prisma.scheduledPost.findUnique({
      where: { id },
      include: { contentItem: true, client: true },
    });

    if (scheduled) {
      const postTitle = scheduled.contentItem?.title || 'Scheduled Post';
      const cId = scheduled.contentItemId;
      await prisma.scheduledPost.delete({ where: { id } });

      const remaining = await prisma.scheduledPost.count({ where: { contentItemId: cId } });
      if (remaining === 0 && cId) {
        await prisma.contentItem.delete({ where: { id: cId } }).catch(() => null);
      }

      await AuditService.logAction({
        actorName: req.user?.name || 'User',
        actorRole: req.user?.role || 'SMM',
        action: 'DELETE_SCHEDULED_POST',
        entityType: 'SCHEDULED_POST',
        entityId: id,
        clientId: scheduled.clientId,
        details: { title: postTitle },
      });

      return res.json({ success: true, message: `Post "${postTitle}" deleted successfully.` });
    }

    return res.status(404).json({ error: 'Post or content item not found.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;

