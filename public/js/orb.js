// orb.js — Orbe nebuloso estilo Siri, dibujado con WebGL.
// Ruido fractal (fbm) animado que reacciona al nivel de audio y cambia de
// paleta según el estado: 'idle' (reposo), 'listening' (te escucha),
// 'speaking' (Enith habla), 'connecting'.

const VERT = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`;

const FRAG = `
precision highp float;
uniform vec2  uRes;
uniform float uTime;
uniform float uLevel;      // 0..1 nivel de audio (suavizado)
uniform vec3  uColA;       // colores de paleta segun estado
uniform vec3  uColB;
uniform vec3  uColC;
uniform float uActive;     // 0..1 cuanto "vive" el orbe (estado)

// hash + ruido de valor
float hash(vec2 p){
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p){
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f*f*(3.0-2.0*f);
  float a = hash(i);
  float b = hash(i + vec2(1.0,0.0));
  float c = hash(i + vec2(0.0,1.0));
  float d = hash(i + vec2(1.0,1.0));
  return mix(mix(a,b,u.x), mix(c,d,u.x), u.y);
}
// fractal brownian motion
float fbm(vec2 p){
  float v = 0.0;
  float amp = 0.5;
  for(int i=0;i<6;i++){
    v += amp * noise(p);
    p *= 2.02;
    amp *= 0.5;
  }
  return v;
}

void main(){
  vec2 uv = (gl_FragCoord.xy - 0.5*uRes) / min(uRes.x, uRes.y);
  float t = uTime * 0.20;
  float r = length(uv);
  float ang = atan(uv.y, uv.x);

  // radio base del orbe, con respiracion y reaccion al audio
  // (mantenido pequeño para que TODA la onda quepa en el lienzo sin cortarse)
  float breathe = 0.012 * sin(uTime * 1.2);
  float pulse   = uLevel * 0.07;
  float base    = 0.25 + breathe + pulse * uActive;

  // distorsion nubosa del borde con fbm en coords polares
  vec2 np = vec2(cos(ang), sin(ang)) * (1.4 + uLevel*1.2);
  float n = fbm(np * 2.0 + vec2(t*1.3, -t));
  float n2 = fbm(uv * 3.2 + vec2(-t*0.7, t*1.1) + n);
  float edge = base + (n - 0.5) * (0.05 + uLevel*0.08) + (n2-0.5)*0.03;

  // cuerpo del orbe (mascara suave)
  float body = smoothstep(edge, edge - 0.16, r);

  // textura interna nubosa, en movimiento
  float clouds = fbm(uv * 3.0 + vec2(t, -t*0.6) + n2*1.5);
  clouds = pow(clouds, 1.4);

  // mezcla de colores segun nube y radio
  vec3 col = mix(uColA, uColB, clouds);
  col = mix(col, uColC, smoothstep(0.0, base, r) * 0.6);

  // brillo central (nucleo)
  float core = smoothstep(base*0.7, 0.0, r);
  col += uColC * core * (0.35 + uLevel*0.6);

  // halo / glow exterior
  float glow = smoothstep(edge + 0.14, edge, r) * (1.0 - body);
  vec3 glowCol = mix(uColA, uColC, 0.5) * glow * (0.45 + uLevel*0.5);

  // destellos finos animados (sensacion etérea)
  float spark = pow(fbm(uv*8.0 + t*2.0), 6.0) * body * uActive;
  col += vec3(spark) * 0.6;

  vec3 finalCol = col * body + glowCol;
  float alpha = clamp(body + glow*0.7, 0.0, 1.0);

  // vignette radial: difumina a transparente ANTES del borde del lienzo
  // (el borde recto está a r=0.5; cerramos en 0.49 para que nunca se corte).
  float vign = smoothstep(0.49, 0.37, r);

  gl_FragColor = vec4(finalCol, alpha * vign);
}
`;

// Paletas por estado (RGB 0..1)
const PALETTES = {
  idle:       { a: [0.10, 0.22, 0.45], b: [0.20, 0.45, 0.75], c: [0.45, 0.75, 0.98], active: 0.55 },
  connecting: { a: [0.25, 0.20, 0.45], b: [0.40, 0.35, 0.70], c: [0.65, 0.60, 0.95], active: 0.7 },
  listening:  { a: [0.05, 0.40, 0.45], b: [0.10, 0.70, 0.70], c: [0.40, 0.95, 0.90], active: 0.95 },
  speaking:   { a: [0.35, 0.12, 0.55], b: [0.65, 0.20, 0.80], c: [0.95, 0.45, 0.95], active: 1.0 },
  error:      { a: [0.45, 0.10, 0.12], b: [0.75, 0.20, 0.22], c: [0.98, 0.45, 0.40], active: 0.6 },
};

export class Orb {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl', { premultipliedAlpha: false, alpha: true, antialias: true });
    if (!gl) throw new Error('WebGL no disponible en este navegador.');
    this.gl = gl;

    this.program = this._buildProgram(VERT, FRAG);
    gl.useProgram(this.program);

    // quad de pantalla completa
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(this.program, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.u = {
      res:    gl.getUniformLocation(this.program, 'uRes'),
      time:   gl.getUniformLocation(this.program, 'uTime'),
      level:  gl.getUniformLocation(this.program, 'uLevel'),
      colA:   gl.getUniformLocation(this.program, 'uColA'),
      colB:   gl.getUniformLocation(this.program, 'uColB'),
      colC:   gl.getUniformLocation(this.program, 'uColC'),
      active: gl.getUniformLocation(this.program, 'uActive'),
    };

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    this.state = 'idle';
    this.targetPalette = PALETTES.idle;
    this.curPalette = this._clonePalette(PALETTES.idle);
    this.level = 0;
    this.displayLevel = 0;
    this.start = null;

    this._resize();
    window.addEventListener('resize', () => this._resize());
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  setState(state) {
    if (!PALETTES[state]) return;
    this.state = state;
    this.targetPalette = PALETTES[state];
  }

  // nivel de audio 0..1 (lo llama el motor de audio)
  setLevel(v) {
    this.level = Math.max(0, Math.min(1, v));
  }

  _clonePalette(p) {
    return { a: [...p.a], b: [...p.b], c: [...p.c], active: p.active };
  }

  _resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    this.canvas.width = Math.max(1, Math.floor(w * dpr));
    this.canvas.height = Math.max(1, Math.floor(h * dpr));
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  _loop(ts) {
    if (this.start === null) this.start = ts;
    const t = (ts - this.start) / 1000;
    const gl = this.gl;

    // suavizado de nivel (ataque rápido, caída lenta)
    const target = this.level;
    if (target > this.displayLevel) this.displayLevel += (target - this.displayLevel) * 0.5;
    else this.displayLevel += (target - this.displayLevel) * 0.08;

    // transición suave de paleta
    const lerp = (a, b, k) => a + (b - a) * k;
    const k = 0.05;
    for (let i = 0; i < 3; i++) {
      this.curPalette.a[i] = lerp(this.curPalette.a[i], this.targetPalette.a[i], k);
      this.curPalette.b[i] = lerp(this.curPalette.b[i], this.targetPalette.b[i], k);
      this.curPalette.c[i] = lerp(this.curPalette.c[i], this.targetPalette.c[i], k);
    }
    this.curPalette.active = lerp(this.curPalette.active, this.targetPalette.active, k);

    gl.uniform2f(this.u.res, this.canvas.width, this.canvas.height);
    gl.uniform1f(this.u.time, t);
    gl.uniform1f(this.u.level, this.displayLevel);
    gl.uniform3fv(this.u.colA, this.curPalette.a);
    gl.uniform3fv(this.u.colB, this.curPalette.b);
    gl.uniform3fv(this.u.colC, this.curPalette.c);
    gl.uniform1f(this.u.active, this.curPalette.active);

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    requestAnimationFrame(this._loop);
  }

  _buildProgram(vsrc, fsrc) {
    const gl = this.gl;
    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        throw new Error('Shader: ' + gl.getShaderInfoLog(s));
      }
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vsrc));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error('Programa: ' + gl.getProgramInfoLog(p));
    }
    return p;
  }
}
