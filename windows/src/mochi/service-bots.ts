import { createMiniBot } from "./minibots";
import { SPOTIFY_ID } from "../core/spotify";
import { WHATSAPP_ID } from "../core/whatsapp";

export const SERVICE_MOCHI_COLORS = {
  spotify: "#1DB954",
  whatsapp: "#25D366",
  ponto: "#3B82F6",
  opens: "#8494C0",
} as const;

export type ServiceMochi = keyof typeof SERVICE_MOCHI_COLORS;
export const SERVICE_MOCHI_IDS: Record<ServiceMochi, string> = {
  spotify: SPOTIFY_ID,
  whatsapp: WHATSAPP_ID,
  ponto: "ponto",
  opens: "opens",
};
type SvgAttrs = Record<string, string | number>;

function svgElement<K extends keyof SVGElementTagNameMap>(tag: K, attrs: SvgAttrs): SVGElementTagNameMap[K] {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
  return el;
}

const BADGE_INK = "#081217";

function badgeLine(d: string, width = 1.7): SVGPathElement {
  return svgElement("path", {
    d, fill: "none", stroke: BADGE_INK, "stroke-width": width,
    "stroke-linecap": "round", "stroke-linejoin": "round",
  });
}

export function serviceBadge(service: ServiceMochi): SVGSVGElement {
  const badge = svgElement("svg", {
    class: "service-mochi-logo", viewBox: "0 0 24 24", focusable: "false",
  });
  badge.append(
    svgElement("circle", { cx: 12, cy: 12, r: 12, fill: "#0B0C0E" }),
    svgElement("circle", { cx: 12, cy: 12, r: 10.2, fill: SERVICE_MOCHI_COLORS[service] }),
  );

  if (service === "spotify") {
    badge.append(badgeLine("M5.8 9.2q6.7-2 12.4 1.6M7 12.4q5.5-1.3 10 1.5m-8.9 1.7q4-.9 7.5 1.2"));
  } else if (service === "whatsapp") {
    badge.append(
      badgeLine("M12 5a6.7 6.7 0 0 0-5.8 10.1l-.8 3.6 3.6-1a6.7 6.7 0 1 0 3-12.7Z", 1.45),
      svgElement("path", {
        fill: BADGE_INK,
        d: "M9.5 8.2c.3-.3.6-.3.8 0l1 1.5c.1.3.1.5-.1.7l-.6.6c.6 1 1.2 1.6 2.2 2.1l.7-.6c.2-.2.4-.2.7 0l1.5.8c.3.2.3.5.1.8-.5.7-1.2 1-2 .8-2.2-.7-4-2.4-4.7-4.7-.2-.8 0-1.5.4-2Z",
      }),
    );
  } else if (service === "ponto") {
    badge.append(
      svgElement("circle", { cx: 12, cy: 12, r: 6.5, fill: "none", stroke: BADGE_INK, "stroke-width": 1.65 }),
      badgeLine("M12 8.3V12l2.7 1.5"),
    );
  } else {
    badge.append(badgeLine("M6 13v-2a6 6 0 0 1 12 0v2m-10 2v-3H6v3zm10 0v-3h-2v3zm-2 1q0 2-4 2"));
  }
  return badge;
}

/** The animated Mochi used by the other pills, with a service badge. */
export function createServiceMochi(service: ServiceMochi, size = 26, playing = false): HTMLElement {
  const mochi = createMiniBot({ color: SERVICE_MOCHI_COLORS[service], state: "idle" }, size, SERVICE_MOCHI_IDS[service]);
  mochi.classList.add("service-mochi", `service-mochi--${service}`);
  mochi.classList.toggle("is-playing", playing && service === "spotify");
  mochi.setAttribute("aria-hidden", "true");
  mochi.append(serviceBadge(service));
  return mochi;
}
