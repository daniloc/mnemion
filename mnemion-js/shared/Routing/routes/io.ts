import { type RouteHandler, type RouteContext, denyUnlessBearerScope, rateLimit, clientIp } from "../router";
import { zipSync, strToU8 } from "fflate";
import { extractionPlan, decodeText, capText } from "../../IO/extract";
import { logWarn } from "../../core/log";
import { readLimitedBody } from "../../core/body";

const DOCUMENT_BYTES = 26_214_400; // 25 MB — mirrors data.LIMITS.DOCUMENT_BYTES

// Cap request bodies before buffering, including chunked requests that omit
// Content-Length. The downstream entry/facet limit is 1 MB.
const MAX_TEXT_BODY = 4_194_304; // 4 MB
export { readLimitedBody };

// === Shared entries: GET /o/entry/:pattern/:id ===

export const serveSharedEntry: RouteHandler = async (ctx) => {
  const rl = await rateLimit(ctx.env.RL_PUBLIC, `o:${clientIp(ctx)}`); if (rl) return rl;
  const raw = await ctx.hive.getSharedEntry(ctx.params.pattern, Number(ctx.params.id));
  const result = JSON.parse(raw);

  if (!result.found) {
    return new Response("Not found", { status: 404 });
  }

  if (result.visibility !== "public") {
    // Positive allow-list: serve without auth ONLY when explicitly public.
    // Anything else (unlisted, or any unexpected value) requires a valid access
    // token. If no secret is configured (dev mode) we cannot authenticate one,
    // so refuse rather than silently serving non-public content.
    if (!ctx.env.MNEMION_SECRET) {
      return new Response("Not found", { status: 404 });
    }
    const denied = await denyUnlessBearerScope(ctx, `read:entry:${ctx.params.pattern}:${ctx.params.id}`);
    if (denied) return denied;
  }

  const body = JSON.stringify(result.entry, null, 2);
  const etag = `"${new Date(result.entry.updated_at).getTime()}"`;
  if (ctx.request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304 });
  }

  const inert = inertHeaders("application/json");
  return new Response(body, {
    headers: {
      ...inert.headers,
      "Content-Type": inert.contentType,
      "ETag": etag,
      "Cache-Control": result.visibility === "public" ? "public, max-age=60" : "private, no-cache",
    },
  });
};

// === Egress: GET /o/:path — serve _outputs content ===

// === Served-content inertness (the ONE chokepoint) ===
//
// Every served egress path (`/o`, `/p`, `/f`) carries content whose Content-Type
// is chosen by an *agent or uploader*, served first-party (same origin as the
// owner's authenticated session). An attacker-chosen `text/html`/`image/svg+xml`
// turns stored content into stored XSS that could steal the owner's `__session`
// cookie and drive /api/*/mcp — so served content of an ACTIVE type must be made
// inert. Rather than each serve path remembering its own guard (a block-list
// fails open the moment one path forgets a sink), all of them derive their
// security headers from `inertHeaders(contentType)` below. A new served path
// inherits inertness by routing through it.
//
// The rule is SANDBOX BY DEFAULT. Every served response gets
// `Content-Security-Policy: sandbox; default-src 'none'`, whatever its type, so
// nothing served can run script with this origin's cookies: not text/html, not
// SVG, not any of the XML dialects a browser will render (application/xml,
// rss+xml, atom+xml, …), not a type nobody has thought of yet. There is no list
// of "safe" types to get wrong. The one exception is PDF, which browsers render
// in their own isolated viewer and which that viewer refuses to show under a
// sandbox policy; it can't reach the page's origin either way.
//
// Separately, the Content-Type is passed through only if it's one we know, and
// anything else is served as text/plain; and a file store (`/f`) also forces
// anything a browser would render as a page to download.
// `nosniff` rides on EVERY served response so the browser can't sniff a
// text/plain (or octet-stream) body into HTML.

/** Types emitted as given. Anything else is served as text/plain. */
const KNOWN_SERVED_MIME = new Set([
  "text/plain",
  "text/csv",
  "text/markdown",
  "text/html",
  "text/xml",
  "application/json",
  "application/xml",
  "application/xhtml+xml",
  "application/rss+xml",
  "application/atom+xml",
  "application/pdf",
  "image/svg+xml",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

/** Types a browser shows as data, not as a page: fine to display inline from a
 *  file store. Everything else downloads from `/f`. */
const PASSIVE_INLINE_MIME = new Set([
  "text/plain",
  "text/csv",
  "text/markdown",
  "application/json",
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

/** The only types served without the sandbox policy, and why: see above. */
export const UNSANDBOXED_SERVED_MIME: ReadonlySet<string> = new Set(["application/pdf"]);

export const SANDBOX_CSP = "sandbox; default-src 'none'";

export type InertHeaders = {
  /** The Content-Type to actually emit (known → original; unknown → text/plain). */
  contentType: string;
  /** Whether the base type is one a browser renders as a page (not passive data). */
  active: boolean;
  /** The security headers every served response must carry. */
  headers: Record<string, string>;
};

/**
 * The single inertness decision for served egress. Given the raw, possibly
 * attacker-chosen Content-Type, return the Content-Type to emit plus the security
 * headers that neutralize it. `csp` lets a path widen what the sandboxed
 * document may load (an HTML publication's inline styles and images); it is
 * always prefixed with the sandbox policy, never a replacement for it.
 */
export function inertHeaders(
  rawContentType: string | null | undefined,
  opts: { forceAttachment?: boolean; csp?: string } = {},
): InertHeaders {
  const base = String(rawContentType || "").split(";")[0].trim().toLowerCase();
  const known = KNOWN_SERVED_MIME.has(base);
  const contentType = known ? (rawContentType as string) : "text/plain; charset=utf-8";
  const effective = known ? base : "text/plain";
  const active = !PASSIVE_INLINE_MIME.has(effective);
  const headers: Record<string, string> = { "X-Content-Type-Options": "nosniff" };
  if (!UNSANDBOXED_SERVED_MIME.has(effective)) {
    headers["Content-Security-Policy"] = opts.csp ? `${SANDBOX_CSP}; ${opts.csp}` : SANDBOX_CSP;
  }
  if (opts.forceAttachment && active) headers["Content-Disposition"] = "attachment";
  return { contentType, active, headers };
}

export const serveOutput: RouteHandler = async (ctx) => {
  const rl = await rateLimit(ctx.env.RL_PUBLIC, `o:${clientIp(ctx)}`); if (rl) return rl;
  const raw = await ctx.hive.resolveOutput(ctx.params.path);
  const result = JSON.parse(raw);

  if (!result.found) {
    return new Response("Not found", { status: 404 });
  }

  if (result.visibility !== "public") {
    // Positive allow-list: serve without auth ONLY when explicitly public.
    // Unlisted (anyone-with-token) and any unexpected value require a valid
    // access token; with no secret configured we cannot authenticate, so refuse.
    if (!ctx.env.MNEMION_SECRET) {
      return new Response("Not found", { status: 404 });
    }
    const denied = await denyUnlessBearerScope(ctx, `read:output:${ctx.params.path}`);
    if (denied) return denied;
  }

  const etag = `"${new Date(result.updated_at).getTime()}"`;
  if (ctx.request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304 });
  }

  // Inertness decision at the shared chokepoint: the original mime_type is
  // preserved when safe (so a legit `application/json; charset=utf-8` keeps its
  // charset), active types render under CSP sandbox, unknown → inert text/plain.
  const inert = inertHeaders(result.mime_type);
  const headers: Record<string, string> = {
    ...inert.headers,
    "Content-Type": inert.contentType,
    "ETag": etag,
    "Cache-Control": result.visibility === "public" ? "public, max-age=60" : "private, no-cache",
  };

  return new Response(result.content, { headers });
};

// === Publications: GET /p/:path — render live pattern data via _publications ===

// Public page (a _pages entry with visibility=public): server-rendered HTML with
// charts as inline SVG + OG meta. renderPublicPage returns null for missing or
// non-public pages — a positive allow-list, like publications.
export const servePage: RouteHandler = async (ctx) => {
  const html = await ctx.hive.renderPublicPage(ctx.params.path);
  if (html == null) return new Response("Not found", { status: 404 });
  const inert = inertHeaders("text/html; charset=utf-8", { csp: "style-src 'unsafe-inline'; img-src * data:; font-src *" });
  return new Response(html, { headers: { ...inert.headers, "Content-Type": inert.contentType, "Cache-Control": "public, max-age=60" } });
};

export const servePageOg: RouteHandler = async (ctx) => {
  const svg = await ctx.hive.renderPageOgSvg(ctx.params.path);
  if (svg == null) return new Response("Not found", { status: 404 });
  const inert = inertHeaders("image/svg+xml; charset=utf-8");
  return new Response(svg, { headers: { ...inert.headers, "Content-Type": inert.contentType, "Cache-Control": "public, max-age=300" } });
};

// PNG OG card (rasterized from the SVG via resvg) — the robust unfurl image.
export const servePageOgPng: RouteHandler = async (ctx) => {
  const svg = await ctx.hive.renderPageOgSvg(ctx.params.path);
  if (svg == null) return new Response("Not found", { status: 404 });
  try {
    const { svgToPng } = await import("../../IO/og-png");
    const png = await svgToPng(svg);
    const inert = inertHeaders("image/png");
    return new Response(png, { headers: { ...inert.headers, "Content-Type": inert.contentType, "Cache-Control": "public, max-age=300" } });
  } catch (e: any) {
    return new Response(`render error: ${e?.message ?? e}`, { status: 500 });
  }
};

export const servePublication: RouteHandler = async (ctx) => {
  const rl = await rateLimit(ctx.env.RL_PUBLIC, `p:${clientIp(ctx)}`); if (rl) return rl;
  const raw = await ctx.hive.resolvePublication(ctx.params.path);
  const result = JSON.parse(raw);

  if (!result.found) {
    return new Response("Not found", { status: 404 });
  }

  if (result.visibility !== "public") {
    // Positive allow-list: serve without auth ONLY when explicitly public.
    // Unlisted requires a valid access token; with no secret configured we
    // cannot authenticate one, so refuse rather than serving non-public content.
    if (!ctx.env.MNEMION_SECRET) {
      return new Response("Not found", { status: 404 });
    }
    const denied = await denyUnlessBearerScope(ctx, `read:publication:${ctx.params.path}`);
    if (denied) return denied;
  }

  // ETag derives from max(publication.updated_at, latest served entry) — content
  // changes bust the cache even though nothing rendered is ever stored.
  const etag = `"${new Date(result.updated_at).getTime()}"`;
  if (ctx.request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304 });
  }

  // Every format goes through the same chokepoint, so every one is sandboxed:
  // an RSS template is XML a browser will render, and that's no exception. An
  // HTML publication's owner CSS and externally-embedded images are allowed to
  // load inside the sandbox (a documented feature over already-public data).
  const isHtml = typeof result.content_type === "string" && result.content_type.startsWith("text/html");
  const inert = inertHeaders(result.content_type, isHtml ? { csp: "style-src 'unsafe-inline'; img-src *; font-src *" } : {});
  const headers: Record<string, string> = {
    ...inert.headers,
    "Content-Type": inert.contentType,
    "ETag": etag,
    "Cache-Control": result.visibility === "public" ? "public, max-age=60" : "private, no-cache",
  };

  return new Response(result.body, { headers });
};

// === Ingress: POST /i/:path — create entries via _inputs ===

export const receiveInput: RouteHandler = async (ctx) => {
  const limited = await rateLimit(ctx.env.RL_INGRESS, `i:${ctx.params.path}`); if (limited) return limited;
  const visRaw = await ctx.hive.getInputVisibility(ctx.params.path);
  const vis = JSON.parse(visRaw);

  if (!vis.found) {
    return new Response("Not found", { status: 404 });
  }

  if (vis.visibility !== "public") {
    // Positive allow-list: accept unauthenticated writes ONLY when the endpoint
    // is explicitly public. Anything else requires a valid access token; with no
    // secret configured we cannot authenticate, so refuse the write.
    if (!ctx.env.MNEMION_SECRET) {
      return new Response("Not found", { status: 404 });
    }
    const denied = await denyUnlessBearerScope(ctx, `write:input:${ctx.params.path}`);
    if (denied) return denied;
  }

  const bytes = await readLimitedBody(ctx.request, MAX_TEXT_BODY);
  if (!bytes) return Response.json({ error: true, message: "Body too large: exceeds the 4MB limit for this endpoint." }, { status: 413 });
  const body = new TextDecoder().decode(bytes);
  const headersObj: Record<string, string> = {};
  ctx.request.headers.forEach((v, k) => { headersObj[k] = v; });
  const queryObj: Record<string, string> = {};
  ctx.url.searchParams.forEach((v, k) => { queryObj[k] = v; });

  const result = await ctx.hive.processInput(
    ctx.params.path, body, JSON.stringify(headersObj), JSON.stringify(queryObj)
  );
  const parsed = JSON.parse(result);

  // Unauthenticated public boundary: never echo raw DB error detail. A write
  // throw (UNIQUE/CHECK/type constraint) carries `internal: true` and SQLite
  // text that names the target pattern/facet — collapse it so this write-only
  // endpoint can't be probed for its schema. Structured validation errors (no
  // `internal` flag, e.g. "Facet X is required") still pass through to help
  // legitimate posters.
  if (parsed.error && parsed.internal) {
    return Response.json({ error: true, message: "Could not process input." }, { status: 400 });
  }

  return Response.json(parsed, { status: parsed.error ? 400 : 201 });
};

// === Upload: POST /upload/:token — capability URL ===

export const upload: RouteHandler = async (ctx) => {
  const rl = await rateLimit(ctx.env.RL_INGRESS, `upload:${clientIp(ctx)}`); if (rl) return rl;
  const bytes = await readLimitedBody(ctx.request, MAX_TEXT_BODY);
  if (!bytes) return Response.json({ error: true, message: "Body too large: exceeds the 4MB limit for this endpoint." }, { status: 413 });
  const content = new TextDecoder().decode(bytes);
  const result = await ctx.hive.consumeUpload(ctx.params.token, content);
  const parsed = JSON.parse(result);
  if (parsed.error) return Response.json(parsed, { status: 400 });
  return Response.json({ uploaded: true, bytes: parsed.bytes, target: parsed.target, mode: parsed.mode });
};

// === Document upload: POST /f/:token — stream a file to R2 ===

export const uploadDocument: RouteHandler = async (ctx) => {
  if (!ctx.env.DOCUMENTS) {
    return Response.json(
      { error: true, message: "File storage is not enabled on this instance (no R2 bucket bound)." },
      { status: 503 }
    );
  }
  const rl = await rateLimit(ctx.env.RL_INGRESS, `f:${clientIp(ctx)}`); if (rl) return rl;
  // Check the ticket before reading or storing anything: a request without a
  // live upload ticket costs no buffering and no storage write.
  if (!(await ctx.hive.documentUploadOpen(ctx.params.token))) {
    return Response.json({ error: true, message: "Invalid or already-used upload link." }, { status: 400 });
  }
  const body = await readLimitedBody(ctx.request, DOCUMENT_BYTES);
  if (!body) {
    return Response.json(
      { error: true, message: "File too large: exceeds the 25MB limit" },
      { status: 413 }
    );
  }
  const contentType = ctx.request.headers.get("Content-Type") || "application/octet-stream";

  // Fully random key — bytes are gated by the entry's visibility on serve, and a
  // non-enumerable key is defense in depth for unlisted documents.
  const rand = crypto.getRandomValues(new Uint8Array(16));
  const key = `documents/${[...rand].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

  await ctx.env.DOCUMENTS.put(key, body, { httpMetadata: { contentType } });

  const result = await ctx.hive.consumeDocumentUpload(ctx.params.token, key, contentType, body.byteLength);
  const parsed = JSON.parse(result);
  if (parsed.error) {
    // Token invalid/used or document gone — don't leave an orphan blob behind.
    // A failed cleanup leaks an orphaned R2 blob (storage cost); non-fatal, but log it.
    await ctx.env.DOCUMENTS.delete(key).catch((err: unknown) => {
      logWarn("documents.r2_delete_failed", { r2_key: key }, err);
    });
    return Response.json(parsed, { status: 400 });
  }

  // Text extraction → the extracted_text facet → search + prime. Text-family is
  // cheap (decode the bytes we already hold) and recorded inline. PDF is heavier
  // and runs off the response path inside the DO (which has waitUntil; the route
  // ctx does not). Best-effort: failures land as a status, never failing upload.
  const id = parsed.id as number;
  const plan = extractionPlan(contentType);
  if (plan === "text") {
    await ctx.hive.recordExtraction(id, capText(decodeText(body)), "done");
  } else if (plan === "pdf") {
    await ctx.hive.extractDocument(id);
  } else {
    await ctx.hive.recordExtraction(id, "", "unsupported");
  }

  return Response.json({ uploaded: true, id, bytes: parsed.bytes, content_type: parsed.content_type }, { status: 201 });
};

// === Document serve: GET /f/:id — stream a file from R2, gated by visibility ===

export const serveDocument: RouteHandler = async (ctx) => {
  if (!ctx.env.DOCUMENTS) {
    return new Response("Not found", { status: 404 });
  }
  const id = Number(ctx.params.id);
  const raw = await ctx.hive.resolveDocument(id);
  const doc = JSON.parse(raw);

  if (!doc.found) {
    return new Response("Not found", { status: 404 });
  }

  // Private means served to nobody, whatever token someone still holds.
  if (doc.visibility === "private") return new Response("Not found", { status: 404 });
  if (doc.visibility !== "public") {
    // Positive allow-list: serve without auth ONLY when explicitly public.
    if (!ctx.env.MNEMION_SECRET) {
      return new Response("Not found", { status: 404 });
    }
    const denied = await denyUnlessBearerScope(ctx, `read:document:${id}`);
    if (denied) return denied;
  }

  const etag = `"${new Date(doc.stored_at).getTime()}"`;
  if (ctx.request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304 });
  }

  const object = await ctx.env.DOCUMENTS.get(doc.r2_key);
  if (!object) {
    return new Response("Not found", { status: 404 });
  }

  // The content_type came from the UPLOADER's request header (documents.ts), so a
  // public doc uploaded as text/html would otherwise render as active script on
  // the first-party origin → stored XSS. Route it through the shared inertness
  // chokepoint with forceAttachment: safe types (pdf, images, text/plain) still
  // view inline; ACTIVE types (html/svg/xml) are sandboxed AND forced to download
  // — the right default for a file store. nosniff rides on every response.
  const inert = inertHeaders(doc.content_type || "application/octet-stream", { forceAttachment: true });

  // Sanitize the title for the Content-Disposition filename (no quotes/CR/LF).
  const filename = String(doc.title || `document-${id}`).replace(/["\\\r\n]/g, "").slice(0, 200);
  // Explicit ?download forces attachment; otherwise honor the inertness verdict
  // (active → attachment, safe → inline).
  const wantsAttachment = ctx.url.searchParams.get("download") != null || inert.active;
  const disposition = wantsAttachment ? "attachment" : "inline";

  const headers: Record<string, string> = {
    ...inert.headers,
    "Content-Type": inert.contentType,
    "Content-Disposition": `${disposition}; filename="${filename}"`,
    "ETag": etag,
    "Cache-Control": doc.visibility === "public" ? "public, max-age=60" : "private, no-cache",
  };

  return new Response(object.body, { headers });
};

// === Export: GET /export/:pattern — download pattern as zip ===

function entryToMarkdown(entry: Record<string, unknown>, facetNames: string[]): string {
  const frontmatter: Record<string, unknown> = { id: entry.id };
  let body = "";

  // Find the best "title" field
  let title = "";
  for (const key of ["title", "name", "key"]) {
    if (entry[key] && typeof entry[key] === "string") { title = entry[key] as string; break; }
  }

  // Find the best "body" field (longest text facet)
  let bodyFacet = "";
  let bodyLength = 0;
  for (const f of facetNames) {
    const val = entry[f];
    if (typeof val === "string" && val.length > bodyLength) {
      bodyFacet = f;
      bodyLength = val.length;
    }
  }

  for (const f of facetNames) {
    const val = entry[f];
    if (val == null) continue;
    if (f === bodyFacet) {
      body = String(val);
    } else {
      frontmatter[f] = val;
    }
  }

  // Add kernel timestamps
  if (entry.created_at) frontmatter.created_at = entry.created_at;
  if (entry.updated_at) frontmatter.updated_at = entry.updated_at;
  if (entry.archived_at) frontmatter.archived_at = entry.archived_at;

  const fmLines = Object.entries(frontmatter)
    .map(([k, v]) => `${k}: ${typeof v === "string" && (v.includes(":") || v.includes("#")) ? JSON.stringify(v) : v}`)
    .join("\n");

  const header = title ? `# ${title}\n\n` : "";
  return `---\n${fmLines}\n---\n${header}${body}\n`;
}

export const exportPattern: RouteHandler = async (ctx) => {
  const patternName = ctx.params.pattern;
  const result = await ctx.hive.exportPattern(patternName) as any;

  if (result.error) {
    return Response.json({ error: true, message: result.error }, { status: 404 });
  }

  const meta = result.meta;
  const entries = result.entries as Record<string, unknown>[];
  const facetNames = meta.facets.map((f: any) => f.name as string);

  // Build zip contents
  const files: any = {};

  // _pattern.yml
  const metaYaml = Object.entries({
    name: meta.name,
    description: meta.description,
    doctrine: meta.doctrine,
    exported_at: meta.exported_at,
    entry_count: entries.length,
  }).map(([k, v]) => `${k}: ${typeof v === "string" && (v.includes(":") || v.includes("\n")) ? JSON.stringify(v) : v}`)
    .join("\n")
    + "\nfacets:\n"
    + meta.facets.map((f: any) => {
      let line = `  - name: ${f.name}\n    type: ${f.type}\n    required: ${f.required}`;
      if (f.default != null) line += `\n    default: ${JSON.stringify(f.default)}`;
      if (f.options) line += `\n    options: [${f.options.join(", ")}]`;
      return line;
    }).join("\n")
    + (meta.links ? "\nlinks:\n" + meta.links.map((l: any) =>
      `  - source: ${l.source_pattern}/${l.source_id} → target: ${l.target_pattern}/${l.target_id}${l.label ? ` (${l.label})` : ""}`
    ).join("\n") : "");

  files["_pattern.yml"] = strToU8(metaYaml);

  // Entry files
  for (const entry of entries) {
    const id = entry.id as number;
    // Use title/name for filename if available
    let slug = String(id);
    for (const key of ["title", "name", "key"]) {
      if (entry[key] && typeof entry[key] === "string") {
        slug = `${id}-${(entry[key] as string).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+$/, "").slice(0, 60)}`;
        break;
      }
    }
    files[`${slug}.md`] = strToU8(entryToMarkdown(entry, facetNames));
  }

  const zipped = zipSync(files as any, { level: 6 });

  return new Response(zipped, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${patternName}-export.zip"`,
    },
  });
};
