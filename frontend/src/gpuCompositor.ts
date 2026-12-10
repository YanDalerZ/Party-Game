// gpuCompositor.ts — the live preview, rendered entirely on the GPU.
//
// MediaPipe runs its segmentation on THIS canvas's WebGL2 context (we pass the canvas to
// the segmenter), so its masks arrive as WebGL textures we can sample directly.
// Nothing is copied back to the CPU per frame, and there are no per-pixel JavaScript loops.

import type { ScenePlan, Rect } from "./photoboothUtils";

// If cut-outs ever appear vertically flipped against the video on some device, set this to true.
const MASK_FLIP_Y = false;

const VS = `#version 300 es
in vec2 aPos;
void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }`;

// Turns MediaPipe's background confidence into a soft person alpha, with light temporal smoothing.
const MASK_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uCur;
uniform sampler2D uPrev;
uniform float uKeep;
out vec4 o;
void main(){
  ivec2 px = ivec2(gl_FragCoord.xy);
  float bg = texelFetch(uCur, px, 0).r;
  float a = clamp((1.0 - bg - 0.3) / 0.45, 0.0, 1.0);
  a = a * a * (3.0 - 2.0 * a);
  a = mix(a, texelFetch(uPrev, px, 0).r, uKeep);
  o = vec4(a, a, a, 1.0);
}`;

const COMP_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform vec2 uCanvas;
uniform vec3 uBgColor;
uniform int uBgKind;          // 0 color, 1 image, 2 mirrored video (a partner's room)
uniform sampler2D uBgTex;
uniform vec4 uBgRect;
uniform sampler2D uTex0; uniform sampler2D uMask0; uniform vec4 uRect0; uniform int uOn0; uniform int uMasked0;
uniform sampler2D uTex1; uniform sampler2D uMask1; uniform vec4 uRect1; uniform int uOn1; uniform int uMasked1;
uniform int uMaskFlip;
out vec4 o;

bool inside(vec2 l){ return l.x >= 0.0 && l.y >= 0.0 && l.x <= 1.0 && l.y <= 1.0; }

vec4 layer(sampler2D t, sampler2D m, vec4 r, int masked, vec2 p){
  vec2 l = (p - r.xy) / r.zw;
  if (!inside(l)) return vec4(0.0);
  vec2 uv = vec2(1.0 - l.x, l.y);               // selfie mirror
  vec3 c = texture(t, uv).rgb;
  float a = 1.0;
  if (masked == 1) a = texture(m, uMaskFlip == 1 ? vec2(uv.x, 1.0 - uv.y) : uv).r;
  return vec4(c, a);
}

void main(){
  vec2 p = vec2(gl_FragCoord.x / uCanvas.x, 1.0 - gl_FragCoord.y / uCanvas.y);
  vec3 col = uBgColor;
  if (uBgKind != 0) {
    vec2 l = (p - uBgRect.xy) / uBgRect.zw;
    if (inside(l)) col = texture(uBgTex, uBgKind == 2 ? vec2(1.0 - l.x, l.y) : l).rgb;
  }
  if (uOn0 == 1) { vec4 L = layer(uTex0, uMask0, uRect0, uMasked0, p); col = mix(col, L.rgb, L.a); }
  if (uOn1 == 1) { vec4 L = layer(uTex1, uMask1, uRect1, uMasked1, p); col = mix(col, L.rgb, L.a); }
  o = vec4(col, 1.0);
}`;

type MaskSlot = { read: WebGLTexture; write: WebGLTexture; w: number; h: number; ready: boolean };

function hexToRgb(hex: string): [number, number, number] {
    const n = parseInt(hex.replace("#", ""), 16) || 0xffe9ef;
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export class GpuCompositor {
    readonly gl: WebGL2RenderingContext;
    private maskProg: WebGLProgram;
    private compProg: WebGLProgram;
    private vao: WebGLVertexArrayObject;
    private fbo: WebGLFramebuffer;
    private dummy: WebGLTexture;
    private videoTex = new Map<string, WebGLTexture>();
    private masks = new Map<string, MaskSlot>();
    private bgTex: WebGLTexture | null = null;
    private bgSrc: TexImageSource | null = null;
    private uniforms = new Map<string, WebGLUniformLocation | null>();

    static create(canvas: HTMLCanvasElement): GpuCompositor | null {
        const gl = canvas.getContext("webgl2", {
            alpha: false,
            antialias: false,
            depth: false,
            stencil: false,
            premultipliedAlpha: false,
            preserveDrawingBuffer: false,
            powerPreference: "high-performance",
        });
        if (!gl) return null;
        try {
            return new GpuCompositor(gl);
        } catch (e) {
            console.error("WebGL2 compositor failed to start:", e);
            return null;
        }
    }

    private constructor(gl: WebGL2RenderingContext) {
        this.gl = gl;
        this.maskProg = this.program(VS, MASK_FS);
        this.compProg = this.program(VS, COMP_FS);
        this.vao = gl.createVertexArray()!;
        const buf = gl.createBuffer()!;
        gl.bindVertexArray(this.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW); // one big triangle
        for (const prog of [this.maskProg, this.compProg]) {
            const loc = gl.getAttribLocation(prog, "aPos");
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        }
        gl.bindVertexArray(null);
        this.fbo = gl.createFramebuffer()!;
        this.dummy = this.texture();
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    }

    private program(vs: string, fs: string) {
        const gl = this.gl;
        const mk = (type: number, src: string) => {
            const sh = gl.createShader(type)!;
            gl.shaderSource(sh, src);
            gl.compileShader(sh);
            if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || "shader error");
            return sh;
        };
        const p = gl.createProgram()!;
        gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
        gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
        gl.bindAttribLocation(p, 0, "aPos");
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || "link error");
        return p;
    }

    private u(prog: WebGLProgram, name: string) {
        const key = (prog === this.maskProg ? "m:" : "c:") + name;
        if (!this.uniforms.has(key)) this.uniforms.set(key, this.gl.getUniformLocation(prog, name));
        return this.uniforms.get(key)!;
    }

    private texture() {
        const gl = this.gl;
        const t = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return t;
    }

    // MediaPipe shares this context, so we set every piece of state we rely on, every time.
    private begin(prog: WebGLProgram) {
        const gl = this.gl;
        gl.disable(gl.BLEND);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.SCISSOR_TEST);
        gl.disable(gl.CULL_FACE);
        gl.disable(gl.STENCIL_TEST);
        gl.colorMask(true, true, true, true);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        gl.useProgram(prog);
        gl.bindVertexArray(this.vao);
    }

    private end() {
        const gl = this.gl;
        gl.bindVertexArray(null);
        gl.useProgram(null);
        for (let i = 0; i < 5; i++) {
            gl.activeTexture(gl.TEXTURE0 + i);
            gl.bindTexture(gl.TEXTURE_2D, null);
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    private bind(unit: number, tex: WebGLTexture | null | undefined) {
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex ?? this.dummy);
    }

    /** Upload the current video frame (GPU-to-GPU in modern browsers). */
    uploadVideo(key: string, video: TexImageSource) {
        const gl = this.gl;
        let t = this.videoTex.get(key);
        if (!t) {
            t = this.texture();
            this.videoTex.set(key, t);
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        gl.bindTexture(gl.TEXTURE_2D, null);
    }

    setBackgroundImage(img: TexImageSource | null) {
        if (img === this.bgSrc) return;
        this.bgSrc = img;
        if (!img) return;
        if (!this.bgTex) this.bgTex = this.texture();
        this.uploadInto(this.bgTex, img);
    }

    private uploadInto(t: WebGLTexture, src: TexImageSource) {
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
        gl.bindTexture(gl.TEXTURE_2D, null);
    }

    hasMask(key: string) {
        return !!this.masks.get(key)?.ready;
    }

    /** Call inside MediaPipe's callback with mask.getAsWebGLTexture(); the texture is freed right after. */
    updateMask(key: string, mpTex: WebGLTexture, w: number, h: number, smooth = true) {
        const gl = this.gl;
        let slot = this.masks.get(key);
        if (!slot || slot.w !== w || slot.h !== h) {
            const mk = () => {
                const t = this.texture();
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
                return t;
            };
            slot = { read: mk(), write: mk(), w, h, ready: false };
            this.masks.set(key, slot);
        }
        // texelFetch still needs a "complete" texture; NEAREST makes float textures complete everywhere.
        gl.bindTexture(gl.TEXTURE_2D, mpTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

        this.begin(this.maskProg);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, slot.write, 0);
        gl.viewport(0, 0, w, h);
        this.bind(0, mpTex);
        this.bind(1, slot.read);
        gl.uniform1i(this.u(this.maskProg, "uCur"), 0);
        gl.uniform1i(this.u(this.maskProg, "uPrev"), 1);
        gl.uniform1f(this.u(this.maskProg, "uKeep"), smooth && slot.ready ? 0.35 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
        this.end();

        [slot.read, slot.write] = [slot.write, slot.read];
        slot.ready = true;
    }

    /** Reads a live mask back once (used only as a capture fallback). */
    readMask(key: string): HTMLCanvasElement | null {
        const slot = this.masks.get(key);
        if (!slot?.ready) return null;
        const gl = this.gl;
        const px = new Uint8Array(slot.w * slot.h * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, slot.read, 0);
        gl.readPixels(0, 0, slot.w, slot.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        const c = document.createElement("canvas");
        c.width = slot.w;
        c.height = slot.h;
        const ctx = c.getContext("2d")!;
        const img = ctx.createImageData(slot.w, slot.h);
        for (let y = 0; y < slot.h; y++) {
            const srcRow = MASK_FLIP_Y ? slot.h - 1 - y : y;
            for (let x = 0; x < slot.w; x++) {
                const i = (y * slot.w + x) * 4;
                const j = (srcRow * slot.w + x) * 4;
                img.data[i] = img.data[i + 1] = img.data[i + 2] = 255;
                img.data[i + 3] = px[j];
            }
        }
        ctx.putImageData(img, 0, 0);
        return c;
    }

    render(plan: ScenePlan, bgColor: string, W: number, H: number) {
        const gl = this.gl;
        const p = this.compProg;
        const fr = (r: Rect): [number, number, number, number] => [r.x / W, r.y / H, r.w / W, r.h / H];

        this.begin(p);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
        gl.uniform2f(this.u(p, "uCanvas"), gl.drawingBufferWidth, gl.drawingBufferHeight);
        gl.uniform3f(this.u(p, "uBgColor"), ...hexToRgb(bgColor));
        gl.uniform1i(this.u(p, "uMaskFlip"), MASK_FLIP_Y ? 1 : 0);

        let bgKind = 0;
        if (plan.bg.kind === "video" && this.videoTex.has(plan.bg.id)) {
            bgKind = 2;
            this.bind(0, this.videoTex.get(plan.bg.id));
            gl.uniform4f(this.u(p, "uBgRect"), ...fr(plan.bg.rect));
        } else if (plan.bg.kind === "image" && this.bgTex) {
            bgKind = 1;
            this.bind(0, this.bgTex);
            gl.uniform4f(this.u(p, "uBgRect"), ...fr(plan.bg.rect));
        } else this.bind(0, null);
        gl.uniform1i(this.u(p, "uBgKind"), bgKind);
        gl.uniform1i(this.u(p, "uBgTex"), 0);

        for (let i = 0; i < 2; i++) {
            const L = plan.layers[i];
            const tex = L ? this.videoTex.get(L.id) : undefined;
            const mask = L ? this.masks.get(L.id) : undefined;
            const isRoomOwner = !!L && plan.bg.kind === "video" && plan.bg.id === L.id;
            // A room owner without a mask yet would just cover their own room; skip until the mask arrives.
            const on = !!L && !!tex && !(isRoomOwner && !mask?.ready);
            this.bind(1 + i * 2, tex);
            this.bind(2 + i * 2, mask?.ready ? mask.read : null);
            gl.uniform1i(this.u(p, `uTex${i}`), 1 + i * 2);
            gl.uniform1i(this.u(p, `uMask${i}`), 2 + i * 2);
            gl.uniform1i(this.u(p, `uOn${i}`), on ? 1 : 0);
            gl.uniform1i(this.u(p, `uMasked${i}`), mask?.ready ? 1 : 0);
            gl.uniform4f(this.u(p, `uRect${i}`), ...(L ? fr(L.rect) : ([0, 0, 1, 1] as [number, number, number, number])));
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.end();
    }

    dispose() {
        const gl = this.gl;
        this.videoTex.forEach((t) => gl.deleteTexture(t));
        this.masks.forEach((m) => {
            gl.deleteTexture(m.read);
            gl.deleteTexture(m.write);
        });
        if (this.bgTex) gl.deleteTexture(this.bgTex);
        gl.deleteTexture(this.dummy);
        gl.deleteFramebuffer(this.fbo);
        gl.deleteProgram(this.maskProg);
        gl.deleteProgram(this.compProg);
    }
}