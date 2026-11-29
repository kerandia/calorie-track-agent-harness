import { Spectrum, richlink } from "@spectrum-ts/core";
import { slimEnvelopeSchema, verifySpectrumSignature } from "@spectrum-ts/core/webhook";
import { imessage } from "@spectrum-ts/imessage";
import type { Channel } from "./channel.js";
import type { InboxItem, MediaRef } from "./inbox.js";
import { assertTenantId } from "./message.js";
import { isPreviewLink, splitPreviewLinks } from "./previewLinks.js";

// iMessage through Photon Spectrum (managed iMessage lines).
//
// Inbound: Spectrum POSTs a signed JSON "messages" event to /im/webhook. We
// verify and normalize it ourselves instead of using `app.webhook()`: that
// helper runs its handler AFTER the HTTP response, and Cloud Run (request-based
// billing) gives a process no CPU once the response is sent — the inbox write
// would race the throttle. Here the inbox write happens before we ack.
//
// Outbound: Spectrum has no HTTP send API. Replies, typing and attachment
// downloads go through the SDK's gRPC client, created lazily inside the
// /im/process request. We never read `app.messages`, so the SDK never opens
// its own inbound stream — webhooks stay the only inbound path.

/** Tenant ids for iMessage users: the Apple handle (E.164 number or email). */
export const imessageTenantId = (handle: string): string =>
  assertTenantId(`im:${handle.trim().toLowerCase()}`);

export type ImessageDelivery = {
  /** The tenant this handle gets when it isn't linked to another account. */
  tenantId: string;
  /** Apple's sender handle as delivered: an E.164 number or an email. */
  handle: string;
  /** Spectrum space id, e.g. "any;-;+15550100" for a DM. */
  spaceId: string;
  /** Line the conversation lives on: an E.164 number, or "shared" (pooled). */
  phone: string;
  /** Null when the event carries nothing we act on (a tapback, a video…). */
  item: InboxItem | null;
};

export type ParseResult =
  | { ok: true; delivery: ImessageDelivery | null }
  | { ok: false; status: 400 | 401; reason: string };

type Slim = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const EXT_MIMES: Record<string, string> = {
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".hif": "image/heif",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".m4a": "audio/x-m4a",
  ".mp4": "audio/mp4",
  ".aac": "audio/aac",
  ".caf": "audio/x-caf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".oga": "audio/ogg",
};

/** Apple's rich-link sidecar. The URL stays in the message text. */
const isPluginPreviewName = (name?: string): boolean =>
  !!name?.trim().toLowerCase().endsWith(".pluginpayloadattachment");

const isPluginUti = (uti?: string): boolean => !!uti?.toLowerCase().includes("pluginpayload");

/** Object-replacement and zero-width characters Apple leaves inside a link bubble. */
const INVISIBLE = /[\uFFFC\u200B-\u200D\uFEFF]/g;

/**
 * Normalize an iMessage attachment's MIME type, falling back to its filename
 * extension when macOS `chat.db` reports `application/octet-stream` or empty.
 * Drops `.pluginPayloadAttachment` link-preview sidecars.
 */
export function normalizeAttachmentMime(
  mimeType: string | undefined,
  fileName?: string,
): string | undefined {
  if (isPluginPreviewName(fileName)) return undefined;

  const lowerName = fileName?.trim().toLowerCase();
  const clean = mimeType?.split(";")[0]?.trim().toLowerCase() || undefined;
  if (clean && clean !== "application/octet-stream") {
    return clean === "image/jpg" ? "image/jpeg" : clean;
  }
  if (lowerName) {
    const dot = lowerName.lastIndexOf(".");
    if (dot !== -1) {
      const mapped = EXT_MIMES[lowerName.slice(dot)];
      if (mapped) return mapped;
    }
  }
  return clean;
}

const cleanText = (raw: string): string => raw.replace(INVISIBLE, "").trim();

function pushText(into: InboxItem, raw: string | undefined): void {
  const t = raw ? cleanText(raw) : "";
  if (!t) return;
  into.text = into.text ? `${into.text}\n${t}` : t;
}

/** Append a URL once. A maps link often also sits on the preview image or the app card. */
function pushUrl(into: InboxItem, raw: string | undefined): void {
  const t = raw ? cleanText(raw) : "";
  if (!/^https?:\/\//i.test(t)) return;
  if (into.text?.includes(t)) return;
  pushText(into, t);
}

/**
 * Facts about an image we kept, so a link-preview card can be dropped after
 * the URL that rode with it has been collected. Camera shots stay.
 */
type PhotoFact = {
  name?: string;
  mimeType: string;
  size?: number;
  /** Hidden sidecar, plugin payload, or the image object itself carried the URL. */
  forcePreview: boolean;
};

/** Under this, a non-camera JPEG next to a Maps link is the preview card, not a photo. */
const PREVIEW_IMAGE_BYTES = 400_000;

/** Fresh each call: a shared /g regexp keeps lastIndex across searches. */
const urlPattern = (): RegExp => /https?:\/\/[^\s<>"']+/gi;

function isCameraPhoto(fact: PhotoFact): boolean {
  const name = fact.name?.trim() ?? "";
  if (/^IMG_\d+/i.test(name) || /^screenshot\b/i.test(name)) return true;
  if (fact.mimeType === "image/heic" || fact.mimeType === "image/heif") return true;
  return /\.(?:heic|heif)$/i.test(name);
}

function isGoogleMapsUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw.replace(/[.,;:!?)\]]+$/, ""));
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "maps.app.goo.gl" || host === "maps.google.com" || host.startsWith("maps.google.")) return true;
  return /^google\./.test(host) && url.pathname.startsWith("/maps");
}

function containsMapsUrl(text: string): boolean {
  for (const match of text.matchAll(urlPattern())) {
    if (isGoogleMapsUrl(match[0])) return true;
  }
  return false;
}

/** The bubble is one or more links and nothing the user typed beside them. */
function isLinkOnly(text: string): boolean {
  const rest = text.replace(urlPattern(), "").replace(/\s+/g, "");
  return rest.length === 0 && /https?:\/\//i.test(text);
}

/**
 * The image is the card Messages draws for a link, not a photo the user sent.
 * A camera shot sent with a link stays. A Maps link's preview JPEG does not,
 * including when the URL lived on the card (`miniApp.url`) rather than in the text.
 */
function isPreviewPhoto(fact: PhotoFact, text: string | undefined): boolean {
  if (fact.forcePreview) return true;
  if (!text || isCameraPhoto(fact)) return false;
  if (isLinkOnly(text)) return true;
  return (
    containsMapsUrl(text) &&
    typeof fact.size === "number" &&
    fact.size < PREVIEW_IMAGE_BYTES
  );
}

function photoFact(content: Slim, mimeType: string): PhotoFact {
  const name = str(content.name);
  return {
    name,
    mimeType,
    size: typeof content.size === "number" ? content.size : undefined,
    forcePreview:
      content.isHidden === true ||
      content.is_hidden === true ||
      isPluginUti(str(content.uti)) ||
      isPluginPreviewName(name) ||
      /^https?:\/\//i.test(cleanText(str(content.url) ?? "")),
  };
}

/** Fold one content arm into the item being built. */
function addContent(content: Slim, into: InboxItem, photos: Map<string, PhotoFact>): void {
  switch (content.type) {
    case "text": {
      pushText(into, str(content.text));
      return;
    }
    case "richlink":
    case "app": {
      // `app` is an iMessage card (a Google Maps share). Its url is a string
      // on the wire when the worker inlined it; otherwise miniApp.url covers it.
      pushUrl(into, str(content.url));
      return;
    }
    case "attachment": {
      pushUrl(into, str(content.url));
      const ref = str(content.id);
      const mimeType = normalizeAttachmentMime(str(content.mimeType), str(content.name));
      if (!ref || !mimeType) return;
      const media: MediaRef = { ref, mimeType };
      if (mimeType.startsWith("image/")) {
        (into.photos ??= []).push(media);
        photos.set(ref, photoFact(content, mimeType));
      } else if (mimeType.startsWith("audio/") && !into.voice) into.voice = media;
      return;
    }
    case "voice": {
      const ref = str(content.id);
      if (!ref || into.voice) return;
      const mimeType =
        normalizeAttachmentMime(str(content.mimeType), str(content.name)) ?? "audio/x-m4a";
      into.voice = { ref, mimeType };
      return;
    }
    case "reply": {
      const inner = content.content;
      if (inner && typeof inner === "object") addContent(inner as Slim, into, photos);
      return;
    }
    case "group": {
      // An album, or a link bubble split into the URL plus its preview image.
      const items = Array.isArray(content.items) ? (content.items as Slim[]) : [];
      for (const it of items) {
        const inner = it.content;
        if (inner && typeof inner === "object") addContent(inner as Slim, into, photos);
      }
      return;
    }
    default:
      // reaction (tapback), contact, poll… — nothing for the agent yet.
      return;
  }
}

/**
 * A Google Maps share often puts the URL on the card (`miniApp`) and the map
 * thumbnail in a separate image. Hidden attachments are the same preview.
 */
function absorbExtraLinks(message: Slim, into: InboxItem, photos: Map<string, PhotoFact>): void {
  const mini = message.miniApp;
  if (mini && typeof mini === "object") pushUrl(into, str((mini as Slim).url));

  const meta = message.attachmentMetadata;
  if (!Array.isArray(meta)) return;
  for (const raw of meta) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Slim;
    const guid = str(rec.guid);
    const fact = guid ? photos.get(guid) : undefined;
    if (!fact) continue;
    if (rec.isHidden === true || isPluginPreviewName(str(rec.fileName)) || isPluginUti(str(rec.uti))) {
      fact.forcePreview = true;
    }
    if (!fact.name) fact.name = str(rec.fileName);
    if (fact.size === undefined && typeof rec.totalBytes === "number") fact.size = rec.totalBytes;
  }
}

function dropLinkPreviewPhotos(into: InboxItem, photos: Map<string, PhotoFact>): void {
  if (!into.photos?.length) return;
  const kept = into.photos.filter((photo) => {
    const fact = photos.get(photo.ref);
    return !fact || !isPreviewPhoto(fact, into.text);
  });
  if (kept.length === 0) delete into.photos;
  else into.photos = kept;
}

/**
 * Verify a Spectrum webhook delivery and normalize it. `headers` keys must be
 * lowercased; `rawBody` must be the exact bytes received.
 */
export async function parseImessageWebhook(input: {
  rawBody: Uint8Array;
  headers: Record<string, string>;
  secret: string;
  now?: number;
}): Promise<ParseResult> {
  const verified = await verifySpectrumSignature(input);
  if (!verified.ok) return { ok: false, status: 401, reason: verified.reason };

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(input.rawBody));
  } catch {
    return { ok: false, status: 400, reason: "invalid-json" };
  }
  const parsed = slimEnvelopeSchema.safeParse(json);
  if (!parsed.success) return { ok: false, status: 400, reason: "invalid-envelope" };
  const { event, message } = parsed.data;
  const space = (parsed.data.space ?? message.space) as Slim & { id: string };

  // Only 1:1 inbound messages from a known sender. Group chats are out of scope
  // (and unavailable on shared-pool lines anyway).
  if (event !== "messages" || message.direction !== "inbound") return { ok: true, delivery: null };
  if (space.type !== "dm" || !message.sender?.id) return { ok: true, delivery: null };

  const phone = str(space.phone) ?? "shared";
  const item: InboxItem = {
    id: message.id,
    received_at: Date.now(),
    via: { channel: "imessage", spaceId: space.id, phone },
  };
  const photos = new Map<string, PhotoFact>();
  addContent(message.content as Slim, item, photos);
  absorbExtraLinks(message as unknown as Slim, item, photos);
  dropLinkPreviewPhotos(item, photos);
  const hasContent = Boolean(item.text || item.photos?.length || item.voice);

  return {
    ok: true,
    delivery: {
      tenantId: imessageTenantId(message.sender.id),
      handle: message.sender.id,
      spaceId: space.id,
      phone,
      item: hasContent ? item : null,
    },
  };
}

// ── Outbound & attachment download (SDK) ───────────────────────────────────

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} not set`);
  return v;
};

let _app: ReturnType<typeof createApp> | null = null;

function createApp() {
  return Spectrum({
    projectId: env("SPECTRUM_PROJECT_ID"),
    projectSecret: env("SPECTRUM_PROJECT_SECRET"),
    providers: [imessage.config()],
    // Info-level SDK logs can carry phone numbers; our own telemetry keeps
    // tenant identifiers and content out of Cloud Run logs.
    options: { logLevel: "warn" },
  });
}

/** One SDK instance per process; a failed init is retried on the next call. */
async function spectrumIm() {
  if (!_app) {
    _app = createApp();
    _app.catch(() => {
      _app = null;
    });
  }
  return imessage(await _app);
}

export type RemoteAttachmentLike = {
  name?: string;
  mimeType?: string;
  size?: number;
  read: () => Promise<Uint8Array>;
};

const ATTACHMENT_RETRY_DELAYS_MS = [500, 1200, 2500];

const isRetryableAttachmentError = (err: unknown): boolean => {
  const e = err as { code?: unknown; retryable?: unknown } | null;
  return e?.code === "attachmentNotReady" || e?.retryable === true;
};

/**
 * Download an iMessage attachment, waiting briefly if macOS `imtransferagent`
 * is still pulling the file from CloudKit (`attachmentNotReady`, 0 bytes, or
 * fewer bytes than `att.size` reports).
 */
export async function readImessageAttachment(
  getAttachment: (guid: string, phone: string) => Promise<RemoteAttachmentLike | undefined | null>,
  media: MediaRef,
  phone: string,
  delaysMs: readonly number[] = ATTACHMENT_RETRY_DELAYS_MS,
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  let lastPartial: { bytes: Uint8Array; mimeType: string } | null = null;

  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, delaysMs[attempt - 1]!));
    }
    let att: RemoteAttachmentLike | undefined | null;
    try {
      att = await getAttachment(media.ref, phone);
    } catch (err) {
      if (attempt < delaysMs.length && isRetryableAttachmentError(err)) continue;
      throw err;
    }
    if (!att) {
      if (attempt < delaysMs.length) continue;
      return lastPartial;
    }

    let raw: Uint8Array;
    try {
      raw = await att.read();
    } catch (err) {
      if (attempt < delaysMs.length && isRetryableAttachmentError(err)) continue;
      throw err;
    }

    const bytes = new Uint8Array(raw);
    if (bytes.length === 0) continue;

    const mimeType =
      normalizeAttachmentMime(att.mimeType, att.name) ??
      normalizeAttachmentMime(media.mimeType, att.name) ??
      "";
    if (typeof att.size === "number" && att.size > 0 && bytes.length < att.size) {
      lastPartial = { bytes, mimeType };
      continue;
    }
    return { bytes, mimeType };
  }

  return lastPartial;
}

export function imessageChannel(spaceId: string, phone: string): Channel {
  const space = async () => (await spectrumIm()).space.get(spaceId, { phone });
  return {
    name: "imessage",
    // Several bubbles within seconds is the burst pattern Apple flags as automated.
    maxBubbles: 1,
    typingRefreshMs: 20_000,
    // A dashboard or share URL goes out as its own message. Messages uses the
    // large 1200×630 preview only when the URL is the entire bubble; beside
    // other text it collapses to the compact card. `richlink` is Photon's
    // send with enableLinkPreview, so the bubble is the URL and nothing else.
    // One extra bubble for a link, not a burst: maxBubbles stays 1 for replies.
    sendText: async (text) => {
      const parts = splitPreviewLinks(text);
      const s = await space();
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        if (isPreviewLink(part)) await s.send(richlink(part));
        else await s.send(part);
        if (i !== parts.length - 1) await new Promise((r) => setTimeout(r, 400));
      }
    },
    // Typing is cosmetic: never let it fail a turn (or an SDK init error escape).
    sendTyping: async () => {
      await space()
        .then((s) => s.startTyping())
        .catch(() => {});
    },
    stopTyping: async () => {
      await space()
        .then((s) => s.stopTyping())
        .catch(() => {});
    },
    fetchMedia: async (media) => {
      const im = await spectrumIm();
      return readImessageAttachment((guid, p) => im.getAttachment(guid, p), media, phone);
    },
  };
}
