/**
 * Subtitle URLs are self-describing.
 *
 * The addon keeps no state between the subtitle list and the moment the player
 * fetches a file, so everything needed to produce that file is in the URL: the
 * user's settings, which file to fetch, and which file to align it against.
 * That keeps the addon a plain stateless service that can be restarted or run
 * behind several instances without losing anything.
 */

export interface FileRef {
  fileId: number;
  /** Needed only to pick a code page if the file turns out not to be UTF-8. */
  lang: string;
  /** Set when the text has to be translated before it is served. */
  translateTo?: "pl";
  /** The film or series, so the translation can use its established Polish names. */
  imdbId?: number;
}

/** "123.sk" for a file as it is, "123.sk.pl.tt456" for one translated into Polish. */
export function encodeRef(ref: FileRef): string {
  const file = `${ref.fileId}.${ref.lang}`;
  if (!ref.translateTo) return file;
  const translated = `${file}.${ref.translateTo}`;
  return ref.imdbId ? `${translated}.tt${ref.imdbId}` : translated;
}

export function decodeRef(token: string | undefined): FileRef | null {
  if (!token) return null;
  const [idPart, langPart = "en", translateTo, imdbPart] = token.split(".");
  const fileId = Number(idPart);
  if (!Number.isInteger(fileId) || fileId <= 0) return null;
  const lang = langPart.toLowerCase().replace(/[^a-z-]/g, "") || "en";

  if (translateTo === undefined) return { fileId, lang };
  if (translateTo !== "pl") return null;

  const imdbId = Number(/^tt(\d{1,10})$/.exec(imdbPart ?? "")?.[1] ?? 0);
  return imdbId > 0 ? { fileId, lang, translateTo, imdbId } : { fileId, lang, translateTo };
}

/** A readable, safe last path segment. Players show it, so keep it tidy. */
export function slugify(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,4}$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return cleaned || "subtitle";
}

/** Serve one OpenSubtitles file as-is, only re-encoded to UTF-8. */
export function directUrl(
  base: string,
  configToken: string,
  file: FileRef,
  slug: string,
  ext: string,
): string {
  return `${base}/${configToken}/s/${encodeRef(file)}/${slug}.${ext}`;
}

/**
 * Everything needed to find the video file again, packed into one path segment.
 *
 * The addon holds no state between listing subtitles and serving one, so the
 * details Stremio sent have to travel in the URL along with everything else.
 */
export interface VideoHint {
  videoHash: string | undefined;
  videoSize: number | undefined;
  filename: string | undefined;
}

export function encodeHint(hint: VideoHint): string {
  const packed = {
    h: hint.videoHash,
    s: hint.videoSize,
    n: hint.filename,
  };
  const entries = Object.entries(packed).filter(([, v]) => v !== undefined && v !== "");
  return Buffer.from(JSON.stringify(Object.fromEntries(entries)), "utf8").toString("base64url");
}

export function decodeHint(token: string | undefined): VideoHint | null {
  if (!token) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const size = Number(record["s"]);
    return {
      videoHash: typeof record["h"] === "string" ? record["h"] : undefined,
      videoSize: Number.isFinite(size) && size > 0 ? size : undefined,
      filename: typeof record["n"] === "string" ? record["n"] : undefined,
    };
  } catch {
    return null;
  }
}

/** Serve one file aligned to a reference read out of the video itself. */
export function embeddedUrl(
  base: string,
  configToken: string,
  hint: VideoHint,
  file: FileRef,
  slug: string,
  ext: string,
): string {
  return `${base}/${configToken}/f/${encodeHint(hint)}/${encodeRef(file)}/${slug}.${ext}`;
}

/** Serve one file aligned to another. */
export function syncUrl(
  base: string,
  configToken: string,
  anchor: FileRef,
  file: FileRef,
  slug: string,
  ext: string,
): string {
  return `${base}/${configToken}/x/${encodeRef(anchor)}/${encodeRef(file)}/${slug}.${ext}`;
}
