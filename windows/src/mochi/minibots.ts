// The classic Mochi shape as SVG, with CSS motion for pills and idle cards.
import { BODY_CURVE, BOT_STATES, type EyeShape } from "./engine";
import { State, type AgentTask } from "../core/state";
import { drawOutfitBehind, drawOutfitBody, drawOutfitFront, makeHead, outfitBodyColors } from "./skin-outfits";
import { skinFor } from "./skins";
import { mochiOutfitSelection, SeasonCache, type Outfit } from "./wardrobe";

type Attributes = Record<string, string | number>;
type MiniAppearance = Pick<AgentTask, "id" | "state" | "color" | "emote" | "miniEye">;
interface CssAppearance {
  color?: string | null;
  eye?: EyeShape;
  mini?: boolean;
}

const NAMESPACE = "http://www.w3.org/2000/svg";
const COLOR_PROPERTY = "--mochi-css-color";
const bodyHandleX = 57 * BODY_CURVE;
const bodyHandleY = 44 * BODY_CURVE;
const BODY = `M57 3
  C57 ${3 + bodyHandleY} ${bodyHandleX} 47 0 47
  C${-bodyHandleX} 47 -57 ${3 + bodyHandleY} -57 3
  C-57 ${3 - bodyHandleY} ${-bodyHandleX} -41 0 -41
  C${bodyHandleX} -41 57 ${3 - bodyHandleY} 57 3Z`;

const EMOTE_EYE: Partial<Record<NonNullable<AgentTask["emote"]>, EyeShape>> = {
  love: "heart", surprised: "dot", proud: "star", wink: "wink",
  yawn: "tired", happy: "happy", annoyed: "line",
};

const eyeNodes = new WeakMap<HTMLElement, SVGElement[]>();
interface CssOutfit {
  root: SVGSVGElement;
  layers: SVGGElement[];
  stops: SVGStopElement[];
  mini: boolean;
  fitted?: boolean;
  art?: OutfitArt;
  requested?: { art: OutfitArt; fitted: boolean };
}
const outfitNodes = new WeakMap<HTMLElement, CssOutfit>();
const seasons = new SeasonCache();
const outfitBounds = { x: -112, y: -145, width: 224, height: 227 };
const OUTFIT_RASTER_SCALE = 2;
const classicViewBox = "-57 -50 114 100";
const defaultColors = ["#EDEDEF", "#C4C5CA"];
interface OutfitArt {
  skin: ReturnType<typeof skinFor>;
  layers: (string | null)[];
  viewBox: string;
  ready?: Promise<void>;
}
const outfits = new Map<string, OutfitArt>();
let nextMochi = 0;
let visibilityHook = false;

function setupVisibility() {
  const root = document.documentElement;
  if (!root || visibilityHook) return;
  visibilityHook = true;
  const sync = () => root.classList.toggle("mochi-document-hidden", document.hidden);
  sync();
  document.addEventListener("visibilitychange", sync);
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Attributes): SVGElementTagNameMap[K] {
  const node = document.createElementNS(NAMESPACE, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function eyeLine(d: string, width = 3.8) {
  return svg("path", { d, fill: "none", stroke: "currentColor",
    "stroke-width": width, "stroke-linecap": "round", "stroke-linejoin": "round" });
}

function eyeGlyph(eye: EyeShape, side: number): SVGElement {
  switch (eye) {
    case "dot": return svg("circle", { cx: 0, cy: 0, r: 8 });
    case "line": return eyeLine(side < 0 ? "M-9 2 9-2" : "M-9-2 9 2");
    case "flat": return eyeLine("M-9 0H9", 4.4);
    case "happy": return eyeLine("M-9 4Q0-13 9 4");
    case "closed": return eyeLine("M-9 0q9 5 18 0");
    case "heart": return svg("path", { d: "M0 11C-3 8-11 4-11-3c0-6 7-8 11-3 4-5 11-3 11 3 0 7-8 11-11 14Z" });
    case "star": return svg("path", { d: "M0-12 3.5-4 12-3 5.5 3 7.5 11 0 7-7.5 11-5.5 3-12-3-3.5-4Z" });
    case "spiral": return eyeLine("M0 1c-3 0-3-5 1-5 5 0 6 7 2 10-6 4-14-2-12-10 2-7 12-9 17-3", 2.5);
    case "tired": return svg("rect", { x: -10.5, y: -4, width: 21, height: 13, rx: 6.5 });
    case "cup": return eyeLine("M-9-3Q0 11 9-3");
    case "wink":
      if (side < 0) return eyeLine("M-9 0q9 5 18 0");
      return svg("rect", { x: -11, y: -12.7, width: 22, height: 25.4, rx: 11 });
    case "wide": return svg("rect", { x: -12.7, y: -14.2, width: 25.4, height: 28.4, rx: 12.7 });
    default: return svg("rect", { x: -11, y: -12.7, width: 22, height: 25.4, rx: 11 });
  }
}

export function setCssMochiEye(slot: HTMLElement, eye: EyeShape) {
  if (slot.dataset.mochiEye === eye) return;
  slot.dataset.mochiEye = eye;
  eyeNodes.get(slot)?.forEach((node, index) => node.replaceChildren(eyeGlyph(eye, index === 0 ? -1 : 1)));
}

/** Render only when an outfit changes, with the same layers as the large Mochi. */
function outfitArt(outfit: Outfit, mini: boolean): OutfitArt {
  const key = `${outfit}:${mini}`;
  const cached = outfits.get(key);
  const skin = skinFor(outfit);
  if (cached && cached.skin === skin) return cached;
  const frame = { left: -57, top: -50, right: 57, bottom: 50 };
  const canvas = document.createElement("canvas");
  canvas.width = outfitBounds.width * OUTFIT_RASTER_SCALE;
  canvas.height = outfitBounds.height * OUTFIT_RASTER_SCALE;
  const ctx = canvas.getContext?.("2d");
  const layers = [drawOutfitBehind, drawOutfitBody, drawOutfitFront].map((draw) => {
    if (!ctx || outfit === "none" || (!skin && draw === drawOutfitBody)) return null;
    ctx.resetTransform();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    // Use the outfit's simplified drawing on tiny icons, in the same SVG coordinates.
    const scale = mini ? 4 : 1;
    const pixels = scale * OUTFIT_RASTER_SCALE;
    ctx.setTransform(pixels, 0, 0, pixels,
      -outfitBounds.x * OUTFIT_RASTER_SCALE, (3 - outfitBounds.y) * OUTFIT_RASTER_SCALE);
    draw(ctx, outfit, makeHead(50 / scale), { presence: 1, morph: 0 });
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    for (let row = 0; row < canvas.height; row++) {
      for (let col = 0; col < canvas.width; col++) {
        if (data[(row * canvas.width + col) * 4 + 3] === 0) continue;
        const x = outfitBounds.x + col / OUTFIT_RASTER_SCALE;
        const y = outfitBounds.y + row / OUTFIT_RASTER_SCALE;
        frame.left = Math.min(frame.left, x - 5);
        frame.top = Math.min(frame.top, y - 7);
        frame.right = Math.max(frame.right, x + 6);
        frame.bottom = Math.max(frame.bottom, y + 5);
      }
    }
    return canvas.toDataURL();
  });
  const viewBox = `${frame.left} ${frame.top} ${frame.right - frame.left} ${frame.bottom - frame.top}`;
  const art: OutfitArt = { skin, layers, viewBox };
  if (typeof Image !== "undefined" && typeof Image.prototype.decode === "function" && layers.some(Boolean)) {
    art.ready = Promise.allSettled(layers.flatMap((href) => {
      if (!href) return [];
      const image = new Image();
      image.src = href;
      return [image.decode()];
    })).then(() => { art.ready = undefined; });
  }
  // Custom skin collections can be large. Keep only a bounded number of rendered outfits.
  if (outfits.size >= 64 && !outfits.has(key)) outfits.delete(outfits.keys().next().value!);
  outfits.set(key, art);
  return art;
}

export function setCssMochiOutfit(slot: HTMLElement, outfit: Outfit, fit = false) {
  const nodes = outfitNodes.get(slot);
  if (!nodes) return;
  const art = outfitArt(outfit, nodes.mini);
  const fitted = fit || nodes.mini;
  if (nodes.requested?.art === art && nodes.requested.fitted === fitted) return;
  const request = { art, fitted };
  nodes.requested = request;
  const apply = () => {
    if (nodes.requested !== request) return;
    if (nodes.art !== art || nodes.fitted !== fitted) {
      nodes.root.setAttribute("viewBox", fitted ? art.viewBox : classicViewBox);
      nodes.fitted = fitted;
    }
    if (nodes.art === art) return;
    nodes.art = art;
    const colors = (!nodes.mini && outfitBodyColors(outfit)) || defaultColors;
    nodes.stops.forEach((stop, index) => stop.setAttribute("stop-color", colors[index]));
    nodes.layers.forEach((layer, index) => {
      const href = art.layers[index];
      layer.replaceChildren(...(href ? [svg("image", { ...outfitBounds, href })] : []));
    });
  };
  // Keep the previous fit and outfit on screen until all of the new layers decode.
  if (art.ready) void art.ready.then(apply);
  else apply();
}

/** bodySize is the nominal diameter. The classic body is 114% wide. */
export function createCssMochi(bodySize: number, options: CssAppearance = {}): HTMLElement {
  setupVisibility();
  const slot = document.createElement("span");
  slot.className = "mochi-css";
  slot.style.width = slot.style.height = `${bodySize}px`;
  slot.setAttribute("aria-hidden", "true");
  const id = ++nextMochi;
  slot.style.setProperty("--mochi-css-phase", `${-(id % 7) * 0.47}s`);
  if (options.color) slot.style.setProperty(COLOR_PROPERTY, options.color);

  const art = svg("svg", {
    class: "mochi-css-art", viewBox: classicViewBox, focusable: "false",
  });
  const gradientId = `mochi-css-body-${id}`;
  const gradient = svg("linearGradient", { id: gradientId, x1: "80%", y1: "10%", x2: "20%", y2: "90%" });
  const stops = defaultColors.map((color, index) => svg("stop", { offset: `${index * 100}%`, "stop-color": color }));
  gradient.append(...stops);
  const defs = svg("defs", {});
  defs.append(gradient);

  const dancing = svg("g", { class: "mochi-css-dance" });
  const breathing = svg("g", { class: "mochi-css-breath" });
  const body = svg("path", { d: BODY });
  body.style.fill = `var(${COLOR_PROPERTY}, url(#${gradientId}))`;
  const face = svg("g", { class: "mochi-css-gaze" });
  const eyes: SVGElement[] = [];
  for (const side of [-1, 1]) {
    const eye = svg("g", { transform: `translate(${side * 20.47} 8.27) scale(${options.mini ? 1 : 1 / 1.9})` });
    const blink = svg("g", { class: "mochi-css-blink" });
    eyes.push(blink);
    eye.append(blink);
    face.append(eye);
  }
  eyeNodes.set(slot, eyes);
  setCssMochiEye(slot, options.eye ?? "pill");
  const layers = [svg("g", {}), svg("g", {}), svg("g", {})];
  outfitNodes.set(slot, { root: art, layers, stops, mini: Boolean(options.mini) });
  breathing.append(layers[0], body, layers[1], face, layers[2]);
  dancing.append(breathing);
  art.append(defs, dancing);
  slot.append(art);
  return slot;
}

type MiniLook = Omit<MiniAppearance, "id"> & { id?: string };

function miniEye(task: MiniLook): EyeShape {
  return task.miniEye ?? (task.emote ? EMOTE_EYE[task.emote] : undefined) ?? BOT_STATES[task.state].eye;
}

export function createMiniBot(task: MiniLook, bodySize: number, wardrobeId = task.id ?? ""): HTMLElement {
  const slot = createCssMochi(bodySize, { color: task.color, eye: miniEye(task), mini: true });
  slot.classList.add("mini", "mochi-css--mini");
  slot.dataset.mochiWardrobe = wardrobeId;
  setCssMochiOutfit(slot, seasons.get(mochiOutfitSelection(State.settings, wardrobeId)));
  if (task.id) {
    slot.dataset.miniTask = task.id;
    slot.dataset.miniColor = task.color;
  }
  return slot;
}

/** Apply task state on app updates. CSS owns every frame in between. */
export function syncMiniBotStates(root: HTMLElement, tasks: readonly AgentTask[]) {
  for (const slot of root.querySelectorAll<HTMLElement>("[data-mochi-wardrobe]")) {
    setCssMochiOutfit(slot, seasons.get(mochiOutfitSelection(State.settings, slot.dataset.mochiWardrobe)));
    const task = tasks.find((entry) => entry.id === slot.dataset.miniTask);
    if (!task) continue;
    if (slot.dataset.miniColor !== task.color) {
      slot.style.setProperty(COLOR_PROPERTY, task.color);
      slot.dataset.miniColor = task.color;
    }
    setCssMochiEye(slot, miniEye(task));
  }
}
