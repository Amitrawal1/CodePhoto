"use strict";

// ---------- Settings you can change ----------
const BRIGHTNESS = 1.3;            // brightness of the photo: 1 = normal, bigger = brighter
const CODE_COLOR = [200, 200, 200]; // white code
const BACKGROUND = [8, 10, 16];
const WAIT_TIME = 0.07;            // part of the animation that shows only code
const FLY_TIME = 0.15;             // part of the building time each character spends flying
const HOLD_SECONDS = 3;            // how long the video shows the finished photo

// Size of one character in the 4K picture
const CELL_W = 16;
const CELL_H = 32;
// Pictures every visitor sees in the gallery. To change them, replace the files in "samples".
const SAMPLES = [
  { name: "sunset", file: "samples/sunset.jpg", width: 1920, height: 1080 },
  { name: "rose", file: "samples/rose.jpg", width: 1080, height: 1920 },
  { name: "planet", file: "samples/planet.jpg", width: 1920, height: 1080 },
];
const PHOTO_CHARS = " .,:;-=+*<>/(){}[]?$&#%@";

// ---------- Characters ----------

// Draw all keyboard characters into one image (16 per row) for the graphics card
function makeGlyphs() {
  const w = CELL_W * 2, h = CELL_H * 2;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 512;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const family = "Menlo, Consolas, 'DejaVu Sans Mono', 'Courier New', monospace";
  ctx.font = `100px ${family}`;
  ctx.font = `${(100 * w) / ctx.measureText("M").width}px ${family}`;
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "middle";

  const ink = {};
  for (let code = 32; code < 127; code++) {
    const x = ((code - 32) % 16) * w, y = Math.floor((code - 32) / 16) * h;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.fillText(String.fromCharCode(code), x, y + h / 2);
    ctx.restore();
    const pixels = ctx.getImageData(x, y, w, h).data;
    let sum = 0;
    for (let i = 3; i < pixels.length; i += 4) sum += pixels[i];
    ink[code - 32] = sum;
  }

  // For every brightness 0..255, find the character that fills its cell the right amount
  const choices = [...PHOTO_CHARS].map((char) => char.charCodeAt(0) - 32);
  const most = Math.max(...choices.map((number) => ink[number]));
  const forLight = [];
  for (let light = 0; light < 256; light++) {
    const gap = (number) => Math.abs(ink[number] / most - light / 255);
    forLight.push(choices.reduce((best, number) => (gap(number) < gap(best) ? number : best)));
  }
  return { canvas, forLight };
}

// ---------- Photo to characters ----------

// Make the photo small in steps, so that no detail is skipped
function shrink(image, crop, cols, rows) {
  let source = image, { x, y, w, h } = crop;
  for (;;) {
    const nextW = Math.max(cols, Math.ceil(w / 2)), nextH = Math.max(rows, Math.ceil(h / 2));
    const canvas = document.createElement("canvas");
    canvas.width = nextW;
    canvas.height = nextH;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = `rgb(${BACKGROUND})`; // shown behind transparent pictures
    ctx.fillRect(0, 0, nextW, nextH);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, x, y, w, h, 0, 0, nextW, nextH);
    source = canvas;
    x = y = 0;
    w = nextW;
    h = nextH;
    if (w === cols && h === rows) return ctx.getImageData(0, 0, cols, rows).data;
  }
}

// Boost contrast in each part of the photo, so eyes, hair and edges stay clear (CLAHE)
function boostContrast(gray, cols, rows) {
  const parts = 4;
  const maps = [];
  for (let py = 0; py < parts; py++) {
    for (let px = 0; px < parts; px++) {
      const x0 = Math.floor((px * cols) / parts), x1 = Math.max(x0 + 1, Math.floor(((px + 1) * cols) / parts));
      const y0 = Math.floor((py * rows) / parts), y1 = Math.max(y0 + 1, Math.floor(((py + 1) * rows) / parts));
      const area = (x1 - x0) * (y1 - y0);
      const counts = new Float32Array(256);
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) counts[gray[y * cols + x]]++;
      // Limit very common values, so plain areas do not become noisy
      const limit = Math.max(1, (2 * area) / 256);
      let extra = 0;
      for (let i = 0; i < 256; i++) if (counts[i] > limit) { extra += counts[i] - limit; counts[i] = limit; }
      const map = new Float32Array(256);
      let sum = 0;
      for (let i = 0; i < 256; i++) { sum += counts[i] + extra / 256; map[i] = (sum * 255) / area; }
      maps.push(map);
    }
  }
  // Mix the four nearest parts, so there are no visible borders
  const keep = (n) => Math.min(parts - 1, Math.max(0, n));
  return gray.map((value, i) => {
    const fx = (((i % cols) + 0.5) * parts) / cols - 0.5, fy = ((Math.floor(i / cols) + 0.5) * parts) / rows - 0.5;
    const x = Math.floor(fx), y = Math.floor(fy), mx = fx - x, my = fy - y;
    const at = (cx, cy) => maps[keep(cy) * parts + keep(cx)][value];
    return (at(x, y) * (1 - mx) + at(x + 1, y) * mx) * (1 - my) + (at(x, y + 1) * (1 - mx) + at(x + 1, y + 1) * mx) * my;
  });
}

// A random number that is usually close to 0
function randomJump() {
  return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
}

// The biggest part of the photo that has the chosen shape
function cropTo(image, ratio) {
  const w = Math.min(image.width, image.height * ratio), h = Math.min(image.height, image.width / ratio);
  // Keep a little more of the top than the bottom, because faces are usually there
  return { x: (image.width - w) / 2, y: (image.height - h) * 0.35, w, h };
}

// Work out everything the graphics card needs to know about each character
function makeArt(image, glyphs, tall) {
  const frame = tall ? [2160, 3840] : [3840, 2160];
  const cols = Math.ceil(frame[0] / CELL_W), rows = Math.ceil(frame[1] / CELL_H);

  const crop = cropTo(image, (cols * CELL_W) / (rows * CELL_H));
  const rgba = shrink(image, crop, cols, rows);
  const gray = new Uint8ClampedArray(cols * rows);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
  }
  const lights = boostContrast(gray, cols, rows);

  // The code on the screen is the real code of this page
  const text = [makeArt, makeGlyphs, shrink, boostContrast, play].join(" ").replace(/\s+/g, " ").replace(/[^ -~]/g, "");

  const data = new Float32Array(cols * rows * 10);
  for (let i = 0; i < cols * rows; i++) {
    const col = i % cols, row = Math.floor(i / cols);
    const light = Math.pow(lights[i] / 255, 1 / BRIGHTNESS);
    const [r, g, b] = [rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]];
    // Thin characters look dark, so make their colours brighter
    const power = Math.min(255, 90 * BRIGHTNESS + 165 * light) / 255 / Math.max(r, g, b, 1);
    // The bottom row starts first, with a little randomness to look natural
    const delay = (0.9 * (1 - row / rows) + 0.1 * Math.random()) * (1 - FLY_TIME);
    data.set([
      col, row,
      text.charCodeAt(i % text.length) - 32, glyphs.forLight[Math.round(light * 255)],
      r * power, g * power, b * power,
      randomJump() * 12, randomJump() * 6,
      delay,
    ], i * 10);
  }
  return { cols, rows, frame, data, count: cols * rows };
}

// ---------- Drawing with the graphics card ----------

const VERTEX = `#version 300 es
layout(location=0) in vec2 home;
layout(location=1) in vec2 glyph;
layout(location=2) in vec3 photoColor;
layout(location=3) in vec2 jump;
layout(location=4) in float delay;
uniform vec2 grid, size;
uniform float building;
uniform vec3 codeColor;
out vec2 uv;
out vec3 color;
void main() {
  // t: 0 = still code, 1 = already part of the picture
  float t = smoothstep(0.0, 1.0, clamp((building - delay) / ${FLY_TIME.toFixed(3)}, 0.0, 1.0));
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  // Each character flies out and comes back, changing from code to photo on the way
  vec2 place = (home + jump * sin(3.14159265 * t) + corner) / grid;
  gl_Position = vec4((place * 2.0 - 1.0) * size * vec2(1.0, -1.0), 0.0, 1.0);
  float number = t < 0.5 ? glyph.x : glyph.y;
  uv = (vec2(mod(number, 16.0), floor(number / 16.0)) + corner) / vec2(16.0, 8.0);
  color = mix(codeColor, photoColor, t);
}`;

const FRAGMENT = `#version 300 es
precision mediump float;
uniform sampler2D atlas;
in vec2 uv;
in vec3 color;
out vec4 result;
void main() {
  float ink = texture(atlas, uv).a;
  result = vec4(color * ink, ink);
}`;

class Painter {
  constructor(canvas, glyphs) {
    this.canvas = canvas;
    const gl = (this.gl = canvas.getContext("webgl2", { alpha: false, antialias: false }));
    if (!gl) throw new Error("This browser cannot show the animation. Please use a recent Chrome, Edge, Safari or Firefox.");
    const program = gl.createProgram();
    for (const [type, code] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("The animation could not start on this device.");
    gl.useProgram(program);
    this.at = (name) => gl.getUniformLocation(program, name);

    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, glyphs.canvas);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);

    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    let start = 0;
    [2, 2, 3, 2, 1].forEach((length, place) => {
      gl.enableVertexAttribArray(place);
      gl.vertexAttribPointer(place, length, gl.FLOAT, false, 40, start * 4);
      gl.vertexAttribDivisor(place, 1);
      start += length;
    });
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(...BACKGROUND.map((value) => value / 255), 1);
    gl.uniform3f(this.at("codeColor"), ...CODE_COLOR.map((value) => value / 255));
    this.sizeAt = this.at("size");
    this.buildingAt = this.at("building");
  }

  setArt(art) {
    this.art = art;
    this.gl.bufferData(this.gl.ARRAY_BUFFER, art.data, this.gl.STATIC_DRAW);
    this.gl.uniform2f(this.at("grid"), art.cols, art.rows);
  }

  // progress: 0 = only code, 1 = finished photo
  draw(progress) {
    const { gl, art, canvas } = this;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(this.sizeAt, (art.cols * CELL_W) / art.frame[0], (art.rows * CELL_H) / art.frame[1]);
    gl.uniform1f(this.buildingAt, (progress - WAIT_TIME) / (1 - WAIT_TIME));
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, art.count);
  }

  close() {
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

// ---------- Page ----------

const $ = (id) => document.getElementById(id);
const say = (text) => { $("message").textContent = text; };
let glyphs, painter, art, photo, began = 0, waiting = 0, saving = false, stopSaving = false, photoName = "heart";

const seconds = () => Number($("seconds").value);

// Draw one frame, and ask for the next one until the photo is finished
function play(now) {
  waiting = 0;
  const progress = Math.min(1, Math.max(0, (now - began) / 1000 / seconds()));
  painter.draw(progress);
  if (progress < 1) waiting = requestAnimationFrame(play);
}

function redraw() {
  if (!waiting) waiting = requestAnimationFrame(play);
}

function replay() {
  began = performance.now();
  redraw();
}

function fitCanvas() {
  const canvas = $("canvas"), sharp = Math.min(window.devicePixelRatio || 1, 3);
  canvas.width = Math.max(1, Math.round(canvas.clientWidth * sharp));
  canvas.height = Math.max(1, Math.round(canvas.clientHeight * sharp));
  redraw();
}

const isTall = () => $("tall").checked;

// Build the picture again from the current photo and shape
function showPhoto() {
  art = makeArt(photo, glyphs, isTall());
  painter.setArt(art);
  $("box").classList.toggle("is-tall", isTall());
  fitCanvas();
  replay();
}

function setPhoto(image) {
  photo?.close?.(); // free the memory of the old photo
  photo = image;
  $(image.height > image.width ? "tall" : "wide").checked = true;
  showPhoto();
}

async function openFile(file) {
  if (!file || $("ask").open || $("ready").open) return;
  if (saving) return say("Please wait until the video is saved, or stop it first.");
  let image;
  try {
    image = await createImageBitmap(file);
  } catch {
    return say("This file could not be opened. Please choose a JPG, PNG or WEBP photo.");
  }
  photoName = file.name.replace(/\.[^.]*$/, "") || "photo";
  $("fileName").textContent = file.name;
  $("fileName").classList.add("chosen");
  say("");
  setPhoto(image);
}

// The first picture people see: a pink and gold heart
function heart() {
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext("2d");
  const back = ctx.createRadialGradient(640, 360, 50, 640, 360, 720);
  back.addColorStop(0, "#5a2340");
  back.addColorStop(1, "#050308");
  ctx.fillStyle = back;
  ctx.fillRect(0, 0, 1280, 720);
  const fill = ctx.createLinearGradient(400, 100, 860, 640);
  fill.addColorStop(0, "#ffe9a8");
  fill.addColorStop(0.45, "#ff8fb0");
  fill.addColorStop(1, "#8f1f4d");
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.moveTo(640, 640);
  ctx.bezierCurveTo(250, 390, 330, 80, 520, 90);
  ctx.bezierCurveTo(590, 95, 625, 140, 640, 190);
  ctx.bezierCurveTo(655, 140, 690, 95, 760, 90);
  ctx.bezierCurveTo(950, 80, 1030, 390, 640, 640);
  ctx.fill();
  return canvas;
}

// ---------- Saving ----------

function download(blob, name) {
  const link = URL.createObjectURL(blob);
  saveLink(link, name);
  setTimeout(() => URL.revokeObjectURL(link), 60000);
}

function bigPainter(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const big = new Painter(canvas, glyphs);
  big.setArt(art);
  return big;
}

function savePicture() {
  const big = bigPainter(...art.frame);
  big.draw(1);
  big.canvas.toBlob((blob) => {
    if (blob) download(blob, `${photoName}-code.png`);
    else say("The picture could not be saved on this device.");
    big.close();
  }, "image/png");
}

// Video sizes to try, best first. Many phones cannot make the biggest one.
// The number divides the 4K size: 2 = Full HD, 3 = HD (1280 x 720)
const VIDEO_CHOICES = [
  [60, "avc1.64002a", 20e6, 2],
  [30, "avc1.640028", 14e6, 2],
  [30, "avc1.42e028", 12e6, 2],
  [30, "avc1.42e01f", 7e6, 3],
];

async function videoSettings() {
  if (!window.VideoEncoder) return [];
  const good = [];
  for (const [fps, codec, bitrate, divide] of VIDEO_CHOICES) {
    const config = { codec, bitrate, framerate: fps, width: art.frame[0] / divide, height: art.frame[1] / divide };
    try {
      if ((await VideoEncoder.isConfigSupported(config)).supported) good.push({ config, fps });
    } catch { /* try the next one */ }
  }
  return good;
}

// Make the video file. Gives back null if the user stopped it.
async function makeVideo({ config, fps }) {
  const { width, height } = config;
  let big, encoder, problem;
  try {
    big = bigPainter(width, height);
    const muxer = new Mp4Muxer.Muxer({
      target: new Mp4Muxer.ArrayBufferTarget(),
      video: { codec: "avc", width, height, frameRate: fps },
      fastStart: "in-memory",
    });
    encoder = new VideoEncoder({
      output: (chunk, info) => muxer.addVideoChunk(chunk, info),
      error: (error) => { problem = error; },
    });
    encoder.configure(config);

    const moving = seconds() * fps, total = moving + HOLD_SECONDS * fps;
    for (let i = 0; i < total; i++) {
      // Wait when the encoder is busy, so the page does not freeze
      while (encoder.encodeQueueSize > 4 && !problem && !stopSaving) await new Promise((done) => setTimeout(done, 2));
      if (stopSaving) return null;
      if (problem) throw problem;
      big.draw(Math.min(1, i / moving));
      const frame = new VideoFrame(big.canvas, { timestamp: (i * 1e6) / fps, duration: 1e6 / fps });
      encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
      frame.close();
      if (i % 10 === 0) {
        const done = `${Math.floor((100 * i) / total)}%`;
        $("videoText").textContent = `Saving ${done} (stop)`;
        $("video").style.setProperty("--done", done);
      }
    }
    await encoder.flush();
    if (problem) throw problem;
    muxer.finalize();
    return new Blob([muxer.target.buffer], { type: "video/mp4" });
  } finally {
    if (encoder && encoder.state !== "closed") encoder.close();
    big?.close();
  }
}

async function saveVideo() {
  if (saving) { stopSaving = true; return; }
  saving = true;
  stopSaving = false;
  $("videoText").textContent = "Starting…";
  $("video").classList.add("saving");
  say("Making your video. Keep this page open and the screen on, or press the button again to stop.");
  for (const id of ["seconds", "wide", "tall"]) $(id).disabled = true;
  // Keep the phone screen on, because a locked phone stops the video
  const awake = await navigator.wakeLock?.request("screen").catch(() => null);
  try {
    const choices = await videoSettings();
    if (!choices.length) throw new Error("This browser cannot make videos. Please open this page in a recent Chrome, Edge or Safari.");
    let video;
    for (const [i, choice] of choices.entries()) {
      try {
        video = await makeVideo(choice);
        break;
      } catch (error) {
        if (i === choices.length - 1) throw error;
        console.warn("Trying a simpler video", error);
      }
    }
    if (video) offerVideo(video, `${photoName}-code-hd-${isTall() ? "9x16" : "16x9"}.mp4`);
    else say("Saving stopped.");
  } catch (error) {
    console.error(error);
    say(error.message || "The video could not be saved.");
  } finally {
    awake?.release().catch(() => {});
    saving = false;
    $("videoText").textContent = "Download HD video";
    $("video").classList.remove("saving");
    $("video").style.removeProperty("--done");
    for (const id of ["seconds", "wide", "tall"]) $(id).disabled = false;
  }
}

// Computers download the finished video at once. Phones often block a download that
// starts long after the tap, so there the video waits in a window with a save button.
function offerVideo(video, name) {
  if (!matchMedia("(pointer: coarse)").matches) {
    download(video, name);
    say("Your video is downloaded. Look in your Downloads folder.");
    return;
  }
  const ready = $("ready"), button = $("readySave");
  const file = new File([video], name, { type: "video/mp4" });
  button.disabled = false;
  button.onclick = async () => {
    button.disabled = true; // one tap saves only one video
    try {
      if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file] });
      else download(video, name);
    } catch (error) {
      if (error.name === "AbortError") { button.disabled = false; return; } // the user closed the share menu
      download(video, name);
    }
    ready.close();
    say("Your video is saved.");
  };
  say("Your video is ready.");
  document.querySelectorAll("dialog[open]").forEach((open) => open.close());
  ready.showModal();
}

// ---------- Gallery (kept in this browser only) ----------

// Run one action on the saved pictures, and give back its result
function gallery(mode, action) {
  return new Promise((done, failed) => {
    const opening = indexedDB.open("code-photo", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("pictures", { keyPath: "id", autoIncrement: true });
    opening.onerror = () => failed(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const work = db.transaction("pictures", mode);
      const request = action(work.objectStore("pictures"));
      work.oncomplete = () => { db.close(); done(request.result); };
      work.onabort = () => { db.close(); failed(work.error); };
    };
  });
}

// Ask the user. Answers: "yes" = add and download, "no" = only download, "" = cancel
function askPermission() {
  const ask = $("ask");
  ask.returnValue = "";
  ask.showModal();
  return new Promise((done) => ask.addEventListener("close", () => done(ask.returnValue), { once: true }));
}

async function addToGallery() {
  const big = bigPainter(art.frame[0] / 2, art.frame[1] / 2);
  big.draw(1);
  const picture = await new Promise((done) => big.canvas.toBlob(done, "image/jpeg", 0.88));
  big.close();
  const item = { name: photoName, picture, width: art.frame[0] / 2, height: art.frame[1] / 2 };
  item.id = await gallery("readwrite", (pictures) => pictures.add(item));
  art.inGallery = true;
  art.galleryId = item.id;
  showItem(item);
}

// Ask first, then download. A picture that is already in the gallery is not asked about again.
async function askThen(startDownload) {
  if (!art.inGallery) {
    const answer = await askPermission();
    if (!answer) return;
    if (answer === "yes") {
      try {
        await addToGallery();
      } catch (error) {
        console.error(error);
        say("The picture could not be added to the gallery, but the download will still work.");
      }
    }
  }
  startDownload();
}

let viewing; // the gallery picture that is open in a large size

// Put one picture in the gallery. New pictures go first, samples stay at the end.
function showItem(item) {
  item.link = item.file || URL.createObjectURL(item.picture);
  item.row = document.createElement("li");
  const image = new Image(item.width, item.height);
  image.loading = "lazy";
  image.src = item.link;
  image.alt = `${item.name}, made of code`;
  const open = document.createElement("button");
  open.type = "button";
  open.append(image);
  open.addEventListener("click", () => {
    viewing = item;
    $("viewerImage").src = item.link;
    $("viewerImage").alt = image.alt;
    $("viewerRemove").textContent = "Remove";
    $("viewerRemove").hidden = !item.picture; // samples cannot be removed
    $("viewer").showModal();
  });
  item.row.append(open);
  if (item.file) $("gallery").append(item.row);
  else $("gallery").prepend(item.row);
}

// Needs two clicks, so a picture is not removed by mistake
async function removeItem() {
  if ($("viewerRemove").textContent === "Remove") {
    $("viewerRemove").textContent = "Sure?";
    return;
  }
  const item = viewing;
  await gallery("readwrite", (pictures) => pictures.delete(item.id));
  if (item.id === art.galleryId) art.inGallery = false;
  item.row.remove();
  $("viewer").close();
  URL.revokeObjectURL(item.link);
}

function saveLink(link, name) {
  const a = document.createElement("a");
  a.href = link;
  a.download = name;
  if (location.protocol === "file:") a.target = "_blank"; // without a server, some files open instead of downloading
  a.click();
}

async function loadGallery() {
  SAMPLES.forEach(showItem);
  try {
    for (const item of await gallery("readonly", (pictures) => pictures.getAll())) showItem(item);
  } catch (error) {
    console.error(error);
  }
}

// ---------- Start ----------

$("file").addEventListener("change", (event) => { openFile(event.target.files[0]); event.target.value = ""; });
$("wide").addEventListener("change", showPhoto);
$("tall").addEventListener("change", showPhoto);
$("replay").addEventListener("click", replay);
$("picture").addEventListener("click", () => askThen(savePicture));
$("video").addEventListener("click", () => (saving ? saveVideo() : askThen(saveVideo)));
$("viewerSave").addEventListener("click", () => saveLink(viewing.link, `${viewing.name}-code.jpg`));
$("viewerRemove").addEventListener("click", removeItem);
// A click outside the picture closes it
$("viewer").addEventListener("click", (event) => { if (event.target === $("viewer")) $("viewer").close(); });
$("seconds").addEventListener("input", () => {
  $("seconds").style.setProperty("--filled", `${((seconds() - 5) / 55) * 100}%`);
  $("secondsText").textContent = `${seconds()} seconds`;
  replay();
});

// A photo can also be dropped anywhere on the page
addEventListener("dragover", (event) => { event.preventDefault(); document.body.classList.add("dragging"); });
addEventListener("dragleave", (event) => { if (!event.relatedTarget) document.body.classList.remove("dragging"); });
addEventListener("drop", (event) => {
  event.preventDefault();
  document.body.classList.remove("dragging");
  openFile(event.dataTransfer.files[0]);
});

try {
  glyphs = makeGlyphs();
  painter = new Painter($("canvas"), glyphs);
  // If the phone or computer resets its graphics, start again
  $("canvas").addEventListener("webglcontextlost", (event) => event.preventDefault());
  $("canvas").addEventListener("webglcontextrestored", () => {
    painter = new Painter($("canvas"), glyphs);
    painter.setArt(art);
    redraw();
  });
  setPhoto(heart());
  loadGallery();
  // Browsers inside other apps usually block downloads
  if (/FBAN|FBAV|Instagram|Snapchat|musical_ly|BytedanceWebview|MicroMessenger|Line\/|; wv\)/.test(navigator.userAgent)) {
    say("To save your video, open this page in Chrome or Safari. Downloads may not work inside this app.");
  }
  new ResizeObserver(fitCanvas).observe($("canvas"));
} catch (error) {
  console.error(error);
  say(error.message);
  document.querySelectorAll("button").forEach((button) => { button.disabled = true; });
}
