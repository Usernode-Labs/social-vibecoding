/**
 * The website's grass at the foot of the page about private communities
 * (/communities), inside HomeFooter's `hill` slot. onhomeroom.com ends on a
 * full-width grass hill that ripples around the pointer; this draws the same
 * picture in the same shape, with the four people sitting on it, and ripples
 * it the same way on a fine pointer over a wide window (unless the device
 * asked for less motion, or there is no WebGL). Otherwise the still picture
 * stands alone. The page is mounted only at its address, never prerendered,
 * so the WebGL context starts in an effect.
 */
import { useEffect, useRef, useState } from 'react';

import { reducedMotion } from '../../lib/reduced-motion';

export const GRASS_SRC = '/brand/site/grass-hill.webp';

const STRENGTH = 0.03;
const SPEED = 0.14;
const MAX_TRAIL = 16;
const TRAIL_STEP_MS = 60;
const TRAIL_LIFE = 3;

const VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAG = `
precision mediump float;
uniform sampler2D u_image;
uniform float u_time;
uniform float u_speed;
uniform float u_strength;
uniform vec2 u_mouse;
uniform float u_has_mouse;
uniform vec3 u_trail[${MAX_TRAIL}];
uniform int u_trail_count;
varying vec2 v_uv;
void main() {
  vec2 uv = v_uv;
  float t = u_time;
  if (u_has_mouse > 0.5) {
    vec2 diff = uv - u_mouse;
    float d = length(diff);
    uv += normalize(diff + vec2(1e-5)) * sin(32.0 * d - t * 8.0 * u_speed) * 0.04 * u_strength * exp(-d * 12.0) * 2.0;
  }
  for (int i = 0; i < ${MAX_TRAIL}; i++) {
    if (i >= u_trail_count) break;
    vec3 w = u_trail[i];
    vec2 diff = uv - w.xy;
    float d = length(diff);
    float amp = exp(-d * 16.0) * exp(-(t - w.z) * 1.2);
    uv += normalize(diff + vec2(1e-5)) * sin(32.0 * d - t * 8.0 * u_speed) * 0.04 * u_strength * amp * 2.0;
  }
  uv = clamp(uv, 0.0, 1.0);
  gl_FragColor = texture2D(u_image, uv);
}
`;

type TrailPoint = { x: number; y: number; t: number };

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function GuestGrass() {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [live, setLive] = useState(false);

  useEffect(() => {
    const box = boxRef.current;
    const canvas = canvasRef.current;
    if (!box || !canvas) return undefined;
    if (!window.matchMedia('(min-width: 810px) and (hover: hover) and (pointer: fine)').matches) return undefined;
    if (reducedMotion()) return undefined;
    const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false }) as WebGLRenderingContext | null;
    if (!gl) return undefined;

    const vs = compile(gl, gl.VERTEX_SHADER, VERT);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    const program = gl.createProgram();
    if (!vs || !fs || !program) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (program) gl.deleteProgram(program);
      return undefined;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return undefined;
    }
    gl.useProgram(program);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(program, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    gl.uniform1i(gl.getUniformLocation(program, 'u_image'), 0);
    gl.uniform1f(gl.getUniformLocation(program, 'u_speed'), SPEED);
    gl.uniform1f(gl.getUniformLocation(program, 'u_strength'), STRENGTH);
    const timeLoc = gl.getUniformLocation(program, 'u_time');
    const mouseLoc = gl.getUniformLocation(program, 'u_mouse');
    const hasMouseLoc = gl.getUniformLocation(program, 'u_has_mouse');
    const trailLoc = gl.getUniformLocation(program, 'u_trail');
    const trailCountLoc = gl.getUniformLocation(program, 'u_trail_count');

    let disposed = false;
    let started = false;
    let raf = 0;
    let pointerIn = false;
    let mouse = { x: 0.5, y: 0.5 };
    let lastTrailAt = 0;
    let trail: TrailPoint[] = [];
    const trailData = new Float32Array(MAX_TRAIL * 3);
    const start = performance.now() / 1000;

    const resize = () => {
      const rect = box.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
    };

    const draw = (now: number) => {
      const t = now / 1000 - start;
      trail = trail.filter((p) => t - p.t < TRAIL_LIFE);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(timeLoc, t);
      gl.uniform2f(mouseLoc, mouse.x, mouse.y);
      gl.uniform1f(hasMouseLoc, pointerIn ? 1 : 0);
      for (let i = 0; i < trail.length; i += 1) {
        trailData[i * 3] = trail[i].x;
        trailData[i * 3 + 1] = trail[i].y;
        trailData[i * 3 + 2] = trail[i].t;
      }
      gl.uniform3fv(trailLoc, trailData);
      gl.uniform1i(trailCountLoc, trail.length);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    const loop = (now: number) => {
      raf = 0;
      if (disposed) return;
      draw(now);
      const t = now / 1000 - start;
      const alive = trail.some((p) => t - p.t < TRAIL_LIFE);
      if (pointerIn || alive) {
        raf = requestAnimationFrame(loop);
      } else {
        draw(now);
      }
    };
    const wake = () => {
      if (!raf && started && !disposed) raf = requestAnimationFrame(loop);
    };

    const uvOf = (e: PointerEvent) => {
      const rect = box.getBoundingClientRect();
      return {
        x: (e.clientX - rect.left) / Math.max(1, rect.width),
        y: 1 - (e.clientY - rect.top) / Math.max(1, rect.height),
      };
    };
    const onMove = (e: PointerEvent) => {
      const p = uvOf(e);
      mouse = p;
      pointerIn = true;
      const now = performance.now();
      if (now - lastTrailAt >= TRAIL_STEP_MS) {
        lastTrailAt = now;
        const t = now / 1000 - start;
        trail.push({ x: p.x, y: p.y, t });
        if (trail.length > MAX_TRAIL) trail.shift();
      }
      wake();
    };
    const onLeave = () => {
      pointerIn = false;
      wake();
    };
    box.addEventListener('pointermove', onMove);
    box.addEventListener('pointerleave', onLeave);

    const observer = new ResizeObserver(resize);
    observer.observe(box);
    resize();

    const img = new Image();
    img.onload = () => {
      if (disposed) return;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      started = true;
      draw(performance.now());
      setLive(true);
      wake();
    };
    img.src = GRASS_SRC;

    return () => {
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      observer.disconnect();
      box.removeEventListener('pointermove', onMove);
      box.removeEventListener('pointerleave', onLeave);
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    };
  }, []);

  return (
    <div ref={boxRef} className="gc-grass" data-guest-groups-grass="" aria-hidden="true" data-live={live ? '' : undefined}>
      <img className="gc-grass-pic" src={GRASS_SRC} alt="" width="2048" height="1070" loading="lazy" draggable={false} />
      <canvas ref={canvasRef} className="gc-grass-ripple" />
      <img className="gc-grass-people" src="/brand/landing-people.webp" alt="" width="572" height="410" loading="lazy" />
    </div>
  );
}
