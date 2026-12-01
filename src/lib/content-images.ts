/**
 * Uploads for dashboard content images (article covers, product photos,
 * sponsor logos, OG images). Replaces the old "paste a Google Drive link"
 * flow.
 *
 * Every raster upload (JPG/PNG/WEBP) is resized down and re-encoded in the
 * browser before it reaches the network. WEBP is preferred (smaller at the
 * same visual quality, and the gallery/news/product photos all decode the
 * same way), but it is only used if the browser can actually ENCODE it:
 * Safari - including iOS, where a lot of the committee posts from - decodes
 * WEBP fine yet silently returns a PNG for `canvas.toBlob("image/webp")`,
 * ignoring the quality argument. That PNG is routinely bigger than the
 * source photo, so the old quality-only loop could never get under 500 KB
 * and every upload from an iPhone failed. We probe the encoder and fall back
 * to JPEG when WEBP is not really available. SVG is passed through untouched
 * - it is already vector.
 *
 * The compression loop runs a quality ladder, then shrinks the canvas and
 * retries, until the blob fits. The image is also capped to 1600 px on its
 * longest edge up front, so a 48 MP phone photo becomes a web-sized file
 * instead of a 10 MB canvas. Input is capped at 20 MB only to avoid asking
 * the browser to decode something absurd.
 *
 * The bucket is public so the storefront can show the image straight from
 * its URL; row level security only lets signed-in staff write.
 */
const BUCKET = "content-images";
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 500 * 1024;
/** Longest edge of the encoded image. Covers are never wider than this. */
const MAX_EDGE = 1600;
const ACCEPTED = ["image/jpeg", "image/png", "image/webp", "image/svg+xml"];
const RASTER_ACCEPTED = ["image/jpeg", "image/png", "image/webp"];

export const IMAGE_MAX_MB = 20;
export const IMAGE_ACCEPT = ACCEPTED.join(",");

/** Client-side guard; the bucket enforces the same output limit server-side. */
export function validateImage(file: File): string | null {
  if (!ACCEPTED.includes(file.type))
    return "Format tidak didukung. Gunakan JPG, PNG, WEBP, atau SVG.";
  if (file.size > MAX_INPUT_BYTES) return "Ukuran gambar melebihi 20 MB.";
  return null;
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Gambar tidak bisa dibaca."));
    img.src = url;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/**
 * Resizes and re-encodes a raster image until it fits `MAX_OUTPUT_BYTES`.
 * Returns the blob with the format actually used, so callers store the right
 * file extension and content type.
 */
async function toCompressedImage(file: File): Promise<{
  blob: Blob;
  width: number;
  height: number;
  ext: string;
  contentType: string;
}> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImage(objectUrl);
    let width = img.naturalWidth;
    let height = img.naturalHeight;
    const initialScale = Math.min(1, MAX_EDGE / Math.max(width, height));
    width = Math.max(1, Math.round(width * initialScale));
    height = Math.max(1, Math.round(height * initialScale));

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Browser tidak mendukung konversi gambar.");

    const draw = (background?: string) => {
      canvas.width = width;
      canvas.height = height;
      // Setting width/height resets context state, so these must be re-applied
      // on every draw, not just once.
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      if (background) {
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, width, height);
      } else {
        ctx.clearRect(0, 0, width, height);
      }
      ctx.drawImage(img, 0, 0, width, height);
    };
    draw();

    // Ask for WEBP, but verify: Safari returns a PNG (ignoring quality) while
    // claiming nothing, which is what made iPhone uploads impossible. JPEG
    // is honoured everywhere, so it is the fallback.
    let contentType = "image/webp";
    let blob = await canvasToBlob(canvas, contentType, 0.8);
    if (!blob || blob.type !== "image/webp") {
      contentType = "image/jpeg";
      // JPEG has no transparency; paint white so transparent PNGs do not turn
      // black instead of disappearing.
      draw("#ffffff");
      blob = await canvasToBlob(canvas, contentType, 0.8);
    }
    if (!blob) throw new Error("Gagal mengonversi gambar.");
    const ext = contentType === "image/webp" ? "webp" : "jpg";

    const ladder = [0.7, 0.55, 0.42, 0.3];
    let shrinks = 0;
    while (blob.size > MAX_OUTPUT_BYTES && shrinks < 4) {
      for (const q of ladder) {
        blob = await canvasToBlob(canvas, contentType, q);
        if (!blob) throw new Error("Gagal mengonversi gambar.");
        if (blob.size <= MAX_OUTPUT_BYTES) break;
      }
      if (blob.size <= MAX_OUTPUT_BYTES) break;
      // Still too big even at low quality: the resolution, not the quality,
      // is the problem. Shrink and run the ladder again.
      width = Math.max(1, Math.round(width * 0.75));
      height = Math.max(1, Math.round(height * 0.75));
      draw(contentType === "image/jpeg" ? "#ffffff" : undefined);
      shrinks++;
    }

    if (blob.size > MAX_OUTPUT_BYTES) {
      throw new Error(
        "Gambar masih di atas 500 KB setelah dikompres maksimal. Gunakan foto dengan resolusi lebih kecil."
      );
    }
    return { blob, width, height, ext, contentType };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Reads an SVG's `viewBox`/`width`/`height` so the layout still gets a
 *  usable aspect ratio without rasterizing the file. */
async function svgNaturalSize(file: File): Promise<{ width: number; height: number }> {
  const text = await file.text();
  const viewBox = text.match(/viewBox=["']\s*[\d.-]+\s+[\d.-]+\s+([\d.]+)\s+([\d.]+)/i);
  if (viewBox) return { width: Math.round(+viewBox[1]), height: Math.round(+viewBox[2]) };
  const w = text.match(/\bwidth=["']?([\d.]+)/i);
  const h = text.match(/\bheight=["']?([\d.]+)/i);
  if (w && h) return { width: Math.round(+w[1]), height: Math.round(+h[1]) };
  return { width: 512, height: 512 };
}

export async function uploadContentImage(
  file: File
): Promise<{ url?: string; width?: number; height?: number; error?: string }> {
  const { getSupabase } = await import("./supabase");
  const supabase = getSupabase();
  if (!supabase) return { error: "Supabase belum dikonfigurasi." };

  const err = validateImage(file);
  if (err) return { error: err };

  try {
    const isSvg = file.type === "image/svg+xml";
    let uploadBytes: Blob;
    let width: number;
    let height: number;
    let ext: string;
    let contentType: string;

    if (isSvg) {
      const size = await svgNaturalSize(file);
      width = size.width;
      height = size.height;
      ext = "svg";
      contentType = "image/svg+xml";
      uploadBytes = file;
    } else if (RASTER_ACCEPTED.includes(file.type)) {
      const converted = await toCompressedImage(file);
      uploadBytes = converted.blob;
      width = converted.width;
      height = converted.height;
      ext = converted.ext;
      contentType = converted.contentType;
    } else {
      return { error: "Format tidak didukung." };
    }

    // Content-addressed path: the same picture always hashes to the same
    // path, so re-uploading something already in the bucket resolves to the
    // existing object instead of storing another copy.
    const hash = await sha256Hex(await uploadBytes.arrayBuffer());
    const path = `${hash}.${ext}`;

    const { error: upErr } = await supabase.storage
      .from(BUCKET)
      .upload(path, uploadBytes, { contentType, upsert: false });

    // A conflict here means this exact image is already stored under this
    // path — that's a hit, not a failure, so it resolves the same as a
    // fresh upload rather than surfacing an error.
    if (upErr && !/exist/i.test(upErr.message)) {
      return { error: upErr.message };
    }

    return {
      url: supabase.storage.from(BUCKET).getPublicUrl(path).data.publicUrl,
      width,
      height,
    };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Gagal mengunggah gambar." };
  }
}

/**
 * Deletes an uploaded content image from Storage given its public URL.
 * Silently no-ops for empty/external URLs (e.g. nothing was uploaded, or
 * the field still holds a legacy external link) — callers don't need to
 * guard against those themselves.
 *
 * Caller must make sure no other row still points at this exact URL before
 * calling this: uploads are content-addressed by hash, so two unrelated
 * rows that happened to upload byte-identical images share one object in
 * Storage, and deleting it out from under a still-referencing row would
 * break that row's image too.
 */
export async function removeContentImage(url: string | null | undefined): Promise<void> {
  if (!url) return;
  const marker = `/storage/v1/object/public/${BUCKET}/`;
  const i = url.indexOf(marker);
  if (i === -1) return; // not one of our uploads (external URL, legacy link, etc.)
  const path = url.slice(i + marker.length);
  if (!path) return;

  const { getSupabase } = await import("./supabase");
  const supabase = getSupabase();
  if (!supabase) return;

  // Best-effort: a failed cleanup must never block the row delete the user
  // already confirmed. Leaving an orphaned file in Storage is a minor,
  // recoverable cost; blocking the delete on a storage hiccup is not.
  await supabase.storage.from(BUCKET).remove([path]);
}
