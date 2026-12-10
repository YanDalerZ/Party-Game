import { Server, Socket } from "socket.io";
import { Room } from "./types";

type Xf = { x: number; s: number };

interface SceneState {
    bgMode: "color" | "image" | "room";
    bgColor: string;
    roomOwnerId: string | null;
    frontId: string | null;
    xf: Record<string, Xf>;
}

interface ShotPart {
    playerId: string;
    frame: Buffer;
    mask: Buffer | null;
    w: number;
    h: number;
}

interface ShotSession {
    id: string;
    index: number;
    expected: number;
    parts: Record<string, ShotPart>;
    timer: NodeJS.Timeout | null;
}

interface BoothState {
    scene: SceneState;
    bgImage: string | null;
    design: unknown | null;
    stripCount: number;
    shot: ShotSession | null;
    autoLeft: number;
    autoTimer: NodeJS.Timeout | null;
}

const STRIP_SLOTS = 3;
const COUNTDOWN_MS = 3000;
const PART_TIMEOUT_MS = 8000; // how long to wait for both cameras after the countdown
const AUTO_GAP_MS = 1800;
const MAX_PART_BYTES = 4_000_000;
const MAX_BG_CHARS = 6_000_000;

const booths: Record<string, BoothState> = {};

function getBooth(code: string): BoothState {
    if (!booths[code]) {
        booths[code] = {
            scene: { bgMode: "color", bgColor: "#FFE9EF", roomOwnerId: null, frontId: null, xf: {} },
            bgImage: null,
            design: null,
            stripCount: 0,
            shot: null,
            autoLeft: 0,
            autoTimer: null,
        };
    }
    return booths[code];
}

/** Call this when a room is deleted to free memory. */
export function clearPhotoBooth(code: string) {
    const b = booths[code];
    if (!b) return;
    if (b.shot?.timer) clearTimeout(b.shot.timer);
    if (b.autoTimer) clearTimeout(b.autoTimer);
    delete booths[code];
}

const num = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

export function registerPhotoBoothHandlers(io: Server, socket: Socket, rooms: Record<string, Room>) {
    const expectedParts = (code: string) => Math.max(1, Math.min(2, rooms[code]?.players?.length ?? 1));

    const finishShot = (code: string, shotId: string) => {
        const b = booths[code];
        if (!b?.shot || b.shot.id !== shotId) return;
        const shot = b.shot;
        if (shot.timer) clearTimeout(shot.timer);
        b.shot = null;

        const parts = Object.values(shot.parts);
        if (parts.length) {
            b.stripCount += 1;
            // The scene snapshot travels with the photos so both screens compose the identical picture.
            io.to(code).emit("photobooth_shot_ready", { shotId, index: shot.index, scene: b.scene, parts });
        } else {
            io.to(code).emit("photobooth_shot_failed", { shotId });
        }

        if (parts.length && b.autoLeft > 0 && b.stripCount < STRIP_SLOTS) {
            b.autoLeft -= 1;
            b.autoTimer = setTimeout(() => {
                b.autoTimer = null;
                if (!startShot(code)) io.to(code).emit("photobooth_busy", false);
            }, AUTO_GAP_MS);
        } else {
            b.autoLeft = 0;
            io.to(code).emit("photobooth_busy", false);
        }
    };

    const startShot = (code: string): boolean => {
        const b = getBooth(code);
        if (b.shot || b.stripCount >= STRIP_SLOTS) return false;
        const shot: ShotSession = {
            id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
            index: b.stripCount,
            expected: expectedParts(code),
            parts: {},
            timer: null,
        };
        b.shot = shot;
        io.to(code).emit("photobooth_busy", true);
        io.to(code).emit("photobooth_countdown", { shotId: shot.id, ms: COUNTDOWN_MS, index: shot.index });
        shot.timer = setTimeout(() => finishShot(code, shot.id), COUNTDOWN_MS + PART_TIMEOUT_MS);
        return true;
    };

    socket.on("photobooth_join", ({ roomCode }: { roomCode: string }) => {
        const b = getBooth(roomCode);
        socket.emit("photobooth_state", {
            scene: b.scene,
            bgImage: b.bgImage,
            design: b.design,
            stripCount: b.stripCount,
            busy: !!b.shot || !!b.autoTimer,
        });
    });

    socket.on("photobooth_update_scene", ({ roomCode, patch }: { roomCode: string; patch: Partial<SceneState> }) => {
        const b = getBooth(roomCode);
        const s = b.scene;
        if (patch.bgMode === "color" || patch.bgMode === "image" || patch.bgMode === "room") s.bgMode = patch.bgMode;
        if (typeof patch.bgColor === "string" && /^#[0-9a-fA-F]{6}$/.test(patch.bgColor)) s.bgColor = patch.bgColor;
        if (patch.roomOwnerId !== undefined) s.roomOwnerId = typeof patch.roomOwnerId === "string" ? patch.roomOwnerId : null;
        if (patch.frontId !== undefined) s.frontId = typeof patch.frontId === "string" ? patch.frontId : null;
        if (patch.xf && typeof patch.xf === "object") {
            for (const [id, v] of Object.entries(patch.xf)) {
                s.xf[id] = { x: num(v?.x, -0.5, 0.5, 0), s: num(v?.s, 0.5, 1.6, 1) };
            }
        }
        socket.to(roomCode).emit("photobooth_scene", s);
    });

    socket.on("photobooth_set_bg_image", ({ roomCode, url }: { roomCode: string; url: string }) => {
        if (typeof url !== "string" || !url.startsWith("data:image/") || url.length > MAX_BG_CHARS) return;
        const b = getBooth(roomCode);
        b.bgImage = url;
        b.scene.bgMode = "image";
        io.to(roomCode).emit("photobooth_bg_image", url);
        io.to(roomCode).emit("photobooth_scene", b.scene);
    });

    socket.on("photobooth_snap", ({ roomCode }: { roomCode: string }) => {
        startShot(roomCode);
    });

    socket.on("photobooth_auto", ({ roomCode }: { roomCode: string }) => {
        const b = getBooth(roomCode);
        if (b.shot || b.autoTimer) return;
        b.stripCount = 0;
        b.design = null;
        io.to(roomCode).emit("photobooth_strip_cleared");
        b.autoLeft = STRIP_SLOTS - 1;
        startShot(roomCode);
    });

    socket.on(
        "photobooth_snap_part",
        (p: { roomCode: string; shotId: string; playerId: string; frame: Buffer; mask: Buffer | null; w: number; h: number }) => {
            const b = booths[p?.roomCode];
            const shot = b?.shot;
            if (!shot || shot.id !== p.shotId || typeof p.playerId !== "string") return;
            if (!Buffer.isBuffer(p.frame) || p.frame.length > MAX_PART_BYTES) return;
            const mask = Buffer.isBuffer(p.mask) && p.mask.length <= MAX_PART_BYTES ? p.mask : null;
            shot.parts[p.playerId] = {
                playerId: p.playerId,
                frame: p.frame,
                mask,
                w: num(p.w, 1, 8192, 1280),
                h: num(p.h, 1, 8192, 720),
            };
            if (Object.keys(shot.parts).length >= shot.expected) finishShot(p.roomCode, shot.id);
        }
    );

    socket.on("photobooth_clear_strip", ({ roomCode }: { roomCode: string }) => {
        const b = getBooth(roomCode);
        if (b.shot?.timer) clearTimeout(b.shot.timer);
        if (b.autoTimer) clearTimeout(b.autoTimer);
        b.shot = null;
        b.autoTimer = null;
        b.autoLeft = 0;
        b.stripCount = 0;
        b.design = null;
        io.to(roomCode).emit("photobooth_strip_cleared");
        io.to(roomCode).emit("photobooth_busy", false);
    });

    socket.on("photobooth_design", ({ roomCode, design }: { roomCode: string; design: unknown }) => {
        const json = JSON.stringify(design ?? null);
        if (json.length > 200_000) return;
        getBooth(roomCode).design = design;
        socket.to(roomCode).emit("photobooth_design", design);
    });
}