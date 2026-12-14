const fs = require('fs');
const os = require('os');
const path = require('path');
const { Router } = require('express');

const RUNTIME_COOKIES_PATH = path.join(os.tmpdir(), 'yt-dlp-youtube-cookies.txt');
let cachedCookiesSourceMtimeMs = null;
let cachedCookiesBase64 = null;
let missingCookiesWarnedPath = null;

function parseYtDlpJson(output) {
  return typeof output === 'string' ? JSON.parse(output) : output;
}

function getSourceUrl(output) {
  if (typeof output !== 'string') {
    throw new Error('yt-dlp did not return a source URL');
  }

  const sourceUrl = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('http://') || line.startsWith('https://'))
    .pop();

  if (!sourceUrl) {
    throw new Error('Failed to resolve YouTube source audio URL');
  }

  return sourceUrl;
}

function resolveYoutubeCookiesPath() {
  const cookiesPath = process.env.YTDLP_COOKIES && process.env.YTDLP_COOKIES.trim();
  if (cookiesPath) {
    try {
      const stat = fs.statSync(cookiesPath);
      if (stat.isFile() && stat.size > 0) {
        if (cachedCookiesSourceMtimeMs !== stat.mtimeMs || !fs.existsSync(RUNTIME_COOKIES_PATH)) {
          fs.copyFileSync(cookiesPath, RUNTIME_COOKIES_PATH);
          fs.chmodSync(RUNTIME_COOKIES_PATH, 0o600);
          cachedCookiesSourceMtimeMs = stat.mtimeMs;
        }
        missingCookiesWarnedPath = null;
        return RUNTIME_COOKIES_PATH;
      }
    } catch {
      if (missingCookiesWarnedPath !== cookiesPath) {
        console.warn(`[${new Date().toISOString()}] YTDLP_COOKIES file not found or unreadable: ${cookiesPath}`);
        missingCookiesWarnedPath = cookiesPath;
      }
      return null;
    }
  }

  const cookiesBase64 = process.env.YTDLP_COOKIES_BASE64 && process.env.YTDLP_COOKIES_BASE64.trim();
  if (cookiesBase64) {
    if (cachedCookiesBase64 !== cookiesBase64 || !fs.existsSync(RUNTIME_COOKIES_PATH)) {
      const decoded = Buffer.from(cookiesBase64, 'base64').toString('utf8');
      if (!decoded.trim()) return null;
      fs.writeFileSync(RUNTIME_COOKIES_PATH, decoded, { mode: 0o600 });
      cachedCookiesBase64 = cookiesBase64;
    }
    return RUNTIME_COOKIES_PATH;
  }

  return null;
}

function getYoutubeBaseFlags() {
  const flags = {};
  const extractorArgs = process.env.YTDLP_YOUTUBE_EXTRACTOR_ARGS;
  if (extractorArgs) flags.extractorArgs = extractorArgs;
  const cookiesPath = resolveYoutubeCookiesPath();
  if (cookiesPath) flags.cookies = cookiesPath;
  return flags;
}

function createYoutubeRouter({ runYtDlp, spawn, getFfmpegCommand, extractVideoId, parseLimit, parseBitrate }) {
  const router = Router();

  router.get('/info', async (req, res) => {
    const { videoId, url } = req.query;
    const resolvedVideoId = extractVideoId(videoId || url);

    if (!resolvedVideoId) {
      return res.status(400).json({
        success: false,
        error: 'Missing or invalid videoId/url. Example: /youtube/info?videoId=dQw4w9WgXcQ'
      });
    }

    try {
      const stdout = await runYtDlp(`https://www.youtube.com/watch?v=${resolvedVideoId}`, {
        ...getYoutubeBaseFlags(),
        noPlaylist: true,
        dumpSingleJson: true,
        skipDownload: true
      });

      res.json({ success: true, info: parseYtDlpJson(stdout) });
    } catch (error) {
      console.error(`[${new Date().toISOString()}] YouTube info error:`, error.message);
      res.status(500).json({ success: false, error: 'Failed to fetch YouTube video info' });
    }
  });

  router.get('/search', async (req, res) => {
    const { q } = req.query;
    const limit = parseLimit(req.query.limit, 10, 50);

    if (!q) {
      return res.status(400).json({ success: false, error: 'Missing query parameter: q' });
    }

    try {
      const stdout = await runYtDlp(`ytsearch${limit}:${q}`, {
        ...getYoutubeBaseFlags(),
        flatPlaylist: true,
        dumpSingleJson: true
      });
      const payload = parseYtDlpJson(stdout);
      const entries = Array.isArray(payload.entries) ? payload.entries : [];
      const songs = entries.map((item) => {
        const id = item.id || item.url;
        return id ? {
          id,
          title: item.title || 'Unknown title',
          channel: item.uploader || item.channel || null,
          url: `https://www.youtube.com/watch?v=${id}`
        } : null;
      }).filter(Boolean);

      res.json({ success: true, query: q, count: songs.length, songs });
    } catch (error) {
      console.error(`[${new Date().toISOString()}] YouTube search error:`, error.message);
      res.status(500).json({ success: false, error: 'Failed to search songs from YouTube' });
    }
  });

  router.get("/stream/mp3", async (req, res) => {
    const { videoId, url } = req.query;
    const bitrate = parseBitrate(req.query.bitrate);
    const resolvedVideoId = extractVideoId(videoId || url);
    if (!resolvedVideoId) {
      return res.status(400).json({
        success: false,
        error:
          "Missing or invalid videoId/url. Example: /stream/mp3?videoId=dQw4w9WgXcQ",
      });
    }

    try {
      const videoUrl = `https://www.youtube.com/watch?v=${resolvedVideoId}`;
      const stdout = await runYtDlp(videoUrl, {
        ...getYoutubeBaseFlags(),
        f: "bestaudio/best",
        noPlaylist: true,
        getUrl: true,
      });

      const sourceUrl = getSourceUrl(stdout);

      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Cache-Control", "no-store");

      const ffmpeg = spawn(
        getFfmpegCommand(),
        [
          "-i",
          sourceUrl,
          "-vn",
          "-acodec",
          "libmp3lame",
          "-ab",
          bitrate,
          "-f",
          "mp3",
          "pipe:1",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );

      ffmpeg.stdout.pipe(res);

      ffmpeg.on("error", (err) => {
        console.error(
          `[${new Date().toISOString()}] ffmpeg spawn error:`,
          err.message,
        );
        if (!res.headersSent) {
          res
            .status(500)
            .json({ success: false, error: "Failed to start MP3 transcoder" });
        } else {
          res.end();
        }
      });

      ffmpeg.on("close", () => {
        if (!res.writableEnded) {
          res.end();
        }
      });

      req.on("close", () => {
        if (!ffmpeg.killed) {
          ffmpeg.kill("SIGKILL");
        }
      });
    } catch (error) {
      console.error(
        `[${new Date().toISOString()}] stream/mp3 error:`,
        error.message,
      );
      const errorMessage = String(error.message || "");
      const isFfmpegMissing = errorMessage.includes("ffmpeg is unavailable");
      const isUnavailable =
        errorMessage.includes("This video is not available") ||
        errorMessage.includes("Video unavailable") ||
        errorMessage.includes("Private video") ||
        errorMessage.includes("Sign in to confirm your age");

      res.status(500).json({
        success: false,
        error: isFfmpegMissing
          ? "MP3 transcoder is unavailable on server"
          : isUnavailable
            ? "Video is unavailable or restricted on YouTube"
            : "Failed to stream MP3 from YouTube",
      });
    }
  });

  router.get('/play', async (req, res) => {
    const { videoId, url } = req.query;
    const bitrate = parseBitrate(req.query.bitrate);
    const resolvedVideoId = extractVideoId(videoId || url);
    if (!resolvedVideoId) return res.status(400).json({ success: false, error: 'Missing or invalid videoId/url' });

    try {
      const stdout = await runYtDlp(`https://www.youtube.com/watch?v=${resolvedVideoId}`, {
        ...getYoutubeBaseFlags(),
        noPlaylist: true,
        getTitle: true
      });
      const baseUrl = `${req.protocol}://${req.get('host')}`;
      res.json({ success: true, id: resolvedVideoId, title: stdout.trim().split('\n')[0] || 'Unknown title', url: `${baseUrl}/youtube/stream/mp3?videoId=${resolvedVideoId}&bitrate=${encodeURIComponent(bitrate)}`, format: 'audio/mpeg', source: 'youtube', quality: `mp3-${bitrate}` });
    } catch (error) {
      console.error(`[${new Date().toISOString()}] YouTube play error:`, error.message);
      res.status(500).json({ success: false, error: 'Failed to prepare MP3 play URL' });
    }
  });

  router.get('/recommends', async (req, res) => {
    const { videoId, url } = req.query;
    const resolvedVideoId = extractVideoId(videoId || url);
    const limit = parseLimit(req.query.limit, 10, 50);
    if (!resolvedVideoId) return res.status(400).json({ success: false, error: 'Missing or invalid videoId/url' });

    try {
      const stdout = await runYtDlp(`https://www.youtube.com/watch?v=${resolvedVideoId}&list=RD${resolvedVideoId}`, {
        ...getYoutubeBaseFlags(),
        flatPlaylist: true,
        playlistEnd: limit + 1,
        dumpSingleJson: true
      });
      const payload = parseYtDlpJson(stdout);
      const entries = Array.isArray(payload.entries) ? payload.entries : [];
      const songs = entries.map((item) => {
        const id = item.id || item.url;
        return !id || id === resolvedVideoId ? null : { id, title: item.title || 'Unknown title', channel: item.uploader || item.channel || null, url: `https://www.youtube.com/watch?v=${id}` };
      }).filter(Boolean).slice(0, limit);
      res.json({ success: true, sourceVideoId: resolvedVideoId, count: songs.length, songs });
    } catch (error) {
      console.error(`[${new Date().toISOString()}] YouTube recommends error:`, error.message);
      res.status(500).json({ success: false, error: 'Failed to fetch recommends from YouTube' });
    }
  });

  return router;
}

module.exports = { createYoutubeRouter };
