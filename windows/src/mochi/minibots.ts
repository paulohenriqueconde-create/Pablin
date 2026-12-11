// The classic Mochi shape as SVG, with CSS motion for pills and idle cards.
import { BOT_STATES, type EyeShape } from "./engine";
import type { AgentTask } from "../core/state";

type Attributes = Record<string, string | number>;
type MiniAppearance = Pick<AgentTask, "id" | "state" | "color" | "emote" | "miniEye">;
interface CssAppearance {
  color?: string | null;
  eye?: EyeShape;
  mini?: boolean;
}

const NAMESPACE = "http://www.w3.org/2000/svg";
const COLOR_PROPERTY = "--mochi-css-color";
const BODY = Array.from({ length: 73 }, (_, i) => {
  const angle = i / 72 * 2 * Math.PI;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const x = Math.sign(cos) * Math.abs(cos) ** (2 / 2.7) * 57;
  const y = Math.sign(sin) * Math.abs(sin) ** (2 / 2.7) * 44 + 3;
  return `${i === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`;
}).join(" ") + "Z";

const EMOTE_EYE: Partial<Record<NonNullable<AgentTask["emote"]>, EyeShape>> = {
  love: "heart", surprised: "dot", proud: "star", wink: "wink",
  yawn: "tired", happy: "happy", annoyed: "line",
};

const eyeNodes = new WeakMap<HTMLElement, SVGElement[]>();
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
    class: "mochi-css-art", viewBox: "-57 -50 114 100", focusable: "false",
  });
  const gradientId = `mochi-css-body-${id}`;
  const gradient = svg("linearGradient", { id: gradientId, x1: "80%", y1: "10%", x2: "20%", y2: "90%" });
  gradient.append(
    svg("stop", { offset: "0%", "stop-color": "#EDEDEF" }),
    svg("stop", { offset: "100%", "stop-color": "#C4C5CA" }),
  );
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
  breathing.append(body, face);
  dancing.append(breathing);
  art.append(defs, dancing);
  slot.append(art);
  return slot;
}

type MiniLook = Omit<MiniAppearance, "id"> & { id?: string };

function miniEye(task: MiniLook): EyeShape {
  return task.miniEye ?? (task.emote ? EMOTE_EYE[task.emote] : undefined) ?? BOT_STATES[task.state].eye;
}

export function createMiniBot(task: MiniLook, bodySize: number): HTMLElement {
  const slot = createCssMochi(bodySize, { color: task.color, eye: miniEye(task), mini: true });
  slot.classList.add("mini", "mochi-css--mini");
  if (task.id) {
    slot.dataset.miniTask = task.id;
    slot.dataset.miniColor = task.color;
  }
  return slot;
}

/** Apply task state on app updates. CSS owns every frame in between. */
export function syncMiniBotStates(root: HTMLElement, tasks: readonly AgentTask[]) {
  for (const slot of root.querySelectorAll<HTMLElement>("[data-mini-task]")) {
    const task = tasks.find((entry) => entry.id === slot.dataset.miniTask);
    if (!task) continue;
    if (slot.dataset.miniColor !== task.color) {
      slot.style.setProperty(COLOR_PROPERTY, task.color);
      slot.dataset.miniColor = task.color;
    }
    setCssMochiEye(slot, miniEye(task));
  }
}
