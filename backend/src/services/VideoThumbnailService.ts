import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';

export class VideoThumbnailService {
  private static cachedFfmpegPath: string | null = null;

  public static getFfmpegPath(): string | null {
    if (this.cachedFfmpegPath) return this.cachedFfmpegPath;

    const candidatePaths = [
      'C:\\Python312\\Lib\\site-packages\\imageio_ffmpeg\\binaries\\ffmpeg-win-x86_64-v7.1.exe',
      'C:\\Python311\\Lib\\site-packages\\imageio_ffmpeg\\binaries\\ffmpeg-win-x86_64-v7.1.exe',
      'C:\\Python310\\Lib\\site-packages\\imageio_ffmpeg\\binaries\\ffmpeg-win-x86_64-v7.1.exe',
      'ffmpeg',
      'ffmpeg.exe',
    ];

    for (const p of candidatePaths) {
      if (p.includes('\\') || p.includes('/')) {
        if (fs.existsSync(p)) {
          this.cachedFfmpegPath = p;
          return p;
        }
      }
    }

    this.cachedFfmpegPath = 'ffmpeg';
    return this.cachedFfmpegPath;
  }

  public static async extractFrame(videoPath: string, outputPath?: string, timeOffsetSec = 2): Promise<string | null> {
    if (!fs.existsSync(videoPath)) {
      console.warn('[VideoThumbnailService] Video file not found:', videoPath);
      return null;
    }

    const ext = path.extname(videoPath);
    const targetOutput = outputPath || path.join(
      path.dirname(videoPath),
      `${path.basename(videoPath, ext)}_thumb.jpg`
    );

    if (fs.existsSync(targetOutput)) {
      const stats = fs.statSync(targetOutput);
      if (stats.size > 1000) {
        return targetOutput;
      }
    }

    const ffmpeg = this.getFfmpegPath();
    if (!ffmpeg) return null;

    const timeStr = `00:00:0${Math.max(1, Math.min(9, Math.floor(timeOffsetSec)))}`;

    return new Promise((resolve) => {
      execFile(
        ffmpeg,
        ['-y', '-ss', timeStr, '-i', videoPath, '-vframes', '1', '-q:v', '2', targetOutput],
        (err) => {
          if (err) {
            execFile(
              ffmpeg,
              ['-y', '-ss', '00:00:01', '-i', videoPath, '-vframes', '1', '-q:v', '2', targetOutput],
              (fallbackErr) => {
                if (fallbackErr || !fs.existsSync(targetOutput)) {
                  console.warn('[VideoThumbnailService] Failed to extract thumbnail:', fallbackErr || err);
                  resolve(null);
                } else {
                  resolve(targetOutput);
                }
              }
            );
          } else if (fs.existsSync(targetOutput)) {
            resolve(targetOutput);
          } else {
            resolve(null);
          }
        }
      );
    });
  }

  public static async getVideoThumbnailAsDataUrl(videoPath: string): Promise<string | null> {
    try {
      const thumbPath = await this.extractFrame(videoPath);
      if (thumbPath && fs.existsSync(thumbPath)) {
        const buffer = fs.readFileSync(thumbPath);
        return `data:image/jpeg;base64,${buffer.toString('base64')}`;
      }
    } catch (err) {
      console.warn('[VideoThumbnailService] Error getting thumbnail data URL:', err);
    }
    return null;
  }
}
