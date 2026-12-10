import React, { useEffect, useMemo, useRef, useState } from "react";
import { socket } from "./socket";
import { ImageSegmenter, FilesetResolver } from "@mediapipe/tasks-vision";
import {
    type SceneState,
    type LayerSrc,
    type DesignState,
    type DesignItem,
    type FilterId,
    FILTERS,
    STRIP,
    STRIP_SLOTS,
    SCENE_W,
    SCENE_H,
    PREVIEW_W,
    PREVIEW_H,
    composeScene,
    planScene,
    writeMask,
    applyFilter,
    renderStrip,
    renderStripBase,
    renderStripItems,
    hitTest,
    defaultDesign,
    getXf,
    canvasToBlob,
} from "./photoboothUtils";
import { GpuCompositor } from "./gpuCompositor";

interface Player {
    id: string;
    name: string;
}

interface Room {
    code: string;
    players: Player[];
    currentGame: string | null;
    gameData: any;
}

interface Props {
    room: Room;
    myId: string;
}

type Shot = { canvas: HTMLCanvasElement; url: string };
type Panel = "room" | "front" | "pose" | null;

// Multiclass model gives soft edges around hair and shoulders; confidenceMasks[0] is "background".
const MODEL_URL =
    "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite";
const WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm";
const LIVE_SEG_W = 384; // live mask input width (the model works at 256 px anyway)
const HQ_SEG_W = 720; // captured shot mask width (sharper edges)

const BACKDROP_COLORS = ["#FFE9EF", "#FFD66B", "#8EDCC8", "#C9B8FF", "#BFE3FF", "#3A1C3F"];
const FRAME_COLORS = ["#FFFDFB", "#FFE9EF", "#F0476F", "#FFD66B", "#8EDCC8", "#C9B8FF", "#BFE3FF", "#3A1C3F"];
const INK_COLORS = ["#F0476F", "#3A1C3F", "#FFFFFF", "#E8A317", "#2E8B78", "#7B5CD6"];
const STICKERS = ["💖", "💕", "💘", "💌", "🫶", "🥰", "💋", "🌸", "🌷", "🌈", "⭐", "✨", "🎀", "🧸", "🐻", "🐰", "🦋", "🍓", "🍒", "🎈", "☁️", "🌙", "☀️", "👑"];

const newId = () => Math.random().toString(36).slice(2, 10);

async function createSegmenter(resolver: any, mode: "VIDEO" | "IMAGE", canvas?: HTMLCanvasElement) {
    const opts = (delegate: "GPU" | "CPU") => ({
        ...(canvas ? { canvas } : {}),
        baseOptions: { modelAssetPath: MODEL_URL, delegate },
        runningMode: mode,
        outputConfidenceMasks: true,
        outputCategoryMask: false,
    });
    try {
        return await ImageSegmenter.createFromOptions(resolver, opts("GPU"));
    } catch {
        return await ImageSegmenter.createFromOptions(resolver, opts("CPU"));
    }
}

export default function PhotoBooth({ room, myId }: Props) {
    const roomCode = room.code;
    const players = room.players.slice(0, 2);
    const ids = players.map((p) => p.id);
    const partner = players.find((p) => p.id !== myId);
    const nameOf = (id: string | null | undefined) => players.find((p) => p.id === id)?.name ?? "Someone";

    // ---- refs ----
    const localVideoRef = useRef<HTMLVideoElement | null>(null);
    const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
    const previewRef = useRef<HTMLCanvasElement | null>(null);
    const pcRef = useRef<RTCPeerConnection | null>(null);
    const localStreamRef = useRef<MediaStream | null>(null);

    // One live segmenter + the compositor share the preview canvas's WebGL2 context,
    // so masks stay on the GPU. A separate IMAGE-mode segmenter makes the HD still masks.
    const gpuRef = useRef<GpuCompositor | null>(null);
    const liveSegRef = useRef<ImageSegmenter | null>(null);
    const liveTsRef = useRef(0);
    const segInputs = useRef<Record<string, HTMLCanvasElement>>({});
    const hqSegRef = useRef<ImageSegmenter | null>(null);
    const editorOpenRef = useRef(false);

    const initialScene: SceneState = { bgMode: "color", bgColor: "#FFE9EF", roomOwnerId: null, frontId: null, xf: {} };
    const sceneRef = useRef<SceneState>(initialScene);
    const idsRef = useRef<string[]>(ids);
    const myIdRef = useRef(myId);
    const bgImgRef = useRef<HTMLImageElement | null>(null);
    const cdTimer = useRef<number | null>(null);
    const scenePatch = useRef<any>({});
    const sceneTimer = useRef<number | null>(null);
    const designRef = useRef<DesignState | null>(null);
    const designTimer = useRef<number | null>(null);

    idsRef.current = ids;
    myIdRef.current = myId;

    // ---- state ----
    const [scene, setScene] = useState<SceneState>(initialScene);
    const [bgImageUrl, setBgImageUrl] = useState<string | null>(null);
    const [shots, setShots] = useState<(Shot | null)[]>(() => Array(STRIP_SLOTS).fill(null));
    const [countdown, setCountdown] = useState<number | null>(null);
    const [flashKey, setFlashKey] = useState(0);
    const [busy, setBusy] = useState(false);
    const [aiReady, setAiReady] = useState(false);
    const [camReady, setCamReady] = useState(false);
    const [camError, setCamError] = useState<string | null>(null);
    const [isConnected, setIsConnected] = useState(false);
    const [panel, setPanel] = useState<Panel>(null);
    const [editorOpen, setEditorOpen] = useState(false);
    const [design, setDesignState] = useState<DesignState | null>(null);

    const filled = shots.filter(Boolean).length;
    const isFull = filled >= STRIP_SLOTS;
    const defaultCaption = players.map((p) => p.name).join(" ♥ ") || "Us";
    const activeDesign = design ?? defaultDesign(defaultCaption);

    // ---- fonts ----
    useEffect(() => {
        const id = "pb-fonts";
        if (!document.getElementById(id)) {
            const l = document.createElement("link");
            l.id = id;
            l.rel = "stylesheet";
            l.href = "https://fonts.googleapis.com/css2?family=Fredoka:wght@400;500;600;700&family=Pacifico&display=swap";
            document.head.appendChild(l);
        }
    }, []);

    // ---- 1. GPU compositor + segmenters ----
    useEffect(() => {
        let alive = true;
        const canvas = previewRef.current;
        if (canvas && !gpuRef.current) gpuRef.current = GpuCompositor.create(canvas);
        (async () => {
            try {
                const resolver = await FilesetResolver.forVisionTasks(WASM_URL);
                // Bind the live segmenter to the preview canvas => its masks are textures in our context.
                const live = await createSegmenter(resolver, "VIDEO", gpuRef.current ? canvas! : undefined);
                if (!alive) return live.close();
                liveSegRef.current = live;
                setAiReady(true);
                const hq = await createSegmenter(resolver, "IMAGE");
                if (alive) hqSegRef.current = hq;
                else hq.close();
            } catch (err) {
                console.error("Failed to initialize background segmenter:", err);
            }
        })();
        return () => {
            alive = false;
            liveSegRef.current?.close();
            hqSegRef.current?.close();
            liveSegRef.current = null;
            hqSegRef.current = null;
            gpuRef.current?.dispose();
            gpuRef.current = null;
        };
    }, []);

    // ---- 2. Camera + WebRTC ----
    useEffect(() => {
        let isMounted = true;

        async function initCall() {
            try {
                const stream = await navigator.mediaDevices.getUserMedia({
                    video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 }, facingMode: "user" },
                    audio: { echoCancellation: true, noiseSuppression: true },
                });
                localStreamRef.current = stream;
                if (localVideoRef.current) {
                    localVideoRef.current.srcObject = stream;
                    localVideoRef.current.onloadeddata = () => isMounted && setCamReady(true);
                    localVideoRef.current.play().catch((e) => console.log("Local video play exception:", e));
                }

                const pc = new RTCPeerConnection({
                    iceServers: [{ urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun1.l.google.com:19302" }],
                });
                pcRef.current = pc;
                stream.getTracks().forEach((track) => pc.addTrack(track, stream));

                // Ask for a sharper live video for the partner's preview.
                pc.getSenders().forEach((sender) => {
                    if (sender.track?.kind !== "video") return;
                    const params = sender.getParameters();
                    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
                    // Keep the camera at 1080p for HD stills, but send the live call at ~720p.
                    // Encoding 1080p in real time is one of the biggest causes of lag on phones.
                    const st = sender.track.getSettings();
                    const shortSide = Math.min(st.width || 720, st.height || 720);
                    params.encodings[0].scaleResolutionDownBy = Math.max(1, shortSide / 720);
                    params.encodings[0].maxBitrate = 1_800_000;
                    params.encodings[0].maxFramerate = 30;
                    sender.setParameters(params).catch(() => { });
                });

                pc.ontrack = (event) => {
                    if (remoteVideoRef.current && event.streams[0]) {
                        remoteVideoRef.current.srcObject = event.streams[0];
                        remoteVideoRef.current.play().catch((e) => console.log("Remote video play trigger:", e));
                        if (isMounted) setIsConnected(true);
                    }
                };
                pc.onconnectionstatechange = () => {
                    if (!isMounted) return;
                    if (pc.connectionState === "failed" || pc.connectionState === "disconnected") setIsConnected(false);
                    if (pc.connectionState === "connected") setIsConnected(true);
                };
                pc.onicecandidate = (e) => {
                    if (e.candidate) socket.emit("webrtc_ice_candidate", { roomCode, candidate: e.candidate });
                };

                const handleOffer = async ({ offer }: { offer: RTCSessionDescriptionInit }) => {
                    const p = pcRef.current;
                    if (!p) return;
                    try {
                        if (p.signalingState !== "stable") {
                            await Promise.all([
                                p.setLocalDescription({ type: "rollback" }),
                                p.setRemoteDescription(new RTCSessionDescription(offer)),
                            ]);
                        } else {
                            await p.setRemoteDescription(new RTCSessionDescription(offer));
                        }
                        const answer = await p.createAnswer();
                        await p.setLocalDescription(answer);
                        socket.emit("webrtc_answer", { roomCode, answer });
                    } catch (err) {
                        console.error("Error handling offer:", err);
                    }
                };
                const handleAnswer = async ({ answer }: { answer: RTCSessionDescriptionInit }) => {
                    const p = pcRef.current;
                    if (!p) return;
                    try {
                        if (p.signalingState === "have-local-offer") await p.setRemoteDescription(new RTCSessionDescription(answer));
                    } catch (err) {
                        console.error("Error handling answer:", err);
                    }
                };
                const handleCandidate = async ({ candidate }: { candidate: RTCIceCandidateInit }) => {
                    const p = pcRef.current;
                    if (!p) return;
                    try {
                        if (p.remoteDescription) await p.addIceCandidate(new RTCIceCandidate(candidate));
                    } catch (err) {
                        console.error("Error handling ICE candidate:", err);
                    }
                };

                socket.on("webrtc_offer", handleOffer);
                socket.on("webrtc_answer", handleAnswer);
                socket.on("webrtc_ice_candidate", handleCandidate);
                socket.on("start_webrtc_offer", async () => {
                    const p = pcRef.current;
                    if (!p) return;
                    try {
                        const offer = await p.createOffer();
                        await p.setLocalDescription(offer);
                        socket.emit("webrtc_offer", { roomCode, offer });
                    } catch (err) {
                        console.error("Error starting offer:", err);
                    }
                });
                socket.emit("webrtc_ready", roomCode);
            } catch (err) {
                console.error("Camera access error:", err);
                if (isMounted) setCamError("Camera blocked. Allow camera access in your browser, then reload.");
            }
        }

        initCall();

        return () => {
            isMounted = false;
            localStreamRef.current?.getTracks().forEach((t) => t.stop());
            pcRef.current?.close();
            socket.off("webrtc_offer");
            socket.off("webrtc_answer");
            socket.off("webrtc_ice_candidate");
            socket.off("start_webrtc_offer");
        };
    }, [roomCode]);

    // ---- 3. Live preview loop (all on the GPU) ----
    useEffect(() => {
        let raf = 0;
        let frameNo = 0;
        let ema = 16; // smoothed ms spent per frame

        const segment = (id: string, video: HTMLVideoElement) => {
            const seg = liveSegRef.current;
            const gpu = gpuRef.current;
            if (!seg || !gpu) return;
            // Downscale first: a small input means a small mask and almost no GPU work.
            const tw = Math.min(LIVE_SEG_W, video.videoWidth);
            const th = Math.max(1, Math.round((tw * video.videoHeight) / video.videoWidth));
            const inp = (segInputs.current[id] ??= document.createElement("canvas"));
            if (inp.width !== tw || inp.height !== th) {
                inp.width = tw;
                inp.height = th;
            }
            inp.getContext("2d")!.drawImage(video, 0, 0, tw, th);
            const ts = Math.max(performance.now(), liveTsRef.current + 1);
            liveTsRef.current = ts;
            try {
                seg.segmentForVideo(inp, ts, (res) => {
                    const m = res.confidenceMasks?.[0];
                    if (m) gpu.updateMask(id, m.getAsWebGLTexture(), m.width, m.height, true);
                });
            } catch {
                /* skip this frame */
            }
        };

        const loop = () => {
            raf = requestAnimationFrame(loop);
            const gpu = gpuRef.current;
            if (!gpu || editorOpenRef.current) return; // pause while decorating
            const t0 = performance.now();
            frameNo++;

            const me = myIdRef.current;
            const other = idsRef.current.find((id) => id !== me);
            const dims: Record<string, { w: number; h: number }> = {};
            // When the device is struggling, segment the two people on alternate frames.
            const heavy = ema > 22;
            const lv = localVideoRef.current;
            if (lv && lv.readyState >= 2 && lv.videoWidth) {
                if (!heavy || frameNo % 2 === 0) segment(me, lv);
                gpu.uploadVideo(me, lv);
                dims[me] = { w: lv.videoWidth, h: lv.videoHeight };
            }
            const rv = remoteVideoRef.current;
            if (other && rv && rv.readyState >= 2 && rv.videoWidth) {
                if (!heavy || frameNo % 2 === 1) segment(other, rv);
                gpu.uploadVideo(other, rv);
                dims[other] = { w: rv.videoWidth, h: rv.videoHeight };
            }

            const bg = bgImgRef.current;
            gpu.setBackgroundImage(sceneRef.current.bgMode === "image" ? bg : null);
            const plan = planScene(sceneRef.current, idsRef.current, dims, bg ? { w: bg.naturalWidth, h: bg.naturalHeight } : null, PREVIEW_W, PREVIEW_H);
            gpu.render(plan, sceneRef.current.bgColor, PREVIEW_W, PREVIEW_H);
            ema = ema * 0.9 + (performance.now() - t0) * 0.1;
        };
        raf = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(raf);
    }, []);

    // ---- 4. Background image ----
    useEffect(() => {
        if (!bgImageUrl) {
            bgImgRef.current = null;
            return;
        }
        const img = new Image();
        img.onload = () => {
            bgImgRef.current = img;
        };
        img.src = bgImageUrl;
    }, [bgImageUrl]);

    // ---- HD capture of MY camera at the exact flash moment ----
    const captureMyPart = async (shotId: string) => {
        const v = localVideoRef.current;
        if (!v || v.readyState < 2 || !v.videoWidth) return;
        const w = v.videoWidth;
        const h = v.videoHeight;
        const fc = document.createElement("canvas");
        fc.width = w;
        fc.height = h;
        fc.getContext("2d")!.drawImage(v, 0, 0, w, h);

        let mask: ArrayBuffer | null = null;
        const hq = hqSegRef.current;
        if (hq) {
            try {
                const iw = Math.min(HQ_SEG_W, w);
                const ih = Math.round((iw * h) / w);
                const inp = document.createElement("canvas");
                inp.width = iw;
                inp.height = ih;
                inp.getContext("2d")!.drawImage(fc, 0, 0, iw, ih);
                const mc = document.createElement("canvas");
                let ok = false;
                hq.segment(inp, (res) => {
                    const m = res.confidenceMasks?.[0];
                    if (!m) return;
                    writeMask(m.getAsFloat32Array(), m.width, m.height, mc, null);
                    ok = true;
                });
                if (ok) mask = (await (await canvasToBlob(mc, "image/png"))?.arrayBuffer()) ?? null;
            } catch (e) {
                console.warn("HD mask failed, using live mask", e);
            }
        }
        if (!mask) {
            const live = gpuRef.current?.readMask(myIdRef.current);
            if (live) mask = (await (await canvasToBlob(live, "image/png"))?.arrayBuffer()) ?? null;
        }
        const frameBlob = await canvasToBlob(fc, "image/jpeg", 0.92);
        if (!frameBlob) return;
        socket.emit("photobooth_snap_part", {
            roomCode,
            shotId,
            playerId: myIdRef.current,
            frame: await frameBlob.arrayBuffer(),
            mask,
            w,
            h,
        });
    };

    // ---- 5. Socket sync ----
    useEffect(() => {
        const clearCd = () => {
            if (cdTimer.current) window.clearInterval(cdTimer.current);
            cdTimer.current = null;
        };

        const onState = (s: { scene: SceneState; bgImage: string | null; design: DesignState | null; busy: boolean }) => {
            sceneRef.current = s.scene;
            setScene(s.scene);
            setBgImageUrl(s.bgImage);
            designRef.current = s.design;
            setDesignState(s.design);
            setBusy(s.busy);
        };
        const onScene = (s: SceneState) => {
            sceneRef.current = s;
            setScene(s);
        };
        const onCountdown = ({ shotId, ms }: { shotId: string; ms: number }) => {
            clearCd();
            setPanel(null);
            const end = performance.now() + ms;
            setCountdown(Math.ceil(ms / 1000));
            cdTimer.current = window.setInterval(() => {
                const left = end - performance.now();
                if (left <= 0) {
                    clearCd();
                    setCountdown(null);
                    setFlashKey((k) => k + 1);
                    captureMyPart(shotId);
                } else {
                    setCountdown(Math.ceil(left / 1000));
                }
            }, 80);
        };
        const onShotReady = async ({
            index,
            scene: shotScene,
            parts,
        }: {
            index: number;
            scene: SceneState;
            parts: { playerId: string; frame: ArrayBuffer; mask: ArrayBuffer | null }[];
        }) => {
            if (index < 0 || index >= STRIP_SLOTS) return;
            const srcs: Record<string, LayerSrc> = {};
            for (const p of parts) {
                try {
                    const frame = await createImageBitmap(new Blob([p.frame], { type: "image/jpeg" }));
                    const mask = p.mask ? await createImageBitmap(new Blob([p.mask], { type: "image/png" })) : null;
                    srcs[p.playerId] = { frame, mask, w: frame.width, h: frame.height };
                } catch (e) {
                    console.warn("Could not decode a shot part", e);
                }
            }
            const c = document.createElement("canvas");
            c.width = SCENE_W;
            c.height = SCENE_H;
            composeScene(c.getContext("2d")!, SCENE_W, SCENE_H, shotScene, idsRef.current, srcs, bgImgRef.current, {});
            const blob = await canvasToBlob(c, "image/jpeg", 0.95);
            const url = blob ? URL.createObjectURL(blob) : c.toDataURL("image/jpeg", 0.92);
            setShots((prev) => {
                const next = [...prev];
                if (next[index]?.url.startsWith("blob:")) URL.revokeObjectURL(next[index]!.url);
                next[index] = { canvas: c, url };
                return next;
            });
        };
        const onCleared = () => {
            clearCd();
            setCountdown(null);
            setEditorOpen(false);
            designRef.current = null;
            setDesignState(null);
            setShots((prev) => {
                prev.forEach((s) => s?.url.startsWith("blob:") && URL.revokeObjectURL(s.url));
                return Array(STRIP_SLOTS).fill(null);
            });
        };
        const onBusy = (b: boolean) => setBusy(b);
        const onBgImage = (url: string) => setBgImageUrl(url);
        const onDesign = (d: DesignState) => {
            designRef.current = d;
            setDesignState(d);
        };

        socket.on("photobooth_state", onState);
        socket.on("photobooth_scene", onScene);
        socket.on("photobooth_countdown", onCountdown);
        socket.on("photobooth_shot_ready", onShotReady);
        socket.on("photobooth_strip_cleared", onCleared);
        socket.on("photobooth_busy", onBusy);
        socket.on("photobooth_bg_image", onBgImage);
        socket.on("photobooth_design", onDesign);
        socket.emit("photobooth_join", { roomCode });

        return () => {
            clearCd();
            socket.off("photobooth_state", onState);
            socket.off("photobooth_scene", onScene);
            socket.off("photobooth_countdown", onCountdown);
            socket.off("photobooth_shot_ready", onShotReady);
            socket.off("photobooth_strip_cleared", onCleared);
            socket.off("photobooth_busy", onBusy);
            socket.off("photobooth_bg_image", onBgImage);
            socket.off("photobooth_design", onDesign);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [roomCode]);

    editorOpenRef.current = editorOpen;

    // Open the decorator for both partners as soon as the strip is full.
    const prevFilled = useRef(0);
    useEffect(() => {
        if (filled === STRIP_SLOTS && prevFilled.current < STRIP_SLOTS) setEditorOpen(true);
        prevFilled.current = filled;
    }, [filled]);

    // ---- actions ----
    const updateScene = (patch: Partial<SceneState>, immediate = true) => {
        const cur = sceneRef.current;
        const next: SceneState = { ...cur, ...patch, xf: patch.xf ? { ...cur.xf, ...patch.xf } : cur.xf };
        sceneRef.current = next;
        setScene(next);
        const pending = scenePatch.current;
        scenePatch.current = { ...pending, ...patch, xf: patch.xf ? { ...(pending.xf || {}), ...patch.xf } : pending.xf };
        const flush = () => {
            socket.emit("photobooth_update_scene", { roomCode, patch: scenePatch.current });
            scenePatch.current = {};
            sceneTimer.current = null;
        };
        if (immediate) {
            if (sceneTimer.current) window.clearTimeout(sceneTimer.current);
            flush();
        } else if (!sceneTimer.current) {
            sceneTimer.current = window.setTimeout(flush, 70);
        }
    };

    const updateDesign = (fn: (d: DesignState) => DesignState) => {
        const next = fn(designRef.current ?? defaultDesign(defaultCaption));
        designRef.current = next;
        setDesignState(next);
        if (!designTimer.current) {
            designTimer.current = window.setTimeout(() => {
                socket.emit("photobooth_design", { roomCode, design: designRef.current });
                designTimer.current = null;
            }, 60);
        }
    };

    const handleUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (!file) return;
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            const c = document.createElement("canvas");
            c.width = SCENE_W;
            c.height = SCENE_H;
            const ctx = c.getContext("2d")!;
            const s = Math.max(SCENE_W / img.naturalWidth, SCENE_H / img.naturalHeight);
            const w = img.naturalWidth * s;
            const h = img.naturalHeight * s;
            ctx.drawImage(img, (SCENE_W - w) / 2, (SCENE_H - h) / 2, w, h);
            URL.revokeObjectURL(url);
            const data = c.toDataURL("image/jpeg", 0.88);
            updateScene({ bgMode: "image", roomOwnerId: null });
            socket.emit("photobooth_set_bg_image", { roomCode, url: data });
        };
        img.src = url;
    };

    const snap = () => socket.emit("photobooth_snap", { roomCode });
    const autoRun = () => socket.emit("photobooth_auto", { roomCode });
    const startOver = () => socket.emit("photobooth_clear_strip", { roomCode });

    // ---- derived labels ----
    const ownerId = scene.bgMode === "room" ? scene.roomOwnerId : null;
    const frontId = scene.frontId && ids.includes(scene.frontId) ? scene.frontId : ids[0];
    const roomLabel = ownerId ? `${nameOf(ownerId)}’s room` : scene.bgMode === "image" ? "Photo" : "Color";
    const iAmRoom = ownerId === myId;
    const myXf = getXf(scene, ids, myId);
    const status = camError
        ? camError
        : !camReady
            ? "Starting your camera…"
            : !partner
                ? "Waiting for your partner to join…"
                : !isConnected
                    ? `Connecting to ${partner.name}…`
                    : !aiReady
                        ? "Getting the cut-out magic ready…"
                        : null;

    return (
        <div className="pb-root flex flex-col h-[100dvh] w-full overflow-hidden select-none">
            <style>{CSS}</style>
            <video ref={localVideoRef} autoPlay playsInline muted className="pb-offscreen" />
            <video ref={remoteVideoRef} autoPlay playsInline className="pb-offscreen" />

            {/* Header */}
            <header className="shrink-0 flex items-center justify-between gap-2 px-3 pt-2 pb-1 sm:px-5 sm:pt-3">
                <div className="flex items-center gap-2 min-w-0">
                    <span className="pb-script text-[22px] sm:text-[28px] leading-none text-[var(--cherry)] whitespace-nowrap">Booth for two</span>
                    <span className="hidden sm:inline-flex items-center gap-1.5 text-sm font-medium truncate">
                        <span className={`pb-dot ${isConnected ? "is-on" : ""}`} />
                        {players.map((p) => p.name).join(" & ")}
                    </span>
                </div>
                <button onClick={() => socket.emit("return_lobby", roomCode)} className="pb-btn text-sm">
                    Leave booth
                </button>
            </header>

            {/* Main */}
            <main className="flex-1 min-h-0 flex flex-col landscape:flex-row md:flex-row gap-2 sm:gap-4 px-3 pb-3 sm:px-5 sm:pb-4">
                {/* Stage column */}
                <section className="flex-1 min-h-0 min-w-0 flex flex-col gap-2 sm:gap-3">
                    <div className="flex-1 min-h-0 flex items-center justify-center" style={{ containerType: "size" }}>
                        <div className="pb-booth" style={{ width: "min(100cqw, calc((100cqh - 34px) * 4 / 3 + 24px))" }}>
                            <div className={`pb-bulbs ${countdown !== null ? "is-live" : ""}`} />
                            <div className="pb-screen" style={{ aspectRatio: "4 / 3" }}>
                                <canvas ref={previewRef} width={PREVIEW_W} height={PREVIEW_H} className="block w-full h-full" />

                                <div className="absolute top-2 left-2 flex gap-1.5">
                                    <span className="pb-tag">
                                        Photo {Math.min(filled + 1, STRIP_SLOTS)} of {STRIP_SLOTS}
                                    </span>
                                    <span className="pb-tag hidden sm:inline-flex">{nameOf(frontId)} in front</span>
                                </div>

                                {status && countdown === null && (
                                    <div className="absolute inset-x-0 bottom-3 flex justify-center px-3">
                                        <span className="pb-tag pb-tag-lg">{status}</span>
                                    </div>
                                )}

                                {countdown !== null && (
                                    <div className="absolute inset-0 flex flex-col items-center justify-center bg-[rgba(58,28,63,0.25)]">
                                        <span key={countdown} className="pb-count pb-pop">{countdown}</span>
                                        <span className="pb-script text-white text-2xl sm:text-4xl drop-shadow">Strike a pose!</span>
                                    </div>
                                )}
                                {flashKey > 0 && <div key={flashKey} className="pb-flash absolute inset-0 bg-white pointer-events-none" />}
                            </div>
                        </div>
                    </div>

                    {/* Mobile portrait strip preview */}
                    <div className="flex landscape:hidden md:hidden items-center gap-2 shrink-0">
                        {shots.map((s, i) => (
                            <div key={i} className="pb-thumb h-12 aspect-[4/3]">
                                {s ? <img src={s.url} alt={`Photo ${i + 1}`} className="w-full h-full object-cover" /> : <span>♥</span>}
                            </div>
                        ))}
                        <div className="flex-1" />
                        <button className="pb-btn text-sm" disabled={!filled} onClick={() => setEditorOpen(true)}>
                            Decorate
                        </button>
                        <button className="pb-btn text-sm" disabled={!filled || busy} onClick={startOver} aria-label="Start over">
                            ↺
                        </button>
                    </div>

                    {/* Control dock */}
                    <div className="relative shrink-0">
                        {panel && (
                            <div className="pb-card pb-popover">
                                {panel === "room" && (
                                    <div className="flex flex-col gap-3">
                                        <h3 className="pb-h3">Where are you two today?</h3>
                                        <div className="grid grid-cols-3 gap-2">
                                            {players.map((p) => (
                                                <button
                                                    key={p.id}
                                                    className={`pb-option ${ownerId === p.id ? "is-on" : ""}`}
                                                    onClick={() => updateScene({ bgMode: "room", roomOwnerId: p.id })}
                                                >
                                                    <span className="text-xl">🏠</span>
                                                    <span className="truncate max-w-full">{p.id === myId ? "My room" : `${p.name}’s`}</span>
                                                </button>
                                            ))}
                                            {!partner && (
                                                <button className="pb-option" disabled>
                                                    <span className="text-xl">🏠</span>
                                                    <span>Partner’s</span>
                                                </button>
                                            )}
                                            <button
                                                className={`pb-option ${!ownerId ? "is-on" : ""}`}
                                                onClick={() => updateScene({ bgMode: bgImageUrl ? "image" : "color", roomOwnerId: null })}
                                            >
                                                <span className="text-xl">🎨</span>
                                                <span>Backdrop</span>
                                            </button>
                                        </div>
                                        {ownerId ? (
                                            <p className="text-sm leading-snug opacity-80">
                                                {nameOf(ownerId)}’s camera is the room. {ownerId === myId ? partner?.name ?? "Your partner" : "You"} get
                                                {ownerId === myId ? "s" : ""} cut out and placed inside it.
                                            </p>
                                        ) : (
                                            <div className="flex flex-wrap items-center gap-2">
                                                {BACKDROP_COLORS.map((c) => (
                                                    <button
                                                        key={c}
                                                        aria-label={`Backdrop ${c}`}
                                                        className={`pb-swatch ${scene.bgMode === "color" && scene.bgColor === c ? "is-on" : ""}`}
                                                        style={{ background: c }}
                                                        onClick={() => updateScene({ bgMode: "color", bgColor: c, roomOwnerId: null })}
                                                    />
                                                ))}
                                                <label className="pb-swatch pb-swatch-pick" aria-label="Pick any color">
                                                    <input
                                                        type="color"
                                                        value={scene.bgColor}
                                                        onChange={(e) => updateScene({ bgMode: "color", bgColor: e.target.value, roomOwnerId: null }, false)}
                                                    />
                                                </label>
                                                <label className="pb-btn text-sm cursor-pointer">
                                                    Upload photo
                                                    <input type="file" accept="image/*" className="hidden" onChange={handleUpload} />
                                                </label>
                                            </div>
                                        )}
                                    </div>
                                )}

                                {panel === "front" && (
                                    <div className="flex flex-col gap-3">
                                        <h3 className="pb-h3">Who stands in front?</h3>
                                        <div className="grid grid-cols-2 gap-2">
                                            {players.map((p) => (
                                                <button
                                                    key={p.id}
                                                    className={`pb-option ${frontId === p.id ? "is-on" : ""}`}
                                                    onClick={() => updateScene({ frontId: p.id })}
                                                >
                                                    <span className="pb-avatar">{p.name.slice(0, 1).toUpperCase()}</span>
                                                    <span className="truncate max-w-full">{p.id === myId ? `${p.name} (you)` : p.name}</span>
                                                </button>
                                            ))}
                                        </div>
                                        {partner && (
                                            <button
                                                className="pb-btn self-start"
                                                onClick={() => updateScene({ frontId: ids.find((id) => id !== frontId) ?? null })}
                                            >
                                                ⇄ Swap places
                                            </button>
                                        )}
                                    </div>
                                )}

                                {panel === "pose" && (
                                    <div className="flex flex-col gap-3">
                                        <h3 className="pb-h3">Your spot in the photo</h3>
                                        {iAmRoom ? (
                                            <p className="text-sm leading-snug opacity-80">
                                                It’s your room, so your camera stays where it is. Your partner can move around you.
                                            </p>
                                        ) : (
                                            <>
                                                <label className="pb-field">
                                                    <span>Left · right</span>
                                                    <input
                                                        type="range"
                                                        className="pb-range"
                                                        min={-0.45}
                                                        max={0.45}
                                                        step={0.01}
                                                        value={myXf.x}
                                                        onChange={(e) => updateScene({ xf: { [myId]: { ...myXf, x: +e.target.value } } }, false)}
                                                    />
                                                </label>
                                                <label className="pb-field">
                                                    <span>Size</span>
                                                    <input
                                                        type="range"
                                                        className="pb-range"
                                                        min={0.6}
                                                        max={1.4}
                                                        step={0.01}
                                                        value={myXf.s}
                                                        onChange={(e) => updateScene({ xf: { [myId]: { ...myXf, s: +e.target.value } } }, false)}
                                                    />
                                                </label>
                                                <button
                                                    className="pb-btn self-start text-sm"
                                                    onClick={() => {
                                                        const { [myId]: _, ...rest } = sceneRef.current.xf;
                                                        const fresh = getXf({ ...sceneRef.current, xf: rest }, ids, myId);
                                                        updateScene({ xf: { [myId]: fresh } });
                                                    }}
                                                >
                                                    Reset my spot
                                                </button>
                                            </>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                            <div className="flex justify-start gap-2">
                                <Chip icon="🏠" label="Room" sub={roomLabel} active={panel === "room"} onClick={() => setPanel(panel === "room" ? null : "room")} />
                                <Chip icon="💞" label="Front" sub={nameOf(frontId)} active={panel === "front"} onClick={() => setPanel(panel === "front" ? null : "front")} />
                            </div>
                            <div className="flex flex-col items-center">
                                <button
                                    className="pb-shutter"
                                    onClick={snap}
                                    disabled={busy || isFull || !camReady}
                                    aria-label={isFull ? "Strip is full" : "Take a photo together"}
                                />
                            </div>
                            <div className="flex justify-end gap-2">
                                <Chip icon="🧍" label="My spot" sub={iAmRoom ? "Fixed" : "Move"} active={panel === "pose"} onClick={() => setPanel(panel === "pose" ? null : "pose")} />
                                <Chip icon="⏱️" label="Auto" sub="3 in a row" onClick={autoRun} disabled={busy || !camReady} />
                            </div>
                        </div>
                    </div>
                </section>

                {/* Desktop / landscape strip */}
                <aside className="hidden landscape:flex md:flex flex-col items-center gap-3 shrink-0 w-40 lg:w-56 min-h-0">
                    <div className="pb-paper flex-1 min-h-0 w-full flex flex-col gap-2 p-2.5 lg:p-3">
                        {shots.map((s, i) => (
                            <div key={i} className="pb-thumb flex-1 min-h-0 w-full">
                                {s ? <img src={s.url} alt={`Photo ${i + 1}`} className="w-full h-full object-cover" /> : <span>♥</span>}
                            </div>
                        ))}
                        <p className="pb-script text-center text-[var(--cherry)] text-base lg:text-lg leading-tight truncate pt-1">{defaultCaption}</p>
                    </div>
                    <button className="pb-btn pb-btn-primary w-full" disabled={!filled} onClick={() => setEditorOpen(true)}>
                        Decorate strip
                    </button>
                    <button className="pb-btn w-full text-sm" disabled={!filled || busy} onClick={startOver}>
                        Start over
                    </button>
                </aside>
            </main>

            {editorOpen && (
                <StripEditor
                    shots={shots}
                    design={activeDesign}
                    onDesign={updateDesign}
                    onClose={() => setEditorOpen(false)}
                    onRetake={startOver}
                    canRetake={!busy}
                />
            )}
        </div>
    );
}

function Chip(props: { icon: string; label: string; sub: string; active?: boolean; disabled?: boolean; onClick: () => void }) {
    return (
        <button className={`pb-chip ${props.active ? "is-on" : ""}`} onClick={props.onClick} disabled={props.disabled} aria-expanded={props.active}>
            <span className="text-lg sm:text-xl leading-none">{props.icon}</span>
            <span className="text-[11px] sm:text-xs font-semibold leading-tight">{props.label}</span>
            <span className="text-[10px] sm:text-[11px] leading-tight opacity-70 truncate max-w-[72px]">{props.sub}</span>
        </button>
    );
}

// ======================= Strip decorator =======================

function StripEditor({
    shots,
    design,
    onDesign,
    onClose,
    onRetake,
    canRetake,
}: {
    shots: (Shot | null)[];
    design: DesignState;
    onDesign: (fn: (d: DesignState) => DesignState) => void;
    onClose: () => void;
    onRetake: () => void;
    canRetake: boolean;
}) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const dragRef = useRef<{ id: string; ox: number; oy: number } | null>(null);
    const [tab, setTab] = useState<"filter" | "color" | "sticker" | "text">("filter");
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [wordDraft, setWordDraft] = useState("");
    const [wordColor, setWordColor] = useState(INK_COLORS[0]);
    const [fontsTick, setFontsTick] = useState(0);
    const dateText = useMemo(() => new Date().toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }), []);

    // Filtered photos are cached: 1× for the on-screen preview, 2× only when saving.
    const cache = useMemo(() => new Map<string, HTMLCanvasElement>(), [shots]);
    const getPhoto = (i: number, scale = 1, filter: FilterId = design.filter) => {
        const s = shots[i];
        if (!s) return null;
        const key = `${i}:${filter}:${scale}`;
        let c = cache.get(key);
        if (!c) {
            c = applyFilter(s.canvas, filter, STRIP.PH_W * scale, STRIP.PH_H * scale);
            cache.set(key, c);
        }
        return c;
    };
    const baseRef = useRef<HTMLCanvasElement | null>(null);

    const filterThumbs = useMemo(() => {
        const first = shots.find(Boolean);
        if (!first) return {} as Record<string, string>;
        const out: Record<string, string> = {};
        FILTERS.forEach((f) => (out[f.id] = applyFilter(first.canvas, f.id, 160, 120).toDataURL("image/jpeg", 0.8)));
        return out;
    }, [shots]);

    useEffect(() => {
        const fonts = (document as any).fonts;
        if (!fonts) return;
        Promise.all([fonts.load("58px Pacifico"), fonts.load("700 40px Fredoka")])
            .catch(() => { })
            .then(() => setFontsTick((t) => t + 1));
    }, []);

    // Static layer: only rebuilt when photos, filter, colors, pattern or caption change.
    const [baseTick, setBaseTick] = useState(0);
    useEffect(() => {
        const b = (baseRef.current ??= document.createElement("canvas"));
        b.width = STRIP.W;
        b.height = STRIP.H;
        renderStripBase(b.getContext("2d")!, (i) => getPhoto(i), design, dateText);
        setBaseTick((t) => t + 1);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [shots, design.filter, design.frameColor, design.inkColor, design.pattern, design.caption, fontsTick, dateText]);

    // Moving layer: stickers and words, redrawn on every drag move (cheap).
    useEffect(() => {
        const ctx = canvasRef.current?.getContext("2d");
        if (!ctx || !baseRef.current) return;
        ctx.clearRect(0, 0, STRIP.W, STRIP.H);
        ctx.drawImage(baseRef.current, 0, 0);
        renderStripItems(ctx, design.items, selectedId);
    }, [design.items, selectedId, baseTick]);

    const selected = design.items.find((it) => it.id === selectedId) ?? null;

    const toStrip = (e: React.PointerEvent) => {
        const r = canvasRef.current!.getBoundingClientRect();
        return { x: ((e.clientX - r.left) / r.width) * STRIP.W, y: ((e.clientY - r.top) / r.height) * STRIP.H };
    };

    const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const ctx = canvasRef.current?.getContext("2d");
        if (!ctx) return;
        const p = toStrip(e);
        const hit = hitTest(ctx, design.items, p.x, p.y);
        if (!hit) {
            setSelectedId(null);
            return;
        }
        setSelectedId(hit.id);
        dragRef.current = { id: hit.id, ox: p.x - hit.x * STRIP.W, oy: p.y - hit.y * STRIP.H };
        e.currentTarget.setPointerCapture(e.pointerId);
    };
    const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const d = dragRef.current;
        if (!d) return;
        const p = toStrip(e);
        const x = Math.min(1, Math.max(0, (p.x - d.ox) / STRIP.W));
        const y = Math.min(1, Math.max(0, (p.y - d.oy) / STRIP.H));
        onDesign((ds) => ({ ...ds, items: ds.items.map((it) => (it.id === d.id ? { ...it, x, y } : it)) }));
    };
    const onPointerUp = () => (dragRef.current = null);

    const addItem = (kind: DesignItem["kind"], content: string, color = "#3A1C3F") => {
        const item: DesignItem = {
            id: newId(),
            kind,
            content,
            x: 0.5 + (Math.random() - 0.5) * 0.5,
            y: 0.12 + Math.random() * 0.65,
            size: kind === "sticker" ? 120 : 64,
            rot: Math.round((Math.random() - 0.5) * 24),
            color,
        };
        onDesign((d) => ({ ...d, items: [...d.items, item] }));
        setSelectedId(item.id);
    };
    const patchSelected = (patch: Partial<DesignItem>) =>
        selected && onDesign((d) => ({ ...d, items: d.items.map((it) => (it.id === selected.id ? { ...it, ...patch } : it)) }));

    const download = async () => {
        const c = document.createElement("canvas");
        c.width = STRIP.W * 2;
        c.height = STRIP.H * 2;
        const ctx = c.getContext("2d")!;
        ctx.scale(2, 2);
        renderStrip(ctx, (i) => getPhoto(i, 2), design, dateText, null);
        const blob = await canvasToBlob(c, "image/png");
        if (!blob) return;
        const name = `photostrip-${new Date().toISOString().slice(0, 10)}.png`;
        const file = new File([blob], name, { type: "image/png" });
        const nav = navigator as any;
        if (window.matchMedia("(pointer: coarse)").matches && nav.canShare?.({ files: [file] })) {
            try {
                await nav.share({ files: [file], title: "Our photo strip" });
                return;
            } catch {
                /* fall through to download */
            }
        }
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    };

    return (
        <div className="fixed inset-0 z-50 bg-[rgba(58,28,63,0.45)] backdrop-blur-sm">
            <div className="h-[100dvh] w-full flex flex-col landscape:flex-row md:flex-row gap-3 p-3 sm:p-5">
                <div className="flex-1 min-h-0 min-w-0 flex items-center justify-center" style={{ containerType: "size" }}>
                    <canvas
                        ref={canvasRef}
                        width={STRIP.W}
                        height={STRIP.H}
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                        onPointerCancel={onPointerUp}
                        className="block rounded-md shadow-2xl touch-none cursor-grab"
                        style={{ width: `min(100cqw, calc(100cqh * ${STRIP.W} / ${STRIP.H}))`, aspectRatio: `${STRIP.W} / ${STRIP.H}` }}
                    />
                </div>

                <div className="pb-card shrink-0 h-[48%] landscape:h-auto md:h-auto landscape:w-72 md:w-80 flex flex-col p-3 gap-3 min-h-0">
                    <div className="flex items-center justify-between">
                        <h2 className="pb-script text-2xl text-[var(--cherry)] leading-none">Decorate your strip</h2>
                        <button className="pb-btn text-sm" onClick={onClose} aria-label="Close decorator">
                            ✕
                        </button>
                    </div>

                    <div className="pb-tabs" role="tablist">
                        {(
                            [
                                ["filter", "Filters"],
                                ["color", "Colors"],
                                ["sticker", "Stickers"],
                                ["text", "Words"],
                            ] as const
                        ).map(([id, label]) => (
                            <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "is-on" : ""} onClick={() => setTab(id)}>
                                {label}
                            </button>
                        ))}
                    </div>

                    {selected && (
                        <div className="pb-selected">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-sm font-semibold truncate">
                                    {selected.kind === "sticker" ? selected.content : `“${selected.content}”`}
                                </span>
                                <div className="flex gap-1.5">
                                    <button
                                        className="pb-btn text-xs"
                                        onClick={() => onDesign((d) => ({ ...d, items: [...d.items.filter((i) => i.id !== selected.id), selected] }))}
                                    >
                                        To top
                                    </button>
                                    <button
                                        className="pb-btn text-xs"
                                        onClick={() => {
                                            onDesign((d) => ({ ...d, items: d.items.filter((i) => i.id !== selected.id) }));
                                            setSelectedId(null);
                                        }}
                                    >
                                        Delete
                                    </button>
                                </div>
                            </div>
                            <label className="pb-field">
                                <span>Size</span>
                                <input type="range" className="pb-range" min={30} max={260} value={selected.size} onChange={(e) => patchSelected({ size: +e.target.value })} />
                            </label>
                            <label className="pb-field">
                                <span>Tilt</span>
                                <input type="range" className="pb-range" min={-60} max={60} value={selected.rot} onChange={(e) => patchSelected({ rot: +e.target.value })} />
                            </label>
                            {selected.kind === "text" && (
                                <div className="flex gap-1.5">
                                    {INK_COLORS.map((c) => (
                                        <button key={c} className={`pb-swatch pb-swatch-sm ${selected.color === c ? "is-on" : ""}`} style={{ background: c }} onClick={() => patchSelected({ color: c })} aria-label={`Word color ${c}`} />
                                    ))}
                                </div>
                            )}
                        </div>
                    )}

                    <div className="flex-1 min-h-0 overflow-y-auto pb-noscroll">
                        {tab === "filter" && (
                            <div className="grid grid-cols-4 gap-2">
                                {FILTERS.map((f) => (
                                    <button key={f.id} className={`pb-filter ${design.filter === f.id ? "is-on" : ""}`} onClick={() => onDesign((d) => ({ ...d, filter: f.id }))}>
                                        {filterThumbs[f.id] ? <img src={filterThumbs[f.id]} alt="" /> : <div className="aspect-[4/3] bg-[var(--blush)]" />}
                                        <span>{f.label}</span>
                                    </button>
                                ))}
                            </div>
                        )}

                        {tab === "color" && (
                            <div className="flex flex-col gap-3">
                                <div>
                                    <p className="pb-label">Strip</p>
                                    <div className="flex flex-wrap gap-1.5">
                                        {FRAME_COLORS.map((c) => (
                                            <button key={c} className={`pb-swatch ${design.frameColor === c ? "is-on" : ""}`} style={{ background: c }} onClick={() => onDesign((d) => ({ ...d, frameColor: c }))} aria-label={`Strip color ${c}`} />
                                        ))}
                                        <label className="pb-swatch pb-swatch-pick" aria-label="Pick any strip color">
                                            <input type="color" value={design.frameColor} onChange={(e) => onDesign((d) => ({ ...d, frameColor: e.target.value }))} />
                                        </label>
                                    </div>
                                </div>
                                <div>
                                    <p className="pb-label">Caption and pattern</p>
                                    <div className="flex flex-wrap gap-1.5">
                                        {INK_COLORS.map((c) => (
                                            <button key={c} className={`pb-swatch ${design.inkColor === c ? "is-on" : ""}`} style={{ background: c }} onClick={() => onDesign((d) => ({ ...d, inkColor: c }))} aria-label={`Ink color ${c}`} />
                                        ))}
                                    </div>
                                </div>
                                <div>
                                    <p className="pb-label">Pattern</p>
                                    <div className="pb-tabs">
                                        {(["none", "dots", "hearts"] as const).map((p) => (
                                            <button key={p} className={design.pattern === p ? "is-on" : ""} onClick={() => onDesign((d) => ({ ...d, pattern: p }))}>
                                                {p === "none" ? "Plain" : p === "dots" ? "Dots" : "Hearts"}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            </div>
                        )}

                        {tab === "sticker" && (
                            <div className="grid grid-cols-6 gap-1.5">
                                {STICKERS.map((s) => (
                                    <button key={s} className="pb-sticker" onClick={() => addItem("sticker", s)} aria-label={`Add ${s}`}>
                                        {s}
                                    </button>
                                ))}
                            </div>
                        )}

                        {tab === "text" && (
                            <div className="flex flex-col gap-3">
                                <label className="pb-field">
                                    <span>Caption at the bottom</span>
                                    <input className="pb-input" maxLength={32} value={design.caption} onChange={(e) => onDesign((d) => ({ ...d, caption: e.target.value }))} />
                                </label>
                                <div className="flex flex-col gap-2">
                                    <span className="pb-label">Add words anywhere</span>
                                    <div className="flex gap-2">
                                        <input
                                            className="pb-input flex-1 min-w-0"
                                            placeholder="miss you!"
                                            maxLength={24}
                                            value={wordDraft}
                                            onChange={(e) => setWordDraft(e.target.value)}
                                            onKeyDown={(e) => {
                                                if (e.key === "Enter" && wordDraft.trim()) {
                                                    addItem("text", wordDraft.trim(), wordColor);
                                                    setWordDraft("");
                                                }
                                            }}
                                        />
                                        <button
                                            className="pb-btn pb-btn-primary"
                                            disabled={!wordDraft.trim()}
                                            onClick={() => {
                                                addItem("text", wordDraft.trim(), wordColor);
                                                setWordDraft("");
                                            }}
                                        >
                                            Add
                                        </button>
                                    </div>
                                    <div className="flex gap-1.5">
                                        {INK_COLORS.map((c) => (
                                            <button key={c} className={`pb-swatch pb-swatch-sm ${wordColor === c ? "is-on" : ""}`} style={{ background: c }} onClick={() => setWordColor(c)} aria-label={`New word color ${c}`} />
                                        ))}
                                    </div>
                                </div>
                                <p className="text-xs opacity-70">Drag stickers and words on the strip to move them.</p>
                            </div>
                        )}
                    </div>

                    <div className="grid grid-cols-2 gap-2 shrink-0">
                        <button className="pb-btn" onClick={onRetake} disabled={!canRetake}>
                            Retake photos
                        </button>
                        <button className="pb-btn pb-btn-primary" onClick={download} disabled={!shots.some(Boolean)}>
                            Save strip
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

const CSS = `
.pb-root{--cherry:#F0476F;--cherry-d:#C9325A;--blush:#FFE9EF;--plum:#3A1C3F;--butter:#FFD66B;--mint:#8EDCC8;--paper:#FFFDFB;--line:#F7C6D3;
  font-family:Fredoka,ui-rounded,"Trebuchet MS",sans-serif;color:var(--plum);
  background:radial-gradient(circle at 15% -10%,#fff 0,transparent 45%),radial-gradient(circle at 110% 110%,#FFD9E3 0,transparent 40%),var(--blush);}
.pb-root :focus-visible{outline:3px solid var(--plum);outline-offset:2px}
.pb-script{font-family:Pacifico,"Brush Script MT",cursive;font-weight:400}
.pb-offscreen{position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none}
.pb-dot{width:9px;height:9px;border-radius:99px;background:#d9b3bf}.pb-dot.is-on{background:#3BB58E;box-shadow:0 0 0 3px #3BB58E33}
.pb-booth{position:relative;background:var(--cherry);border-radius:26px;padding:12px;box-shadow:0 10px 0 var(--cherry-d),0 20px 34px rgba(58,28,63,.25)}
.pb-bulbs{position:absolute;inset:3px;border-radius:23px;border:5px dotted var(--butter);pointer-events:none;filter:drop-shadow(0 0 3px rgba(255,214,107,.9))}
.pb-bulbs.is-live{animation:pb-chase .4s steps(2) infinite}
@keyframes pb-chase{50%{opacity:.3}}
.pb-screen{position:relative;border-radius:16px;overflow:hidden;background:#2a1630;box-shadow:inset 0 0 0 3px rgba(0,0,0,.18)}
.pb-tag{display:inline-flex;align-items:center;background:rgba(255,253,251,.92);color:var(--plum);border-radius:99px;padding:3px 10px;font-size:12px;font-weight:600}
.pb-tag-lg{font-size:13px;padding:6px 14px;text-align:center}
.pb-count{font-weight:700;color:#fff;font-size:clamp(72px,18cqw,180px);line-height:1;text-shadow:0 6px 0 var(--cherry-d),0 0 30px rgba(240,71,111,.7)}
.pb-pop{animation:pb-pop .8s ease-out}
@keyframes pb-pop{from{transform:scale(1.7);opacity:0}30%{opacity:1}to{transform:scale(1);opacity:1}}
.pb-flash{animation:pb-flash .55s ease-out forwards}@keyframes pb-flash{from{opacity:1}to{opacity:0}}
.pb-chip{display:flex;flex-direction:column;align-items:center;gap:1px;min-width:60px;padding:6px 8px;border-radius:16px;background:var(--paper);border:2px solid var(--line);color:var(--plum);transition:transform .12s,background .12s}
.pb-chip:active:not(:disabled){transform:scale(.95)}.pb-chip.is-on{background:var(--butter);border-color:var(--plum)}.pb-chip:disabled{opacity:.45}
.pb-shutter{width:72px;height:72px;border-radius:999px;background:radial-gradient(circle at 35% 30%,#ff9ab3,var(--cherry) 55%,var(--cherry-d));border:5px solid #fff;box-shadow:0 0 0 3px var(--cherry-d),0 6px 0 var(--plum);transition:transform .1s,box-shadow .1s}
.pb-shutter:active:not(:disabled){transform:translateY(4px);box-shadow:0 0 0 3px var(--cherry-d),0 2px 0 var(--plum)}
.pb-shutter:disabled{filter:grayscale(.7);opacity:.55}
@media (max-height:560px){.pb-shutter{width:56px;height:56px;border-width:4px}.pb-chip{min-width:52px;padding:4px 6px}}
.pb-card{background:var(--paper);border-radius:22px;border:2px solid var(--line);box-shadow:0 10px 28px rgba(58,28,63,.14)}
.pb-popover{position:absolute;left:0;right:0;bottom:calc(100% + 8px);margin:0 auto;max-width:28rem;padding:14px;z-index:20}
.pb-h3{font-weight:600;font-size:16px}
.pb-option{display:flex;flex-direction:column;align-items:center;gap:4px;padding:10px 6px;border-radius:16px;border:2px solid var(--line);background:#fff;font-size:13px;font-weight:600;min-width:0}
.pb-option.is-on{border-color:var(--plum);background:var(--butter)}.pb-option:disabled{opacity:.4}
.pb-avatar{width:34px;height:34px;border-radius:99px;display:grid;place-items:center;background:var(--cherry);color:#fff;font-weight:700}
.pb-btn{border-radius:14px;padding:8px 14px;font-weight:600;background:#fff;border:2px solid var(--line);color:var(--plum);white-space:nowrap;transition:transform .1s}
.pb-btn:active:not(:disabled){transform:scale(.96)}.pb-btn:disabled{opacity:.45}
.pb-btn-primary{background:var(--plum);color:#fff;border-color:var(--plum)}
.pb-swatch{width:30px;height:30px;border-radius:99px;border:3px solid #fff;box-shadow:0 0 0 2px var(--line);position:relative;overflow:hidden;cursor:pointer}
.pb-swatch.is-on{box-shadow:0 0 0 3px var(--plum)}.pb-swatch-sm{width:24px;height:24px}
.pb-swatch-pick{background:conic-gradient(#F0476F,#FFD66B,#8EDCC8,#BFE3FF,#C9B8FF,#F0476F)}
.pb-swatch-pick input{position:absolute;inset:0;opacity:0;cursor:pointer}
.pb-field{display:flex;flex-direction:column;gap:4px;font-size:13px;font-weight:600}
.pb-label{font-size:13px;font-weight:600;margin-bottom:6px}
.pb-range{accent-color:var(--cherry);width:100%}
.pb-input{border:2px solid var(--line);border-radius:12px;padding:8px 10px;font:inherit;font-weight:500;background:#fff;color:var(--plum)}
.pb-input:focus{outline:none;border-color:var(--cherry)}
.pb-paper{background:var(--paper);border-radius:6px;box-shadow:0 12px 26px rgba(58,28,63,.18);transform:rotate(1.5deg)}
.pb-thumb{border-radius:8px;overflow:hidden;background:var(--blush);display:grid;place-items:center;color:#F7A8BC;font-weight:700;border:2px solid #fff;box-shadow:0 2px 6px rgba(58,28,63,.12)}
.pb-tabs{display:flex;gap:4px;background:var(--blush);padding:4px;border-radius:14px}
.pb-tabs button{flex:1;padding:6px 4px;border-radius:10px;font-size:13px;font-weight:600}
.pb-tabs button.is-on{background:#fff;box-shadow:0 1px 4px rgba(58,28,63,.15)}
.pb-selected{display:flex;flex-direction:column;gap:6px;padding:10px;border-radius:14px;background:#FFF6D9;border:2px dashed var(--butter)}
.pb-filter{display:flex;flex-direction:column;gap:3px;font-size:11px;font-weight:600;align-items:center}
.pb-filter img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:10px;border:3px solid transparent}
.pb-filter.is-on img{border-color:var(--cherry)}
.pb-sticker{font-size:26px;aspect-ratio:1;border-radius:12px;background:#fff;border:2px solid var(--line);display:grid;place-items:center;transition:transform .1s}
.pb-sticker:active{transform:scale(.9)}
.pb-noscroll{scrollbar-width:none}.pb-noscroll::-webkit-scrollbar{display:none}
@media (prefers-reduced-motion:reduce){.pb-bulbs.is-live,.pb-pop,.pb-flash{animation:none}.pb-flash{opacity:0}}
`;
