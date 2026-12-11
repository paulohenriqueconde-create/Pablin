import { Bridge } from "../core/bridge";
import { State } from "../core/state";
import { MEDIA_LABELS } from "../core/whatsapp";
import { t, tl } from "../i18n/i18n";
import { h, svg } from "./dom";
import { ICONS } from "./icons";

type VisualKind = "image" | "sticker";

interface Picture {
  id: string;
  kind: VisualKind;
  button: HTMLButtonElement;
  img: HTMLImageElement;
  label: HTMLElement;
  url: string | null;
  visible: boolean;
  loading: boolean;
  failed: boolean;
}

const FORMATS = ["", "image/jpeg", "image/png", "image/webp", "image/gif"];

export function buildWhatsAppMedia(messages: HTMLElement, onViewerChange: () => void) {
  const full = h("img", { alt: "", draggable: "false", decoding: "async" });
  const status = h("span", { class: "wa-lightbox-status", role: "status" });
  const external = h("button", {
    type: "button", class: "icon-btn", title: tl("Open in the default viewer"), "aria-label": tl("Open in the default viewer"),
  }, svg(ICONS.arrowUpRight, 12));
  const close = h("button", {
    type: "button", class: "icon-btn", title: tl("Close"), "aria-label": tl("Close"),
  }, svg(ICONS.xmark, 11));
  const el = h("div", { class: "wa-lightbox", role: "dialog", "aria-label": tl("WhatsApp image preview") },
    full, status, h("div", { class: "wa-lightbox-actions" }, external, close));
  el.hidden = true;

  let chat: string | null = null;
  let ready: Promise<unknown> | null = null;
  let active: Picture | null = null;
  const pictures = new Map<string, Picture>();
  const thumbnails = new WeakMap<Element, Picture>();
  let observer: IntersectionObserver | null = null;

  function watch(picture: Picture) {
    if (typeof IntersectionObserver === "undefined") return;
    observer ??= new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        const picture = thumbnails.get(target);
        if (!picture || picture.button !== target || pictures.get(picture.id) !== picture) continue;
        picture.visible = isIntersecting;
        if (isIntersecting) void load(picture);
        else if (active !== picture) release(picture);
      }
    }, { root: messages });
    observer.observe(picture.button);
  }

  function stopWatching() {
    observer?.disconnect();
    observer = null;
  }

  function release(picture: Picture) {
    if (!picture.url) return;
    picture.img.removeAttribute("src");
    URL.revokeObjectURL(picture.url);
    picture.url = null;
    paintThumbnail(picture);
  }

  function paintThumbnail(picture: Picture) {
    picture.img.hidden = !picture.url;
    picture.label.hidden = !!picture.url;
    picture.label.textContent = picture.failed ? t("Media unavailable") : t(MEDIA_LABELS[picture.kind]);
    if (picture.url && picture.img.getAttribute("src") !== picture.url) picture.img.src = picture.url;
  }

  function paintViewer() {
    const url = active?.url;
    full.hidden = !url;
    if (!url) full.removeAttribute("src");
    else if (full.getAttribute("src") !== url) full.src = url;
    full.alt = active ? t(MEDIA_LABELS[active.kind]) : "";
    status.hidden = !!url;
    status.textContent = active?.failed ? t("Media unavailable") : t("Loading media…");
    external.hidden = State.os !== "windows";
    external.disabled = !url;
  }

  async function load(picture: Picture, retry = false) {
    if (picture.url || picture.loading || (picture.failed && !retry) || !chat) return;
    const request = ready;
    const openedChat = chat;
    const needed = () => ready === request && pictures.get(picture.id) === picture &&
      (picture.visible || active === picture);
    picture.loading = true;
    picture.failed = false;
    try {
      await request;
      if (!needed()) return;
      const result = await Bridge.whatsappMedia(openedChat, picture.id);
      if (needed()) {
        const data = result ? new Uint8Array(result) : null;
        const type = data && FORMATS[data[0]];
        if (type && data.length > 1) picture.url = URL.createObjectURL(new Blob([data.subarray(1)], { type }));
        else picture.failed = true;
      }
    } catch {
      if (needed()) picture.failed = true;
    } finally {
      picture.loading = false;
      if (pictures.get(picture.id) === picture) {
        paintThumbnail(picture);
        if (active === picture) paintViewer();
      }
    }
  }

  function dismiss(restoreFocus: boolean) {
    const previous = active;
    if (!previous) return false;
    active = null;
    el.hidden = true;
    full.removeAttribute("src");
    if (!previous.visible) release(previous);
    if (restoreFocus) previous.button.focus({ preventScroll: true });
    onViewerChange();
    return true;
  }

  close.addEventListener("click", () => dismiss(true));
  external.addEventListener("click", async () => {
    if (!chat || !active?.url) return;
    const picture = active;
    external.disabled = true;
    const opened = await Bridge.whatsappOpenMedia(chat, picture.id);
    if (active !== picture) return;
    external.disabled = false;
    if (!opened) {
      status.hidden = false;
      status.textContent = t("Could not open the image");
    }
  });

  return {
    el,
    get viewing() { return active !== null; },
    dismiss,
    start(id: string, opened: Promise<unknown>) {
      chat = id;
      ready = opened;
    },
    reset() {
      ready = null;
      chat = null;
      stopWatching();
      dismiss(false);
      for (const picture of pictures.values()) release(picture);
      pictures.clear();
    },
    keep(ids: Set<string> | undefined) {
      for (const [id, picture] of pictures) {
        if (ids?.has(id)) continue;
        if (picture === active) dismiss(false);
        observer?.unobserve(picture.button);
        release(picture);
        pictures.delete(id);
      }
      if (pictures.size === 0) stopWatching();
    },
    thumbnail(id: string, kind: VisualKind) {
      const recycled = pictures.get(id);
      if (recycled) {
        paintThumbnail(recycled);
        return recycled.button;
      }
      const img = h("img", { alt: "", draggable: "false", decoding: "async" });
      const label = h("span", {});
      const name = tl(MEDIA_LABELS[kind]);
      const button = h("button", { type: "button", class: `wa-thumbnail ${kind}`, title: name, "aria-label": name }, img, label);
      const picture: Picture = { id, kind, button, img, label, url: null, visible: false, loading: false, failed: false };
      pictures.set(id, picture);
      thumbnails.set(button, picture);
      watch(picture);
      img.addEventListener("error", () => {
        if (!picture.url) return;
        picture.failed = true;
        release(picture);
        if (active === picture) paintViewer();
      });
      button.addEventListener("click", () => {
        active = picture;
        el.hidden = false;
        void load(picture, true);
        paintViewer();
        close.focus({ preventScroll: true });
        onViewerChange();
      });
      paintThumbnail(picture);
      return button;
    },
  };
}
