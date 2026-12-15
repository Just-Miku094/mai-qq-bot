// 只向 GPU 传投影坐标、深度和颜色。文字、命中测试与无 WebGL 的回退共用原画布。
const ST6_GL_VERTEX = `#version 300 es
layout(location=0) in vec4 star;
layout(location=1) in vec4 color;
out vec4 tint;
out float coc;
void main(){
  gl_Position=vec4(star.xy,0.,1.);
  gl_PointSize=star.z;
  coc=star.w;
  tint=color;
}`;

const ST6_GL_LIGHT = `#version 300 es
precision highp float;
in vec4 tint;
in float coc;
out vec4 frag;
void main(){
  float r=length(gl_PointCoord-.5)*2.;
  float haze=exp(-5.*r*r);
  float disc=1.-smoothstep(.55,.72,r);
  float rim=exp(-180.*(r-.61)*(r-.61));
  float light=mix(haze,disc*.42+rim*.23,coc)*tint.a;
  frag=vec4(tint.rgb*light,light);
}`;

const ST6_GL_SCREEN = `#version 300 es
out vec2 uv;
void main(){
  uv=vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position=vec4(uv*2.-1.,0.,1.);
}`;

const ST6_GL_BLUR = `#version 300 es
precision highp float;
uniform sampler2D source;
uniform vec2 stepUV;
in vec2 uv;
out vec4 frag;
void main(){
  vec4 c=texture(source,uv)*.227027;
  c+=(texture(source,uv+stepUV*1.384615)+texture(source,uv-stepUV*1.384615))*.316216;
  c+=(texture(source,uv+stepUV*3.230769)+texture(source,uv-stepUV*3.230769))*.070270;
  frag=c;
}`;

function st6CreateBloom(canvas) {
  if (!canvas.parentElement || typeof window === 'undefined' || !window.WebGL2RenderingContext) return null;
  const layer = document.createElement('canvas');
  layer.className = 'st6-bloom';
  layer.setAttribute('aria-hidden', 'true');
  const release = [];
  let gl;
  let dead = false;
  function destroy() {
    if (dead) return;
    dead = true;
    layer.remove();
    layer.removeEventListener('webglcontextlost', destroy);
    for (const dispose of release.reverse()) dispose();
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }
  function resource(type) {
    const value = gl['create' + type]();
    if (!value) throw new Error(type);
    release.push(() => gl['delete' + type](value));
    return value;
  }
  function program(vertex, fragment) {
    const p = resource('Program');
    for (const [type, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      gl.attachShader(p, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }
  try {
    gl = layer.getContext('webgl2', { alpha: true, depth: false, antialias: false, premultipliedAlpha: true });
    if (!gl) return null;
    const light = program(ST6_GL_VERTEX, ST6_GL_LIGHT);
    const blur = program(ST6_GL_SCREEN, ST6_GL_BLUR);
    const step = gl.getUniformLocation(blur, 'stepUV');
    const targets = [0, 1].map(() => {
      const texture = resource('Texture');
      const fbo = resource('Framebuffer');
      gl.bindTexture(gl.TEXTURE_2D, texture);
      for (const key of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, key, gl.LINEAR);
      for (const key of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, key, gl.CLAMP_TO_EDGE);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      return { texture, fbo };
    });
    gl.bindBuffer(gl.ARRAY_BUFFER, resource('Buffer'));
    for (const i of [0, 1]) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 32, i * 16);
    }
    let data = new Float32Array(0);
    let w = 0;
    let h = 0;
    function draw(nodes, width, height, focus, time) {
      if (dead) return;
      const scale = Math.min(0.65, 800 / Math.max(width, height));
      if (w !== Math.ceil(width * scale) || h !== Math.ceil(height * scale)) {
        w = layer.width = Math.ceil(width * scale);
        h = layer.height = Math.ceil(height * scale);
        gl.viewport(0, 0, w, h);
        for (const { fbo, texture } of targets) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return destroy();
        }
      }
      if (data.length < nodes.length * 8) data = new Float32Array(nodes.length * 8);
      let k = 0;
      for (const n of nodes) {
        const p = n.p2;
        if (!p.visible) continue;
        const defocus = Math.min(1, Math.abs(p.z - focus) * 1.3);
        data[k++] = 2 * p.sx / width - 1;
        data[k++] = 1 - 2 * p.sy / height;
        data[k++] = Math.min(150, (n.r * p.scale * 6 + 9 + defocus * 35) * scale);
        data[k++] = defocus;
        for (const c of n.rgb) data[k++] = c / 255;
        data[k++] = n.dimFactor * ((n.kind === 2 ? 0.08 : 0.27) + 0.6 * Math.exp(-4 * Math.max(0, time - n.hit)));
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, targets[0].fbo);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(light);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.POINTS, 0, k / 8);
      gl.disable(gl.BLEND);
      gl.useProgram(blur);
      for (const i of [0, 1]) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, i ? null : targets[1].fbo);
        gl.bindTexture(gl.TEXTURE_2D, targets[i].texture);
        gl.uniform2f(step, i ? 0 : 1.4 / w, i ? 1.4 / h : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    }
    layer.addEventListener('webglcontextlost', destroy);
    canvas.after(layer);
    return { draw, destroy };
  } catch {
    destroy();
    return null;
  }
}

export { st6CreateBloom };
