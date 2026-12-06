// MeesaTexture - dependency-free 3D depth viewer for seamless PBR textures.
//
// Mounts a displaced, normal-mapped plane using the albedo, normal, height and
// curvature maps from a texture bundle. The API is:
//
//   const handle = window.MeesaTexture.mountTextureViewer(container, {
//     albedo, normal, height, curvature, repeat, heightScale, autoRotate
//   });
//   handle.setRepeat(2); handle.setHeight(0.2); handle.setAutoRotate(false);
//   handle.destroy();
//
// The gallery inlines this file into the generated page.

(function () {
  if (window.MeesaTexture) return;

  var VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec2 aUv;
uniform mat4 uView;
uniform mat4 uProj;
uniform sampler2D uHeight;
uniform float uRepeat;
uniform float uHeightScale;
out vec2 vUv;
void main() {
  vUv = aUv * uRepeat;
  float h = texture(uHeight, vUv).r;
  vec3 p = aPosition;
  p.z += h * uHeightScale;
  gl_Position = uProj * uView * vec4(p, 1.0);
}`;

  var FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uAlbedo;
uniform sampler2D uNormal;
uniform sampler2D uCurvature;
uniform vec3 uLightDir;
uniform vec3 uCamera;
out vec4 outColor;
void main() {
  vec3 base = texture(uAlbedo, vUv).rgb;
  vec3 n = texture(uNormal, vUv).rgb * 2.0 - 1.0;
  if (length(n) < 0.1) n = vec3(0.0, 0.0, 1.0);
  vec3 N = normalize(vec3(n.xy, max(n.z, 0.15)));
  vec3 L = normalize(uLightDir);
  vec3 V = normalize(uCamera);
  vec3 H = normalize(L + V);
  float diff = max(dot(N, L), 0.0);
  float curv = texture(uCurvature, vUv).r;
  float shininess = mix(4.0, 48.0, 1.0 - curv);
  float spec = pow(max(dot(N, H), 0.0), shininess) * 0.35;
  float rim = pow(1.0 - max(dot(N, V), 0.0), 2.0) * 0.06;
  vec3 color = base * (0.38 + 0.78 * diff) + vec3(spec + rim);
  outColor = vec4(pow(max(color, 0.0), vec3(1.0 / 2.2)), 1.0);
}`;

  function perspective(fovy, aspect, near, far) {
    var f = 1 / Math.tan(fovy / 2);
    var nf = 1 / (near - far);
    var m = new Float32Array(16);
    m[0] = f / aspect;
    m[5] = f;
    m[10] = (far + near) * nf;
    m[11] = -1;
    m[14] = 2 * far * near * nf;
    return m;
  }

  function lookAt(eye, target, up) {
    var zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
    var zl = Math.hypot(zx, zy, zz) || 1;
    zx /= zl; zy /= zl; zz /= zl;
    var xx = up[1] * zz - up[2] * zy;
    var xy = up[2] * zx - up[0] * zz;
    var xz = up[0] * zy - up[1] * zx;
    var xl = Math.hypot(xx, xy, xz) || 1;
    xx /= xl; xy /= xl; xz /= xl;
    var yx = zy * xz - zz * xy;
    var yy = zz * xx - zx * xz;
    var yz = zx * xy - zy * xx;
    return new Float32Array([
      xx, yx, zx, 0,
      xy, yy, zy, 0,
      xz, yz, zz, 0,
      -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
      -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
      -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
      1,
    ]);
  }

  function compile(gl, type, source) {
    var shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      var log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error("Texture shader compile failed: " + log);
    }
    return shader;
  }

  function createProgram(gl) {
    var vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    var fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    var program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      var log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error("Texture shader link failed: " + log);
    }
    return program;
  }

  function loadImage(url) {
    if (!url) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var image = new Image();
      image.decoding = "async";
      image.onload = function () { resolve(image); };
      image.onerror = function () { resolve(null); };
      image.src = url;
    });
  }

  function solidTexture(gl, rgba) {
    var texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    return texture;
  }

  function imageTexture(gl, image, srgb) {
    var texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      image,
    );
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    return texture;
  }

  function buildGrid(segments) {
    var count = (segments + 1) * (segments + 1);
    var positions = new Float32Array(count * 3);
    var uvs = new Float32Array(count * 2);
    var indices = new Uint16Array(segments * segments * 6);
    var p = 0;
    var u = 0;
    for (var y = 0; y <= segments; y += 1) {
      var v = y / segments;
      for (var x = 0; x <= segments; x += 1) {
        var t = x / segments;
        positions[p++] = t * 2 - 1;
        positions[p++] = v * 2 - 1;
        positions[p++] = 0;
        uvs[u++] = t;
        uvs[u++] = v;
      }
    }
    var i = 0;
    for (var row = 0; row < segments; row += 1) {
      for (var col = 0; col < segments; col += 1) {
        var a = row * (segments + 1) + col;
        var b = a + 1;
        var c = a + segments + 1;
        var d = c + 1;
        indices[i++] = a;
        indices[i++] = b;
        indices[i++] = c;
        indices[i++] = b;
        indices[i++] = d;
        indices[i++] = c;
      }
    }
    return { positions: positions, uvs: uvs, indices: indices };
  }

  function mountTextureViewer(container, options) {
    if (!container) throw new Error("Texture viewer needs a container.");
    options = options || {};
    if (!options.albedo) throw new Error("Texture viewer needs an albedo image.");

    var canvas = document.createElement("canvas");
    canvas.className = "texture-depth-canvas";
    canvas.setAttribute("aria-label", "3D depth texture preview");
    container.appendChild(canvas);

    var status = document.createElement("p");
    status.className = "texture-depth-status";
    status.textContent = "Loading 3D depth...";
    container.appendChild(status);

    var gl = canvas.getContext("webgl2", { antialias: true, alpha: true });
    if (!gl) {
      status.textContent = "This browser does not support WebGL2.";
      return { destroy: function () { canvas.remove(); status.remove(); } };
    }

    var state = {
      yaw: 0.3,
      pitch: 0.35,
      zoom: 1,
      yawDir: 1,
      autoRotate: options.autoRotate !== false,
      repeat: Math.max(1, Math.min(8, Number(options.repeat) || 2)),
      heightScale: Number.isFinite(Number(options.heightScale)) ? Number(options.heightScale) : 0.18,
      dpr: Math.min(2, window.devicePixelRatio || 1),
    };
    var destroyed = false;
    var raf = 0;
    var lastTime = 0;
    var dragging = false;
    var lastX = 0;
    var lastY = 0;
    var program = null;
    var vao = null;
    var buffers = null;
    var textures = null;
    var uniforms = null;
    var observer = null;

    function resize() {
      var width = Math.max(1, Math.round(container.clientWidth * state.dpr));
      var height = Math.max(1, Math.round(container.clientHeight * state.dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      canvas.style.width = "100%";
      canvas.style.height = "100%";
      requestFrame();
    }

    function requestFrame() {
      if (raf || destroyed) return;
      raf = window.requestAnimationFrame(draw);
    }

    function camera() {
      var distance = 3.1 * state.zoom;
      var cp = Math.cos(state.pitch);
      return [
        distance * Math.sin(state.yaw) * cp,
        distance * Math.sin(state.pitch),
        distance * Math.cos(state.yaw) * cp,
      ];
    }

    function draw(now) {
      raf = 0;
      if (destroyed) return;
      var dt = lastTime ? Math.min(0.1, (now - lastTime) / 1000) : 0;
      lastTime = now;
      if (state.autoRotate && !dragging) {
        state.yaw += dt * 0.2 * state.yawDir;
        // Oscillate around the front instead of orbiting through the edge-on
        // pose, which hides the texture several times per rotation.
        if (state.yaw > 0.6) state.yawDir = -1;
        else if (state.yaw < -0.6) state.yawDir = 1;
      }
      resizeIfNeeded();
      var width = canvas.width;
      var height = canvas.height;
      var aspect = width / Math.max(1, height);
      var eye = camera();
      gl.viewport(0, 0, width, height);
      gl.clearColor(0.015, 0.025, 0.04, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      if (!program || !textures) {
        if (state.autoRotate || dragging) requestFrame();
        return;
      }
      gl.useProgram(program);
      gl.uniformMatrix4fv(uniforms.view, false, lookAt(eye, [0, 0, 0], [0, 1, 0]));
      gl.uniformMatrix4fv(uniforms.proj, false, perspective(Math.PI / 4, aspect, 0.01, 30));
      gl.uniform1f(uniforms.repeat, state.repeat);
      gl.uniform1f(uniforms.heightScale, state.heightScale);
      gl.uniform3f(uniforms.lightDir, -0.45, 0.7, 1.0);
      gl.uniform3f(uniforms.camera, eye[0], eye[1], eye[2]);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textures.albedo);
      gl.uniform1i(uniforms.albedo, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, textures.normal);
      gl.uniform1i(uniforms.normal, 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, textures.height);
      gl.uniform1i(uniforms.height, 2);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, textures.curvature);
      gl.uniform1i(uniforms.curvature, 3);
      gl.bindVertexArray(vao);
      gl.drawElements(gl.TRIANGLES, buffers.count, gl.UNSIGNED_SHORT, 0);
      gl.bindVertexArray(null);
      if (state.autoRotate || dragging) requestFrame();
    }

    var lastWidth = 0;
    var lastHeight = 0;
    function resizeIfNeeded() {
      var width = Math.max(1, Math.round(container.clientWidth * state.dpr));
      var height = Math.max(1, Math.round(container.clientHeight * state.dpr));
      if (width === lastWidth && height === lastHeight) return;
      lastWidth = width;
      lastHeight = height;
      canvas.width = width;
      canvas.height = height;
      canvas.style.width = "100%";
      canvas.style.height = "100%";
    }

    Promise.all([
      loadImage(options.albedo),
      loadImage(options.normal),
      loadImage(options.height),
      loadImage(options.curvature),
    ]).then(function (images) {
      if (destroyed) return;
      if (!images[0]) {
        status.textContent = "The albedo map could not be loaded.";
        return;
      }
      program = createProgram(gl);
      uniforms = {
        view: gl.getUniformLocation(program, "uView"),
        proj: gl.getUniformLocation(program, "uProj"),
        repeat: gl.getUniformLocation(program, "uRepeat"),
        heightScale: gl.getUniformLocation(program, "uHeightScale"),
        lightDir: gl.getUniformLocation(program, "uLightDir"),
        camera: gl.getUniformLocation(program, "uCamera"),
        albedo: gl.getUniformLocation(program, "uAlbedo"),
        normal: gl.getUniformLocation(program, "uNormal"),
        height: gl.getUniformLocation(program, "uHeight"),
        curvature: gl.getUniformLocation(program, "uCurvature"),
      };
      textures = {
        albedo: imageTexture(gl, images[0], true),
        normal: images[1] ? imageTexture(gl, images[1], false) : solidTexture(gl, [128, 128, 255, 255]),
        height: images[2] ? imageTexture(gl, images[2], false) : solidTexture(gl, [0, 0, 0, 255]),
        curvature: images[3] ? imageTexture(gl, images[3], false) : solidTexture(gl, [128, 128, 128, 255]),
      };
      var grid = buildGrid(192);
      vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      var positionBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, grid.positions, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      var uvBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, grid.uvs, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
      var indexBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, grid.indices, gl.STATIC_DRAW);
      gl.bindVertexArray(null);
      buffers = { count: grid.indices.length, positionBuffer: positionBuffer, uvBuffer: uvBuffer, indexBuffer: indexBuffer };
      status.remove();
      resize();
      requestFrame();
    }).catch(function (error) {
      status.textContent = "3D depth failed: " + (error && error.message ? error.message : String(error));
    });

    canvas.addEventListener("pointerdown", function (event) {
      if (event.button !== 0) return;
      dragging = true;
      lastX = event.clientX;
      lastY = event.clientY;
      canvas.setPointerCapture && canvas.setPointerCapture(event.pointerId);
      requestFrame();
    });
    canvas.addEventListener("pointermove", function (event) {
      if (!dragging) return;
      state.yaw -= (event.clientX - lastX) * 0.008;
      state.pitch = Math.max(-1.25, Math.min(1.25, state.pitch + (event.clientY - lastY) * 0.008));
      lastX = event.clientX;
      lastY = event.clientY;
      requestFrame();
    });
    function endDrag() {
      dragging = false;
      if (state.yaw > 0.6) state.yawDir = -1;
      else if (state.yaw < -0.6) state.yawDir = 1;
      requestFrame();
    }
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
    canvas.addEventListener("wheel", function (event) {
      event.preventDefault();
      state.zoom = Math.max(0.45, Math.min(3, state.zoom * Math.exp(event.deltaY * 0.001)));
      requestFrame();
    }, { passive: false });

    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(resize);
      observer.observe(container);
    } else {
      window.addEventListener("resize", resize);
    }
    resize();

    return {
      setRepeat: function (value) {
        state.repeat = Math.max(1, Math.min(8, Number(value) || 1));
        requestFrame();
      },
      setHeight: function (value) {
        state.heightScale = Math.max(0, Math.min(0.6, Number(value) || 0));
        requestFrame();
      },
      setAutoRotate: function (value) {
        state.autoRotate = Boolean(value);
        requestFrame();
      },
      reset: function () {
        state.yaw = 0.3;
        state.pitch = 0.35;
        state.zoom = 1;
        state.yawDir = 1;
        requestFrame();
      },
      destroy: function () {
        destroyed = true;
        if (raf) window.cancelAnimationFrame(raf);
        if (observer) observer.disconnect();
        else window.removeEventListener("resize", resize);
        if (program) gl.deleteProgram(program);
        if (textures) {
          Object.keys(textures).forEach(function (key) { gl.deleteTexture(textures[key]); });
        }
        if (buffers) {
          gl.deleteBuffer(buffers.positionBuffer);
          gl.deleteBuffer(buffers.uvBuffer);
          gl.deleteBuffer(buffers.indexBuffer);
        }
        if (vao) gl.deleteVertexArray(vao);
        canvas.remove();
        status.remove();
      },
    };
  }

  window.MeesaTexture = { mountTextureViewer: mountTextureViewer };
})();
