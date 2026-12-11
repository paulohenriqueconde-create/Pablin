const NS = "http://www.w3.org/2000/svg";

/** Accessory for the same Canvas Mochi in its compact and expanded poses. */
export function buildHeadset(): SVGSVGElement {
  const el = document.createElementNS(NS, "svg");
  el.classList.add("mochi-headset");
  el.setAttribute("viewBox", "0 0 100 80");
  el.setAttribute("aria-hidden", "true");

  function path(className: string, d: string) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("class", className);
    p.setAttribute("d", d);
    el.append(p);
  }

  path("headset-waves", "M15 39Q10 46 15 53M10 35Q3 46 10 57M85 39Q90 46 85 53M90 35Q97 46 90 57");
  path("headset-band", "M22 45V35C22 17 34 12 50 12S78 17 78 35V45");
  path("headset-cups", "M19 37h6q3 0 3 3v13q0 3-3 3h-6q-3 0-3-3V40q0-3 3-3zM75 37h6q3 0 3 3v13q0 3-3 3h-6q-3 0-3-3V40q0-3 3-3z");
  path("headset-mic", "M78 53q-2 12-15 13h-7m-3 0h4");
  return el;
}
