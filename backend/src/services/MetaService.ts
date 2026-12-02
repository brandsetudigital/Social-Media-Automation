import fs from 'fs';
import path from 'path';

export interface PublishResult {
  success: boolean;
  externalPostId?: string;
  errorCode?: string;
  errorMessage?: string;
  rawResponse?: any;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stripUrlQueryAndHash(urlPath: string): string {
  return urlPath.split('#')[0].split('?')[0];
}

function isVideoUrl(url: string): boolean {
  const clean = stripUrlQueryAndHash(url);
  return /\.(mp4|mov|webm|mkv|ogg)$/i.test(clean);
}

function isLocalOrPrivateHttpUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host.startsWith('192.168.') ||
      host.startsWith('10.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    );
  } catch {
    return false;
  }
}

function isExpiredMetaCdnUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('cdninstagram.com') && !host.includes('fbcdn.net')) return false;
    const oeHex = parsed.searchParams.get('oe');
    if (!oeHex || !/^[0-9a-fA-F]+$/.test(oeHex)) return false;
    const expiresAtMs = parseInt(oeHex, 16) * 1000;
    return Number.isFinite(expiresAtMs) && expiresAtMs > 1577836800000 && expiresAtMs < Date.now();
  } catch {
    return false;
  }
}

function isNonMediaSocialPageUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === 'facebook.com' ||
      host.endsWith('.facebook.com') ||
      host === 'fb.watch' ||
      host === 'instagram.com' ||
      host.endsWith('.instagram.com')
    );
  } catch {
    return false;
  }
}

function getImageMimeType(filePath: string): string {
  const ext = path.extname(stripUrlQueryAndHash(filePath)).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

function resolveLocalPath(urlPath: string): string | null {
  if (!urlPath) return null;
  let cleanPath = urlPath.trim();
  if (/^https?:\/\//i.test(cleanPath)) {
    try {
      cleanPath = new URL(cleanPath).pathname;
    } catch {
      // keep original
    }
  }
  cleanPath = stripUrlQueryAndHash(cleanPath);
  const filename = path.basename(cleanPath);
  const candidates = [
    cleanPath,
    path.resolve(process.cwd(), cleanPath.startsWith('/') ? cleanPath.slice(1) : cleanPath),
    path.resolve(process.cwd(), 'uploads', filename),
    path.resolve(process.cwd(), 'backend', 'uploads', filename),
    path.resolve(__dirname, '../../uploads', filename),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

const CDN_CACHE_TTL_MS = 30 * 60 * 1000;
const cdnUploadCache = new Map<string, { url: string; cachedAt: number }>();

async function uploadToPublicCDN(filePath: string): Promise<string | null> {
  const cached = cdnUploadCache.get(filePath);
  if (cached && Date.now() - cached.cachedAt < CDN_CACHE_TTL_MS) {
    return cached.url;
  }

  const fileBuffer = fs.readFileSync(filePath);
  const mimeType = getImageMimeType(filePath);
  const filename = path.basename(filePath);

  // Primary: freeimage.host
  try {
    const formData = new FormData();
    formData.append('key', '6d207e02198a847aa98d0a2a901485a5');
    formData.append('action', 'upload');
    formData.append('source', new Blob([fileBuffer], { type: mimeType }), filename);
    formData.append('format', 'json');

    const res = await fetch('https://freeimage.host/api/1/upload', {
      method: 'POST',
      body: formData,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      console.warn('[MetaService] freeimage.host returned non-JSON response:', res.status, text.slice(0, 150));
    }
    if (res.ok && data?.image?.url) {
      cdnUploadCache.set(filePath, { url: data.image.url, cachedAt: Date.now() });
      return data.image.url;
    }
    console.warn('[MetaService] freeimage.host upload unsuccessful:', data?.error?.message || res.status);
  } catch (err: any) {
    console.warn('[MetaService] Public CDN upload primary (freeimage.host) failed:', err.message);
  }

  // Fallback: catbox.moe
  try {
    const formData = new FormData();
    formData.append('reqtype', 'fileupload');
    formData.append('fileToUpload', new Blob([fileBuffer], { type: mimeType }), filename);

    const res = await fetch('https://catbox.moe/user/api.php', {
      method: 'POST',
      body: formData,
    });
    const urlText = (await res.text()).trim();
    if (res.ok && /^https?:\/\/\S+$/i.test(urlText)) {
      cdnUploadCache.set(filePath, { url: urlText, cachedAt: Date.now() });
      return urlText;
    }
    console.warn('[MetaService] catbox.moe upload unsuccessful:', res.status, urlText.slice(0, 150));
  } catch (err: any) {
    console.warn('[MetaService] Public CDN upload fallback (catbox.moe) failed:', err.message);
  }

  return null;
}

interface ContainerPollResult {
  ready: boolean;
  statusCode?: string;
  statusDetail?: string;
  errorResult?: PublishResult;
}

async function checkContainerStatusOnce(
  creationId: string,
  token: string
): Promise<{ statusCode?: string; statusDetail?: string; apiError?: any }> {
  const statusRes = await fetch(
    `https://graph.facebook.com/v20.0/${creationId}?fields=status_code,status&access_token=${token}`
  );
  const statusData: any = await statusRes.json();
  return {
    statusCode: statusData?.status_code,
    statusDetail: statusData?.status,
    apiError: statusData?.error,
  };
}

/**
 * Polls an Instagram Graph API container until FINISHED/PUBLISHED or returns an actionable failure.
 */
async function waitForContainerReady(
  creationId: string,
  token: string,
  options: { maxAttempts?: number; intervalMs?: number; label?: string } = {}
): Promise<ContainerPollResult> {
  const maxAttempts = options.maxAttempts ?? 30;
  const intervalMs = options.intervalMs ?? 2500;
  const label = options.label || 'Instagram container';

  let lastStatusCode: string | undefined;
  let lastStatusDetail: string | undefined;

  for (let i = 0; i < maxAttempts; i++) {
    try {
      const { statusCode, statusDetail, apiError } = await checkContainerStatusOnce(creationId, token);
      if (apiError) {
        const errCode = apiError.code?.toString();
        console.warn(`[MetaService] ${label} status check API error:`, apiError.message);
        if (errCode === '190' || errCode === '10' || errCode === '200' || errCode === '4') {
          return {
            ready: false,
            errorResult: {
              success: false,
              errorCode: errCode,
              errorMessage: `Instagram Status Check Error: ${apiError.message || 'Meta API permission or rate limit error.'}`,
              rawResponse: { error: apiError },
            },
          };
        }
      }

      if (statusCode) lastStatusCode = statusCode;
      if (statusDetail) lastStatusDetail = statusDetail;

      if (statusCode === 'FINISHED' || statusCode === 'PUBLISHED') {
        // Brief settling pause prevents Meta's eventual-consistency 9007 ("Media ID is not available") race
        await sleep(1500);
        return { ready: true, statusCode, statusDetail };
      } else if (statusCode === 'ERROR') {
        return {
          ready: false,
          statusCode,
          statusDetail,
          errorResult: {
            success: false,
            errorCode: 'MEDIA_PROCESSING_ERROR',
            errorMessage: `${label} processing error: ${statusDetail || 'Media URL unreachable or format incompatible with Instagram requirements.'}`,
            rawResponse: { status_code: statusCode, status: statusDetail },
          },
        };
      } else if (statusCode === 'EXPIRED') {
        return {
          ready: false,
          statusCode,
          statusDetail,
          errorResult: {
            success: false,
            errorCode: 'MEDIA_EXPIRED',
            errorMessage: `${label} expired before publishing.`,
            rawResponse: { status_code: statusCode, status: statusDetail },
          },
        };
      }
    } catch (statusErr: any) {
      console.warn(`[MetaService] ${label} status check warning:`, statusErr.message);
    }

    if (i < maxAttempts - 1) {
      await sleep(intervalMs);
    }
  }

  return { ready: false, statusCode: lastStatusCode, statusDetail: lastStatusDetail };
}

/**
 * Initializes and uploads a local video file to Meta's resumable ig-api-upload endpoint.
 */
async function uploadLocalVideoResumable(params: {
  containerUrl: string;
  localPath: string;
  token: string;
  mediaType: 'REELS' | 'VIDEO' | 'STORIES';
  caption?: string;
  isCarouselItem?: boolean;
}): Promise<{ creationId?: string; errorResult?: PublishResult }> {
  const initBody: any = {
    upload_type: 'resumable',
    media_type: params.mediaType,
    access_token: params.token,
  };
  if (params.isCarouselItem) {
    initBody.is_carousel_item = true;
  } else if (params.mediaType !== 'STORIES' && params.caption) {
    initBody.caption = params.caption;
  }

  const initRes = await fetch(params.containerUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(initBody),
  });

  const initData: any = await initRes.json();
  if (!initRes.ok || initData.error || !initData.id) {
    return {
      errorResult: {
        success: false,
        errorCode: initData.error?.code?.toString() || 'META_API_ERROR',
        errorMessage: `Instagram API Error: ${initData.error?.message || 'Failed to initialize video container.'}`,
        rawResponse: initData,
      },
    };
  }

  const creationId = initData.id as string;
  const fileBuffer = fs.readFileSync(params.localPath);
  const uploadUrl = `https://rupload.facebook.com/ig-api-upload/v20.0/${creationId}`;
  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Authorization': `OAuth ${params.token}`,
      'offset': '0',
      'file_size': fileBuffer.length.toString(),
    },
    body: fileBuffer,
  });

  const uploadText = await uploadRes.text();
  let uploadData: any = null;
  try {
    uploadData = JSON.parse(uploadText);
  } catch {
    // non-JSON response handled below
  }

  if (!uploadRes.ok || uploadData?.error || uploadData?.success === false) {
    return {
      errorResult: {
        success: false,
        errorCode: uploadData?.error?.code?.toString() || 'VIDEO_UPLOAD_ERROR',
        errorMessage: `Instagram Video Upload Error: ${uploadData?.error?.message || uploadData?.message || `Resumable upload failed (HTTP ${uploadRes.status}).`}`,
        rawResponse: uploadData || uploadText,
      },
    };
  }

  return { creationId };
}

export function parseMediaUrls(mediaUrl?: string | null): string[] {
  if (!mediaUrl) return [];
  try {
    const trimmed = mediaUrl.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((item) => (typeof item === 'string' ? item : item?.url || String(item))).filter(Boolean);
      }
    }
  } catch {}
  if (mediaUrl.includes(',') && !mediaUrl.startsWith('http://') && !mediaUrl.startsWith('https://')) {
    return mediaUrl.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [mediaUrl];
}

export class MetaService {
  /**
   * Publishes creative to Instagram Graph API (Reels, Posts, Stories, Carousels)
   * Supports live Meta Graph API v20.0 calls and proper error propagation.
   */
  static async publishInstagram(params: {
    accountId: string;
    accessToken: string;
    mediaUrl: string;
    caption: string;
    contentType: 'POST' | 'REEL' | 'STORY' | 'CAROUSEL';
  }): Promise<PublishResult> {
    const token = params.accessToken || process.env.META_DEFAULT_ACCESS_TOKEN || '';

    // Validate token presence
    if (!token || token === 'EXPIRED') {
      return {
        success: false,
        errorCode: 'TOKEN_EXPIRED',
        errorMessage: 'Instagram publishing failed: The connected account requires reauthorization.',
      };
    }

    if (!params.accountId || params.accountId.startsWith('acc_') || params.accountId.startsWith('page_')) {
      return {
        success: false,
        errorCode: 'INVALID_ACCOUNT_ID',
        errorMessage: `Instagram Account ID placeholder hai ('${params.accountId}'). Kripya Channels tab me client ka real 17-digit Instagram Business ID (178414...) connect karein.`,
      };
    }

    if (!params.mediaUrl) {
      return {
        success: false,
        errorCode: 'INVALID_MEDIA',
        errorMessage: 'Instagram creative URL is empty or inaccessible from storage.',
      };
    }

    // Live Meta Graph API Publishing if real token provided (Meta tokens start with EAA)
    if (token.startsWith('EAA')) {
      try {
        const isVideo = params.contentType === 'REEL' || isVideoUrl(params.mediaUrl);
        const isStory = params.contentType === 'STORY';
        const isLocalHttp = isLocalOrPrivateHttpUrl(params.mediaUrl);
        const isHttpUrl = params.mediaUrl.startsWith('http') && !isLocalHttp;

        if (isHttpUrl && isExpiredMetaCdnUrl(params.mediaUrl)) {
          return {
            success: false,
            errorCode: 'MEDIA_URL_EXPIRED',
            errorMessage: 'Instagram CDN media URL has expired (403 Forbidden). Please upload a fresh image or video before publishing.',
          };
        }
        if (isHttpUrl && isNonMediaSocialPageUrl(params.mediaUrl)) {
          return {
            success: false,
            errorCode: 'INVALID_MEDIA_URL',
            errorMessage: 'Cannot publish a Facebook/Instagram post webpage link directly. Please provide a direct image/video file or upload media.',
          };
        }

        let effectiveAccountId = params.accountId;
        // Auto-resolve Instagram Business ID if user entered Facebook Page ID
        if (!effectiveAccountId.startsWith('178414')) {
          try {
            const pageRes = await fetch(`https://graph.facebook.com/v20.0/${effectiveAccountId}?fields=instagram_business_account&access_token=${token}`);
            const pageData: any = await pageRes.json();
            if (pageData?.instagram_business_account?.id) {
              console.log(`[MetaService] Auto-resolved Instagram ID for Page ${effectiveAccountId} -> ${pageData.instagram_business_account.id}`);
              effectiveAccountId = pageData.instagram_business_account.id;
            }
          } catch (autoErr: any) {
            console.warn('[MetaService] Could not auto-resolve Instagram ID from Facebook Page:', autoErr.message);
          }
        }
        const containerUrl = `https://graph.facebook.com/v20.0/${effectiveAccountId}/media`;

        let creationId = '';
        let targetImageUrl = params.mediaUrl;

        const urls = parseMediaUrls(params.mediaUrl);
        const isCarousel = params.contentType === 'CAROUSEL' || urls.length > 1;

        if (isCarousel && urls.length > 0) {
          console.log(`[MetaService] Publishing Instagram Carousel with ${urls.length} slides for ${effectiveAccountId}`);
          const childContainerIds: string[] = [];

          for (let idx = 0; idx < urls.length; idx++) {
            const itemUrl = urls[idx];
            const isItemVideo = isVideoUrl(itemUrl);
            const isItemLocalHttp = isLocalOrPrivateHttpUrl(itemUrl);
            const isItemRemoteHttp = itemUrl.startsWith('http') && !isItemLocalHttp;

            if (isItemRemoteHttp && isExpiredMetaCdnUrl(itemUrl)) {
              return {
                success: false,
                errorCode: 'MEDIA_URL_EXPIRED',
                errorMessage: `Instagram Carousel Slide ${idx + 1} CDN URL has expired (403 Forbidden). Please re-upload slide ${idx + 1}.`,
              };
            }
            if (isItemRemoteHttp && isNonMediaSocialPageUrl(itemUrl)) {
              return {
                success: false,
                errorCode: 'INVALID_MEDIA_URL',
                errorMessage: `Instagram Carousel Slide ${idx + 1} is a webpage permalink instead of a direct media file. Please re-upload slide ${idx + 1}.`,
              };
            }

            let childId = '';

            if (!isItemRemoteHttp) {
              const localPath = resolveLocalPath(itemUrl);
              if (!localPath || !fs.existsSync(localPath)) {
                return {
                  success: false,
                  errorCode: 'LOCAL_FILE_MISSING',
                  errorMessage: `Local creative slide ${idx + 1} not found on server at: ${itemUrl}`,
                };
              }

              if (isItemVideo) {
                const videoUpload = await uploadLocalVideoResumable({
                  containerUrl,
                  localPath,
                  token,
                  mediaType: 'VIDEO',
                  isCarouselItem: true,
                });
                if (videoUpload.errorResult || !videoUpload.creationId) {
                  return videoUpload.errorResult!;
                }
                childId = videoUpload.creationId;
              } else {
                const publicUrl = await uploadToPublicCDN(localPath);
                if (!publicUrl) {
                  return {
                    success: false,
                    errorCode: 'PUBLIC_URL_REQUIRED',
                    errorMessage: `Instagram Carousel requires publicly accessible image URLs. Could not bridge slide ${idx + 1} to public CDN.`,
                  };
                }
                const itemRes = await fetch(containerUrl, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    access_token: token,
                    is_carousel_item: true,
                    image_url: publicUrl,
                  }),
                });
                const itemData: any = await itemRes.json();
                if (!itemRes.ok || itemData.error || !itemData.id) {
                  return {
                    success: false,
                    errorCode: itemData.error?.code?.toString() || 'META_CAROUSEL_ITEM_ERROR',
                    errorMessage: `Instagram Carousel Slide ${idx + 1} Error: ${itemData.error?.message || 'Failed to create carousel item container.'}`,
                    rawResponse: itemData,
                  };
                }
                childId = itemData.id;
              }
            } else {
              const itemBody: any = {
                access_token: token,
                is_carousel_item: true,
              };
              if (isItemVideo) {
                itemBody.media_type = 'VIDEO';
                itemBody.video_url = itemUrl;
              } else {
                itemBody.image_url = itemUrl;
              }

              const itemRes = await fetch(containerUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(itemBody),
              });
              const itemData: any = await itemRes.json();
              if (!itemRes.ok || itemData.error || !itemData.id) {
                return {
                  success: false,
                  errorCode: itemData.error?.code?.toString() || 'META_CAROUSEL_ITEM_ERROR',
                  errorMessage: `Instagram Carousel Slide ${idx + 1} Error: ${itemData.error?.message || 'Failed to create carousel item container.'}`,
                  rawResponse: itemData,
                };
              }
              childId = itemData.id;
            }

            // Wait for each child container to finish processing before creating the parent carousel container
            const childPoll = await waitForContainerReady(childId, token, {
              maxAttempts: isItemVideo ? 40 : 25,
              intervalMs: isItemVideo ? 3000 : 2000,
              label: `Instagram Carousel Slide ${idx + 1}`,
            });
            if (childPoll.errorResult) {
              return childPoll.errorResult;
            }

            childContainerIds.push(childId);
          }

          // Step 2: Create Carousel Container
          const carouselContainerBody: any = {
            access_token: token,
            media_type: 'CAROUSEL',
            children: childContainerIds.join(','),
          };
          if (params.caption) {
            carouselContainerBody.caption = params.caption;
          }

          const carouselRes = await fetch(containerUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(carouselContainerBody),
          });
          const carouselData: any = await carouselRes.json();
          if (!carouselRes.ok || carouselData.error || !carouselData.id) {
            return {
              success: false,
              errorCode: carouselData.error?.code?.toString() || 'META_CAROUSEL_ERROR',
              errorMessage: `Instagram Carousel Container Error: ${carouselData.error?.message || 'Failed to create carousel container.'}`,
              rawResponse: carouselData,
            };
          }

          creationId = carouselData.id;
        } else if (!isHttpUrl) {
          const localPath = resolveLocalPath(params.mediaUrl);
          if (!localPath || !fs.existsSync(localPath)) {
            return {
              success: false,
              errorCode: 'LOCAL_FILE_MISSING',
              errorMessage: `Local creative file not found on server at: ${params.mediaUrl}`,
            };
          }

          if (isVideo) {
            // Local videos use Meta's official resumable upload directly
            const mediaType = isStory ? 'STORIES' : (params.contentType === 'REEL' ? 'REELS' : 'VIDEO');
            const videoUpload = await uploadLocalVideoResumable({
              containerUrl,
              localPath,
              token,
              mediaType,
              caption: params.caption,
            });
            if (videoUpload.errorResult || !videoUpload.creationId) {
              return videoUpload.errorResult!;
            }
            creationId = videoUpload.creationId;
          } else {
            // Meta Instagram Graph API requires a public image_url for photo publishing
            const publicUrl = await uploadToPublicCDN(localPath);
            if (!publicUrl) {
              return {
                success: false,
                errorCode: 'PUBLIC_URL_REQUIRED',
                errorMessage: 'Instagram Graph API requires a publicly accessible image URL. Could not bridge local image to public CDN.',
              };
            }
            targetImageUrl = publicUrl;
          }
        }

        if (!creationId) {
          const containerBody: any = {
            access_token: token,
          };

          if (isStory) {
            containerBody.media_type = 'STORIES';
            if (isVideo) {
              containerBody.video_url = targetImageUrl;
            } else {
              containerBody.image_url = targetImageUrl;
            }
            // Note: Instagram Graph API rejects container if caption is provided for STORIES!
          } else if (isVideo) {
            containerBody.media_type = params.contentType === 'REEL' ? 'REELS' : 'VIDEO';
            containerBody.video_url = targetImageUrl;
            if (params.caption) containerBody.caption = params.caption;
          } else {
            containerBody.image_url = targetImageUrl;
            if (params.caption) containerBody.caption = params.caption;
          }

          const containerRes = await fetch(containerUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(containerBody),
          });

          const containerData: any = await containerRes.json();
          if (!containerRes.ok || containerData.error || !containerData.id) {
            return {
              success: false,
              errorCode: containerData.error?.code?.toString() || 'META_API_ERROR',
              errorMessage: `Instagram Container Error: ${
                containerData.error?.message?.includes('Unsupported post request') || containerData.error?.message?.includes('does not exist')
                  ? (!effectiveAccountId.startsWith('178414')
                      ? "ID '" + params.accountId + "' ek Facebook Page ID hai, Instagram Business Account ID nahi. Instagram ID hamesha '178414...' se start hoti hai. Kripya Channels me client ka sahi Instagram ID dalein."
                      : "Instagram Account ID '" + params.accountId + "' Meta App se authorized nahi hai ya access permission missing hai.")
                  : (containerData.error?.message || 'Failed to create Instagram container (no creation ID returned).')
              }`,
              rawResponse: containerData,
            };
          }

          creationId = containerData.id;
        }

        // Step 2: Poll container status until FINISHED (Meta asynchronously downloads & transcodes media)
        const pollResult = await waitForContainerReady(creationId, token, {
          maxAttempts: isVideo || isCarousel ? 45 : 30,
          intervalMs: isVideo || isCarousel ? 3000 : 2500,
          label: 'Instagram container',
        });
        if (pollResult.errorResult) {
          return pollResult.errorResult;
        }

        // Final Step: Publish media container using the resolved effectiveAccountId
        const publishUrl = `https://graph.facebook.com/v20.0/${effectiveAccountId}/media_publish`;
        let publishData: any = null;
        let publishOk = false;
        const retryDelaysMs = [2500, 3500, 4500, 5500, 7000, 8000, 10000];
        const maxPublishRetries = retryDelaysMs.length + 1;
        let lastKnownStatus = pollResult.statusCode;

        for (let attempt = 1; attempt <= maxPublishRetries; attempt++) {
          const publishRes = await fetch(publishUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              creation_id: creationId,
              access_token: token,
            }),
          });

          publishData = await publishRes.json();
          publishOk = publishRes.ok && !publishData?.error;

          if (publishOk) {
            break;
          }

          const errorCode = publishData?.error?.code?.toString();
          const errorSubcode = publishData?.error?.error_subcode?.toString();
          const errorMsg = (publishData?.error?.message || '').toLowerCase();
          const isNotReady =
            errorCode === '9007' ||
            errorSubcode === '2207027' ||
            errorMsg.includes('media id is not available') ||
            errorMsg.includes('not ready') ||
            errorMsg.includes('please wait');

          if (isNotReady) {
            // Re-check container status: Meta may have transitioned from IN_PROGRESS to ERROR
            try {
              const latest = await checkContainerStatusOnce(creationId, token);
              if (latest.statusCode) lastKnownStatus = latest.statusCode;
              if (latest.statusCode === 'ERROR') {
                return {
                  success: false,
                  errorCode: 'MEDIA_PROCESSING_ERROR',
                  errorMessage: `Instagram container processing error: ${latest.statusDetail || 'Media URL unreachable or format incompatible with Instagram requirements.'}`,
                  rawResponse: { publishData, statusCheck: latest },
                };
              } else if (latest.statusCode === 'EXPIRED') {
                return {
                  success: false,
                  errorCode: 'MEDIA_EXPIRED',
                  errorMessage: 'Instagram container expired before publishing.',
                  rawResponse: { publishData, statusCheck: latest },
                };
              }
            } catch {
              // proceed with retry wait
            }

            if (attempt < maxPublishRetries) {
              const delay = retryDelaysMs[attempt - 1] ?? 5000;
              console.log(`[MetaService] Media processing in background (status=${lastKnownStatus || 'UNKNOWN'}, attempt ${attempt}/${maxPublishRetries}). Waiting ${delay}ms...`);
              await sleep(delay);
              continue;
            }
          }

          break;
        }

        if (!publishOk || publishData?.error) {
          const baseErrMsg = publishData?.error?.message || 'Failed to publish Instagram container.';
          const isMediaIdUnavailable =
            publishData?.error?.code?.toString() === '9007' ||
            baseErrMsg.toLowerCase().includes('media id is not available');
          const helpfulSuffix = isMediaIdUnavailable
            ? ` (Container status: ${lastKnownStatus || 'UNKNOWN'} — Meta could not finish preparing this media in time. Please ensure the image/video format and aspect ratio are valid and retry.)`
            : '';
          return {
            success: false,
            errorCode: publishData?.error?.code?.toString() || 'META_PUBLISH_ERROR',
            errorMessage: `Instagram Publish Error: ${baseErrMsg}${helpfulSuffix}`,
            rawResponse: publishData,
          };
        }

        return {
          success: true,
          externalPostId: publishData.id,
          rawResponse: publishData,
        };
      } catch (err: any) {
        return {
          success: false,
          errorCode: 'NETWORK_ERROR',
          errorMessage: `Meta Graph API connection failure: ${err.message}`,
        };
      }
    }

    // Sandbox simulation ONLY for offline testing dummy tokens (e.g. oauth_tok_...)
    const externalPostId = `ig_${params.contentType.toLowerCase()}_${Date.now()}_${Math.random().toString(36).substr(2, 7)}`;
    return {
      success: true,
      externalPostId,
      rawResponse: {
        id: externalPostId,
        media_type: params.contentType,
        status_code: 'FINISHED',
        permalink: `https://instagram.com/p/${externalPostId}`,
      },
    };
  }

  /**
   * Publishes creative to Facebook Page API
   */
  static async publishFacebook(params: {
    pageId: string;
    accessToken: string;
    mediaUrl: string;
    caption: string;
    cta?: string;
    contentType?: 'POST' | 'REEL' | 'STORY' | 'CAROUSEL';
  }): Promise<PublishResult> {
    const token = params.accessToken || process.env.META_DEFAULT_ACCESS_TOKEN || '';

    if (!token || token === 'EXPIRED') {
      return {
        success: false,
        errorCode: 'PAGE_AUTH_ERROR',
        errorMessage: 'Facebook Page publishing failed: Page access token is expired or lacks publish_pages permission.',
      };
    }

    const isVideo =
      params.contentType === 'REEL' ||
      isVideoUrl(params.mediaUrl);
    const isStory = params.contentType === 'STORY';

    // Live Meta Graph API Publishing if real token provided
    if (token.startsWith('EAA')) {
      try {
        const isHttpUrl = params.mediaUrl.startsWith('http');

        let pageAccessToken = token;
        try {
          const pageTokenRes = await fetch(`https://graph.facebook.com/v20.0/${params.pageId}?fields=access_token&access_token=${token}`);
          const pageTokenData: any = await pageTokenRes.json();
          if (pageTokenData.access_token) {
            pageAccessToken = pageTokenData.access_token;
          } else if (pageTokenData.error?.code === 4 || pageTokenData.error?.message?.includes('request limit reached')) {
            return {
              success: false,
              errorCode: 'RATE_LIMIT_REACHED',
              errorMessage: 'Meta API Rate Limit Reached: Meta Developer App has temporarily reached its hourly request limit (#4). Please wait a few minutes before trying again.',
              rawResponse: pageTokenData,
            };
          }
        } catch {
          // Fall back to token
        }

        const urls = parseMediaUrls(params.mediaUrl);
        const isCarousel = params.contentType === 'CAROUSEL' || urls.length > 1;

        // ==========================================
        // 0. FACEBOOK MULTI-PHOTO / CAROUSEL POST PUBLISHING
        // ==========================================
        if (isCarousel && urls.length > 0 && !isStory) {
          console.log(`[MetaService] Publishing Facebook Carousel with ${urls.length} images for Page ${params.pageId}`);
          const photoIds: string[] = [];

          for (let idx = 0; idx < urls.length; idx++) {
            const itemUrl = urls[idx];
            const isHttp = itemUrl.startsWith('http');

            if (!isHttp) {
              const localPath = resolveLocalPath(itemUrl);
              if (!localPath || !fs.existsSync(localPath)) {
                return {
                  success: false,
                  errorCode: 'LOCAL_FILE_MISSING',
                  errorMessage: `Local creative file not found on server for slide ${idx + 1}: ${itemUrl}`,
                };
              }
              const fileBuffer = fs.readFileSync(localPath);
              const blob = new Blob([fileBuffer]);
              const formData = new FormData();
              formData.append('source', blob, path.basename(localPath));
              formData.append('published', 'false');
              formData.append('access_token', pageAccessToken);

              const photoRes = await fetch(`https://graph.facebook.com/v20.0/${params.pageId}/photos`, {
                method: 'POST',
                body: formData,
              });
              const photoData: any = await photoRes.json();
              if (!photoRes.ok || !photoData.id) {
                return {
                  success: false,
                  errorCode: photoData.error?.code?.toString() || 'FB_CAROUSEL_PHOTO_ERROR',
                  errorMessage: `Facebook Carousel Photo ${idx + 1} Upload Error: ${photoData.error?.message || 'Failed to upload photo.'}`,
                  rawResponse: photoData,
                };
              }
              photoIds.push(photoData.id);
            } else {
              const photoRes = await fetch(`https://graph.facebook.com/v20.0/${params.pageId}/photos`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  url: itemUrl,
                  published: false,
                  access_token: pageAccessToken,
                }),
              });
              const photoData: any = await photoRes.json();
              if (!photoRes.ok || !photoData.id) {
                return {
                  success: false,
                  errorCode: photoData.error?.code?.toString() || 'FB_CAROUSEL_PHOTO_ERROR',
                  errorMessage: `Facebook Carousel Photo ${idx + 1} Upload Error: ${photoData.error?.message || 'Failed to upload photo.'}`,
                  rawResponse: photoData,
                };
              }
              photoIds.push(photoData.id);
            }
          }

          // Publish feed post attaching all uploaded photos
          const feedUrl = `https://graph.facebook.com/v20.0/${params.pageId}/feed`;
          const bodyParams = new URLSearchParams();
          if (params.caption) {
            bodyParams.append('message', params.caption);
          }
          bodyParams.append('access_token', pageAccessToken);
          photoIds.forEach((id, idx) => {
            bodyParams.append(`attached_media[${idx}]`, JSON.stringify({ media_fbid: id }));
          });

          const feedRes = await fetch(feedUrl, {
            method: 'POST',
            body: bodyParams,
          });
          const feedData: any = await feedRes.json();
          if (!feedRes.ok || feedData.error) {
            return {
              success: false,
              errorCode: feedData.error?.code?.toString() || 'FB_CAROUSEL_FEED_ERROR',
              errorMessage: `Facebook Carousel Feed Post Error: ${feedData.error?.message || 'Failed to publish carousel post.'}`,
              rawResponse: feedData,
            };
          }

          return {
            success: true,
            externalPostId: feedData.id,
            rawResponse: feedData,
          };
        }

        // ==========================================
        // 1. FACEBOOK STORY PUBLISHING (24-hr Story Carousel)
        // ==========================================
        if (isStory && !isVideo) {
          let photoId: string | null = null;

          if (!isHttpUrl) {
            const localPath = resolveLocalPath(params.mediaUrl);
            if (!localPath || !fs.existsSync(localPath)) {
              return {
                success: false,
                errorCode: 'LOCAL_FILE_MISSING',
                errorMessage: `Local creative file not found on server at: ${params.mediaUrl}`,
              };
            }
            const fileBuffer = fs.readFileSync(localPath);
            const blob = new Blob([fileBuffer]);
            const formData = new FormData();
            formData.append('source', blob, path.basename(localPath));
            formData.append('published', 'false'); // CRITICAL: published=false prevents photo from posting to Page Wall Feed!
            formData.append('access_token', pageAccessToken);

            const uploadRes = await fetch(`https://graph.facebook.com/v20.0/${params.pageId}/photos`, {
              method: 'POST',
              body: formData,
            });
            const uploadData: any = await uploadRes.json();
            if (!uploadRes.ok || !uploadData.id) {
              return {
                success: false,
                errorCode: uploadData.error?.code?.toString() || 'FB_STORY_UPLOAD_ERROR',
                errorMessage: `Facebook Story Photo Upload Error: ${uploadData.error?.message || 'Failed to upload photo for story.'}`,
                rawResponse: uploadData,
              };
            }
            photoId = uploadData.id;
          } else {
            const uploadRes = await fetch(`https://graph.facebook.com/v20.0/${params.pageId}/photos`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                url: params.mediaUrl,
                published: false, // CRITICAL: published=false prevents photo from posting to Page Wall Feed!
                access_token: pageAccessToken,
              }),
            });
            const uploadData: any = await uploadRes.json();
            if (!uploadRes.ok || !uploadData.id) {
              return {
                success: false,
                errorCode: uploadData.error?.code?.toString() || 'FB_STORY_UPLOAD_ERROR',
                errorMessage: `Facebook Story Photo Upload Error: ${uploadData.error?.message || 'Failed to upload photo for story.'}`,
                rawResponse: uploadData,
              };
            }
            photoId = uploadData.id;
          }

          // Step 2: Publish photo to Page Story
          const storyRes = await fetch(`https://graph.facebook.com/v20.0/${params.pageId}/photo_stories`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              photo_id: photoId,
              access_token: pageAccessToken,
            }),
          });
          const storyData: any = await storyRes.json();
          if (!storyRes.ok || storyData.error) {
            return {
              success: false,
              errorCode: storyData.error?.code?.toString() || 'FB_STORY_PUBLISH_ERROR',
              errorMessage: `Facebook Story Publish Error: ${storyData.error?.message || 'Failed to publish to Facebook Page Story.'}`,
              rawResponse: storyData,
            };
          }

          return {
            success: true,
            externalPostId: storyData.post_id || storyData.id || photoId,
            rawResponse: storyData,
          };
        }

        // ==========================================
        // 2. FACEBOOK REGULAR POST & REEL PUBLISHING
        // ==========================================
        const publishUrl = isVideo
          ? `https://graph.facebook.com/v20.0/${params.pageId}/videos`
          : `https://graph.facebook.com/v20.0/${params.pageId}/photos`;

        if (!isHttpUrl) {
          // Local file upload directly to Facebook Page using multipart/form-data
          const localPath = resolveLocalPath(params.mediaUrl);
          if (!localPath || !fs.existsSync(localPath)) {
            return {
              success: false,
              errorCode: 'LOCAL_FILE_MISSING',
              errorMessage: `Local creative file not found on server at: ${params.mediaUrl}`,
            };
          }

          const fileBuffer = fs.readFileSync(localPath);
          const blob = new Blob([fileBuffer]);
          const formData = new FormData();
          formData.append('source', blob, path.basename(localPath));
          if (isVideo) {
            formData.append('description', params.caption);
          } else {
            formData.append('message', params.caption);
          }
          formData.append('access_token', pageAccessToken);

          const res = await fetch(publishUrl, {
            method: 'POST',
            body: formData,
          });

          const data: any = await res.json();
          if (!res.ok || data.error) {
            if (data.error?.code === 4 || data.error?.message?.includes('request limit reached')) {
              return {
                success: false,
                errorCode: 'RATE_LIMIT_REACHED',
                errorMessage: 'Meta API Rate Limit Reached: Meta Developer App has temporarily reached its hourly request limit (#4). Please wait a few minutes before trying again.',
                rawResponse: data,
              };
            }
            let errorMsg = data.error?.message || (isVideo ? 'Failed to upload video/reel to Facebook Page.' : 'Failed to upload photo to Facebook Page.');
            if (errorMsg.includes('publish_actions')) {
              errorMsg = `Facebook Page Permission Error (${params.pageId}): A direct Page Access Token is required to post on behalf of this Page. Please ensure your connected Facebook User has Task/Admin access on this Page in Meta Business Suite, or connect with the Page Access Token.`;
            }
            return {
              success: false,
              errorCode: data.error?.code?.toString() || 'FB_API_ERROR',
              errorMessage: `Facebook Page Error: ${errorMsg}`,
              rawResponse: data,
            };
          }

          return {
            success: true,
            externalPostId: data.post_id || data.id,
            rawResponse: data,
          };
        } else {
          // Remote HTTP URL
          const res = await fetch(publishUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(
              isVideo
                ? {
                    file_url: params.mediaUrl,
                    description: params.caption,
                    access_token: pageAccessToken,
                  }
                : {
                    url: params.mediaUrl,
                    message: params.caption,
                    access_token: pageAccessToken,
                  }
            ),
          });

          const data: any = await res.json();
          if (!res.ok || data.error) {
            if (data.error?.code === 4 || data.error?.message?.includes('request limit reached')) {
              return {
                success: false,
                errorCode: 'RATE_LIMIT_REACHED',
                errorMessage: 'Meta API Rate Limit Reached: Meta Developer App has temporarily reached its hourly request limit (#4). Please wait a few minutes before trying again.',
                rawResponse: data,
              };
            }
            let errorMsg = data.error?.message || (isVideo ? 'Failed to publish video to Facebook Page.' : 'Failed to publish to Facebook Page.');
            if (errorMsg.includes('publish_actions')) {
              errorMsg = `Facebook Page Permission Error (${params.pageId}): A direct Page Access Token is required to post on behalf of this Page. Please ensure your connected Facebook User has Task/Admin access on this Page in Meta Business Suite, or connect with the Page Access Token.`;
            }
            return {
              success: false,
              errorCode: data.error?.code?.toString() || 'FB_API_ERROR',
              errorMessage: `Facebook Page Error: ${errorMsg}`,
              rawResponse: data,
            };
          }

          return {
            success: true,
            externalPostId: data.post_id || data.id,
            rawResponse: data,
          };
        }
      } catch (err: any) {
        return {
          success: false,
          errorCode: 'NETWORK_ERROR',
          errorMessage: `Facebook Graph API connection failure: ${err.message}`,
        };
      }
    }

    const externalPostId = `fb_page_${Date.now()}_${Math.random().toString(36).substr(2, 7)}`;
    return {
      success: true,
      externalPostId,
      rawResponse: {
        id: externalPostId,
        post_url: `https://facebook.com/${params.pageId}/posts/${externalPostId}`,
        created_time: new Date().toISOString(),
      },
    };
  }

  /**
   * Posts an automated first comment to an Instagram Media item (Post / Reel)
   * Meta Graph API v20.0: POST /{ig-media-id}/comments?message={comment_text}
   */
  static async postInstagramComment(params: {
    mediaId: string;
    accessToken: string;
    message: string;
  }): Promise<{ success: boolean; commentId?: string; errorMessage?: string; rawResponse?: any }> {
    const token = params.accessToken || process.env.META_DEFAULT_ACCESS_TOKEN || '';
    if (!token || token === 'EXPIRED') {
      return { success: false, errorMessage: 'Instagram comment failed: Missing access token.' };
    }

    if (!params.mediaId || !params.message) {
      return { success: false, errorMessage: 'Missing mediaId or comment message.' };
    }

    if (token.startsWith('EAA')) {
      try {
        const commentUrl = `https://graph.facebook.com/v20.0/${params.mediaId}/comments`;
        const res = await fetch(commentUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: params.message,
            access_token: token,
          }),
        });

        const data: any = await res.json();
        if (!res.ok || data.error) {
          console.warn('[MetaService] Instagram comment warning:', data.error);
          return {
            success: false,
            errorMessage: `Instagram Comment Error: ${data.error?.message || 'Failed to post comment.'}`,
            rawResponse: data,
          };
        }

        return {
          success: true,
          commentId: data.id,
          rawResponse: data,
        };
      } catch (err: any) {
        return {
          success: false,
          errorMessage: `Instagram comment network failure: ${err.message}`,
        };
      }
    }

    // Sandbox simulation fallback for testing
    const commentId = `ig_cmt_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
    return {
      success: true,
      commentId,
      rawResponse: { id: commentId, text: params.message },
    };
  }

  /**
   * Posts an automated first comment to a Facebook Page Post
   * Meta Graph API v20.0: POST /{page-post-id}/comments?message={comment_text}
   */
  static async postFacebookComment(params: {
    postId: string;
    accessToken: string;
    message: string;
  }): Promise<{ success: boolean; commentId?: string; errorMessage?: string; rawResponse?: any }> {
    const token = params.accessToken || process.env.META_DEFAULT_ACCESS_TOKEN || '';
    if (!token || token === 'EXPIRED') {
      return { success: false, errorMessage: 'Facebook comment failed: Missing access token.' };
    }

    if (!params.postId || !params.message) {
      return { success: false, errorMessage: 'Missing postId or comment message.' };
    }

    if (token.startsWith('EAA')) {
      try {
        const commentUrl = `https://graph.facebook.com/v20.0/${params.postId}/comments`;
        const res = await fetch(commentUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: params.message,
            access_token: token,
          }),
        });

        const data: any = await res.json();
        if (!res.ok || data.error) {
          console.warn('[MetaService] Facebook comment warning:', data.error);
          return {
            success: false,
            errorMessage: `Facebook Comment Error: ${data.error?.message || 'Failed to post comment.'}`,
            rawResponse: data,
          };
        }

        return {
          success: true,
          commentId: data.id,
          rawResponse: data,
        };
      } catch (err: any) {
        return {
          success: false,
          errorMessage: `Facebook comment network failure: ${err.message}`,
        };
      }
    }

    // Sandbox simulation fallback
    const commentId = `fb_cmt_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
    return {
      success: true,
      commentId,
      rawResponse: { id: commentId, text: params.message },
    };
  }
}

