// photoboothUtils.ts — pure canvas helpers shared by the live preview and the captured shots.
// Both partners run the exact same code on the exact same inputs, so every shot is identical on both screens.

export type Xf = { x: number; s: number }; // x: horizontal shift as a fraction of scene width, s: size multiplier

export interface SceneState {
    bgMode: "color" | "image" | "room";
    bgColor: string;
    roomOwnerId: string | null; // whose real room is the backdrop (bgMode === "room")
    frontId: string | null; // who stands in front
    xf: Record<string, Xf>;
}

export interface LayerSrc {
    frame: CanvasImageSource;
    mask: CanvasImageSource | null; // white pixels with alpha = person
    w: number;
    h: number;
}

export type FilterId = "none" | "bw" | "sepia" | "vintage" | "warm" | "cool" | "pop" | "dreamy";

export interface DesignItem {
    id: string;
    kind: "sticker" | "text";
    content: string;
    x: number; // 0..1 of strip width
    y: number; // 0..1 of strip height
    size: number; // px in strip space
    rot: number; // degrees
    color: string;
}

export interface DesignState {
    filter: FilterId;
    frameColor: string;
    inkColor: string;
    pattern: "none" | "dots" | "hearts";
    caption: string;
    items: DesignItem[];
}

export const SCENE_W = 1600; // captured shot size (4:3, HD)
export const SCENE_H = 1200;
export const PREVIEW_W = 960;
export const PREVIEW_H = 720;
export const STRIP_SLOTS = 3;

export const STRIP = (() => {
    const W = 800;
    const PAD = 48;
    const GAP = 28;
    const PH_W = W - PAD * 2;
    const PH_H = Math.round(PH_W * 0.75);
    const FOOT = 230;
    const H = PAD + STRIP_SLOTS * PH_H + (STRIP_SLOTS - 1) * GAP + FOOT;
    return { W, H, PAD, GAP, PH_W, PH_H, FOOT };
})();

export const FILTERS: { id: FilterId; label: string }[] = [
    { id: "none", label: "Original" },
    { id: "bw", label: "B&W" },
    { id: "sepia", label: "Sepia" },
    { id: "vintage", label: "Vintage" },
    { id: "warm", label: "Warm" },
    { id: "cool", label: "Cool" },
    { id: "pop", label: "Pop" },
    { id: "dreamy", label: "Dreamy" },
];

export function defaultDesign(caption: string): DesignState {
    return { filter: "none", frameColor: "#FFFDFB", inkColor: "#F0476F", pattern: "hearts", caption, items: [] };
}

export function getXf(scene: SceneState, ids: string[], id: string): Xf {
    const saved = scene.xf[id];
    if (saved) return saved;
    const idx = ids.indexOf(id);
    return { x: ids.length < 2 ? 0 : idx === 0 ? -0.17 : 0.17, s: 1 };
}

export type Rect = { x: number; y: number; w: number; h: number };
type Dims = { w: number; h: number };

export interface ScenePlan {
    bg: { kind: "color" } | { kind: "image"; rect: Rect } | { kind: "video"; id: string; rect: Rect };
    layers: { id: string; rect: Rect }[]; // back to front, all mirrored + masked
}

function coverRect(sw: number, sh: number, W: number, H: number): Rect {
    const scale = Math.max(W / sw, H / sh);
    const w = sw * scale;
    const h = sh * scale;
    return { x: (W - w) / 2, y: (H - h) / 2, w, h };
}

function personRect(sw: number, sh: number, W: number, H: number, xf: Xf): Rect {
    const h = H * xf.s;
    const w = h * (sw / sh);
    return { x: W / 2 + xf.x * W - w / 2, y: H - h, w, h };
}

/**
 * One layout plan used by BOTH the GPU live preview and the saved HD shots,
 * so what you see while posing is exactly what gets captured.
 *  - backdrop: the room owner's real camera, an uploaded image, or a color
 *  - then the person at the back, then the person in front
 * The room owner is already "in" the backdrop; if they are in front,
 * their cut-out is drawn again on top so they stand in front of their partner.
 */
export function planScene(
    scene: SceneState,
    ids: string[],
    dims: Record<string, Dims | undefined>,
    bgImg: Dims | null,
    W: number,
    H: number
): ScenePlan {
    const owner = scene.bgMode === "room" ? scene.roomOwnerId : null;
    const ownerDims = owner ? dims[owner] : undefined;
    let bg: ScenePlan["bg"] = { kind: "color" };
    if (owner && ownerDims) bg = { kind: "video", id: owner, rect: coverRect(ownerDims.w, ownerDims.h, W, H) };
    else if (scene.bgMode === "image" && bgImg && bgImg.w) bg = { kind: "image", rect: coverRect(bgImg.w, bgImg.h, W, H) };

    const present = ids.filter((id) => dims[id]);
    const front = scene.frontId && present.includes(scene.frontId) ? scene.frontId : present[0];
    const order = [...present.filter((id) => id !== front), front].filter(Boolean) as string[];
    const layers: ScenePlan["layers"] = [];
    for (const id of order) {
        const d = dims[id]!;
        const isOwner = !!ownerDims && id === owner;
        if (isOwner && id !== front) continue;
        layers.push({ id, rect: isOwner ? coverRect(d.w, d.h, W, H) : personRect(d.w, d.h, W, H, getXf(scene, ids, id)) });
    }
    return { bg, layers };
}

// Selfie-style: every person is mirrored inside their own rect, on both screens.
function drawMirrored(ctx: CanvasRenderingContext2D, img: CanvasImageSource, r: Rect) {
    ctx.save();
    ctx.translate(r.x + r.w, r.y);
    ctx.scale(-1, 1);
    ctx.drawImage(img, 0, 0, r.w, r.h);
    ctx.restore();
}

function makeCutout(s: LayerSrc, r: Rect, c: HTMLCanvasElement): HTMLCanvasElement | null {
    if (!s.mask) return null;
    const scale = Math.min(1, r.w / s.w);
    const w = Math.max(1, Math.round(s.w * scale));
    const h = Math.max(1, Math.round(s.h * scale));
    if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
    }
    const x = c.getContext("2d");
    if (!x) return null;
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = "high";
    x.globalCompositeOperation = "source-over";
    x.clearRect(0, 0, w, h);
    x.drawImage(s.frame, 0, 0, w, h);
    x.globalCompositeOperation = "destination-in";
    x.drawImage(s.mask, 0, 0, w, h);
    x.globalCompositeOperation = "source-over";
    return c;
}

/** CPU composite, used once per saved shot (not per frame). */
export function composeScene(
    ctx: CanvasRenderingContext2D,
    W: number,
    H: number,
    scene: SceneState,
    ids: string[],
    src: Record<string, LayerSrc | undefined>,
    bgImg: HTMLImageElement | null,
    work: Record<string, HTMLCanvasElement>
) {
    const dims: Record<string, Dims | undefined> = {};
    for (const id of Object.keys(src)) if (src[id]) dims[id] = { w: src[id]!.w, h: src[id]!.h };
    const plan = planScene(scene, ids, dims, bgImg ? { w: bgImg.naturalWidth, h: bgImg.naturalHeight } : null, W, H);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.fillStyle = scene.bgColor || "#FFE9EF";
    ctx.fillRect(0, 0, W, H);
    if (plan.bg.kind === "video") drawMirrored(ctx, src[plan.bg.id]!.frame, plan.bg.rect);
    else if (plan.bg.kind === "image" && bgImg) ctx.drawImage(bgImg, plan.bg.rect.x, plan.bg.rect.y, plan.bg.rect.w, plan.bg.rect.h);

    for (const { id, rect } of plan.layers) {
        const s = src[id]!;
        if (!work[id]) work[id] = document.createElement("canvas");
        const cut = makeCutout(s, rect, work[id]);
        if (cut) drawMirrored(ctx, cut, rect);
        else if (!(plan.bg.kind === "video" && plan.bg.id === id)) drawMirrored(ctx, s.frame, rect);
    }
    ctx.restore();
}

/** Turns MediaPipe's background-confidence mask into a soft alpha mask canvas. */
export function writeMask(
    bgConf: Float32Array,
    w: number,
    h: number,
    out: HTMLCanvasElement,
    prev: Float32Array | null
): Float32Array {
    if (out.width !== w || out.height !== h) {
        out.width = w;
        out.height = h;
    }
    const ctx = out.getContext("2d")!;
    const img = ctx.createImageData(w, h);
    const d = img.data;
    const alpha = prev && prev.length === w * h ? prev : new Float32Array(w * h);
    const smooth = !!prev && prev.length === w * h;
    for (let i = 0; i < w * h; i++) {
        let a = (1 - bgConf[i] - 0.3) / 0.45;
        a = a < 0 ? 0 : a > 1 ? 1 : a;
        a = a * a * (3 - 2 * a);
        if (smooth) a = alpha[i] * 0.35 + a * 0.65; // calms flicker in the live view
        alpha[i] = a;
        const j = i * 4;
        d[j] = 255;
        d[j + 1] = 255;
        d[j + 2] = 255;
        d[j + 3] = a * 255;
    }
    ctx.putImageData(img, 0, 0);
    return alpha;
}

// ---------- Filters (pixel based, so they work in Safari too) ----------

const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);

export function applyFilter(src: CanvasImageSource, id: FilterId, w: number, h: number): HTMLCanvasElement {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, w, h);
    if (id === "none") return c;

    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
        let r = d[i];
        let g = d[i + 1];
        let b = d[i + 2];
        const y = 0.299 * r + 0.587 * g + 0.114 * b;
        switch (id) {
            case "bw": {
                const v = (y - 128) * 1.15 + 128;
                r = g = b = v;
                break;
            }
            case "sepia":
            case "vintage": {
                const sr = 0.393 * r + 0.769 * g + 0.189 * b;
                const sg = 0.349 * r + 0.686 * g + 0.168 * b;
                const sb = 0.272 * r + 0.534 * g + 0.131 * b;
                if (id === "sepia") {
                    r = sr; g = sg; b = sb;
                } else {
                    r = (r * 0.45 + sr * 0.55) * 0.85 + 28;
                    g = (g * 0.45 + sg * 0.55) * 0.85 + 24;
                    b = (b * 0.45 + sb * 0.55) * 0.85 + 20;
                }
                break;
            }
            case "warm":
                r = r * 1.08 + 8; g = g * 1.02; b = b * 0.88;
                break;
            case "cool":
                r = r * 0.9; b = b * 1.1 + 8;
                break;
            case "pop":
                r = ((y + (r - y) * 1.4) - 128) * 1.12 + 128;
                g = ((y + (g - y) * 1.4) - 128) * 1.12 + 128;
                b = ((y + (b - y) * 1.4) - 128) * 1.12 + 128;
                break;
            case "dreamy":
                r = (r - 128) * 0.9 + 128 + 22;
                g = (g - 128) * 0.9 + 128 + 10;
                b = (b - 128) * 0.9 + 128 + 16;
                break;
        }
        d[i] = clamp(r);
        d[i + 1] = clamp(g);
        d[i + 2] = clamp(b);
    }
    ctx.putImageData(img, 0, 0);

    if (id === "dreamy") {
        const small = document.createElement("canvas");
        small.width = Math.max(1, Math.round(w / 10));
        small.height = Math.max(1, Math.round(h / 10));
        small.getContext("2d")!.drawImage(c, 0, 0, small.width, small.height);
        ctx.globalCompositeOperation = "screen";
        ctx.globalAlpha = 0.4;
        ctx.drawImage(small, 0, 0, w, h);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
    }
    if (id === "vintage" || id === "bw") {
        const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.35, w / 2, h / 2, Math.max(w, h) * 0.75);
        g.addColorStop(0, "rgba(0,0,0,0)");
        g.addColorStop(1, "rgba(30,10,0,0.45)");
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
    }
    return c;
}

// ---------- Photo strip ----------

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

const EMOJI_FONT = `"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`;

function itemFont(it: DesignItem) {
    return it.kind === "sticker" ? `${it.size}px ${EMOJI_FONT}` : `700 ${it.size}px Fredoka, "Trebuchet MS", sans-serif`;
}

function itemBox(ctx: CanvasRenderingContext2D, it: DesignItem) {
    ctx.save();
    ctx.font = itemFont(it);
    const w = ctx.measureText(it.content).width;
    ctx.restore();
    return { w: Math.max(w, it.size * 0.6) + 16, h: it.size * 1.15 + 8 };
}

export function hitTest(ctx: CanvasRenderingContext2D, items: DesignItem[], px: number, py: number): DesignItem | null {
    for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        const cx = it.x * STRIP.W;
        const cy = it.y * STRIP.H;
        const a = (-it.rot * Math.PI) / 180;
        const dx = px - cx;
        const dy = py - cy;
        const lx = dx * Math.cos(a) - dy * Math.sin(a);
        const ly = dx * Math.sin(a) + dy * Math.cos(a);
        const box = itemBox(ctx, it);
        if (Math.abs(lx) <= box.w / 2 && Math.abs(ly) <= box.h / 2) return it;
    }
    return null;
}

export function slotRect(i: number) {
    return { x: STRIP.PAD, y: STRIP.PAD + i * (STRIP.PH_H + STRIP.GAP), w: STRIP.PH_W, h: STRIP.PH_H };
}

const patternCache = new Map<string, HTMLCanvasElement>();
function patternTile(kind: "dots" | "hearts", ink: string) {
    const key = kind + ink;
    let t = patternCache.get(key);
    if (t) return t;
    t = document.createElement("canvas");
    t.width = 80;
    t.height = 80;
    const c = t.getContext("2d")!;
    c.fillStyle = ink;
    c.globalAlpha = 0.14;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.font = `700 22px Fredoka, sans-serif`;
    for (const [x, y] of [[0, 0], [80, 0], [0, 80], [80, 80], [40, 40]]) {
        if (kind === "dots") {
            c.beginPath();
            c.arc(x, y, 4.5, 0, Math.PI * 2);
            c.fill();
        } else c.fillText("♥", x, y);
    }
    patternCache.set(key, t);
    return t;
}

/** Everything that doesn't move while dragging: paper, pattern, photos, caption. */
export function renderStripBase(
    ctx: CanvasRenderingContext2D,
    getPhoto: (i: number) => CanvasImageSource | null,
    design: DesignState,
    dateText: string
) {
    const { W, H, FOOT } = STRIP;
    ctx.save();
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = design.frameColor;
    ctx.fillRect(0, 0, W, H);
    if (design.pattern !== "none") {
        const pat = ctx.createPattern(patternTile(design.pattern, design.inkColor), "repeat");
        if (pat) {
            ctx.fillStyle = pat;
            ctx.fillRect(0, 0, W, H);
        }
    }

    for (let i = 0; i < STRIP_SLOTS; i++) {
        const r = slotRect(i);
        ctx.save();
        ctx.shadowColor = "rgba(58,28,63,0.18)";
        ctx.shadowBlur = 14;
        ctx.shadowOffsetY = 4;
        roundRectPath(ctx, r.x - 6, r.y - 6, r.w + 12, r.h + 12, 18);
        ctx.fillStyle = "#ffffff";
        ctx.fill();
        ctx.restore();

        ctx.save();
        roundRectPath(ctx, r.x, r.y, r.w, r.h, 12);
        ctx.clip();
        const photo = getPhoto(i);
        if (photo) {
            ctx.drawImage(photo, r.x, r.y, r.w, r.h);
        } else {
            ctx.fillStyle = "#FFE9EF";
            ctx.fillRect(r.x, r.y, r.w, r.h);
            ctx.fillStyle = "#F7A8BC";
            ctx.font = `700 64px Fredoka, sans-serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText("♥", r.x + r.w / 2, r.y + r.h / 2);
        }
        ctx.restore();
    }

    const fy = H - FOOT;
    ctx.fillStyle = design.inkColor;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `58px Pacifico, "Brush Script MT", cursive`;
    let cap = design.caption || "";
    while (cap.length > 1 && ctx.measureText(cap).width > W - 80) cap = cap.slice(0, -1);
    ctx.fillText(cap, W / 2, fy + 95);
    ctx.globalAlpha = 0.7;
    ctx.font = `600 26px Fredoka, sans-serif`;
    ctx.fillText(dateText, W / 2, fy + 170);
    ctx.restore();
}

/** Stickers and words — the only part redrawn while dragging. */
export function renderStripItems(ctx: CanvasRenderingContext2D, items: DesignItem[], selectedId: string | null) {
    const { W, H } = STRIP;
    for (const it of items) {
        ctx.save();
        ctx.translate(it.x * W, it.y * H);
        ctx.rotate((it.rot * Math.PI) / 180);
        ctx.font = itemFont(it);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        if (it.kind === "text") {
            ctx.lineJoin = "round";
            ctx.lineWidth = Math.max(4, it.size * 0.18);
            ctx.strokeStyle = "#ffffff";
            ctx.strokeText(it.content, 0, 0);
            ctx.fillStyle = it.color;
        }
        ctx.fillText(it.content, 0, 0);
        if (it.id === selectedId) {
            const b = itemBox(ctx, it);
            ctx.setLineDash([10, 8]);
            ctx.lineWidth = 3;
            ctx.strokeStyle = "#3A1C3F";
            ctx.strokeRect(-b.w / 2, -b.h / 2, b.w, b.h);
        }
        ctx.restore();
    }
}

export function renderStrip(
    ctx: CanvasRenderingContext2D,
    getPhoto: (i: number) => CanvasImageSource | null,
    design: DesignState,
    dateText: string,
    selectedId: string | null
) {
    renderStripBase(ctx, getPhoto, design, dateText);
    renderStripItems(ctx, design.items, selectedId);
}

export function canvasToBlob(c: HTMLCanvasElement, type: string, q?: number): Promise<Blob | null> {
    return new Promise((res) => c.toBlob((b) => res(b), type, q));
}
