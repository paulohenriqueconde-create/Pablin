import { Bridge, onEvent } from "../core/bridge";
import type { PontoAccount, PontoReceipt, PontoStatus } from "../core/ponto";
import { createServiceMochi } from "../mochi/service-bots";
import { h, svg } from "./dom";
import { ICONS } from "./icons";

export interface PontoCard {
  el: HTMLElement;
  sync(active: boolean): void;
}

const localTime = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const localDate = new Intl.DateTimeFormat("pt-BR", { weekday: "long", day: "numeric", month: "long" });

type Feedback = { text: string; kind: "error" | "success" };
type PendingRequest = { session: number };
type LocationRequest = { session: number; geo: Geolocation; watch: number | null };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requiresAccount(error: string): boolean {
  return error.startsWith("Conecte sua conta do Ponto Meu")
    || error.startsWith("A sessão do Ponto Meu expirou")
    || error.startsWith("A conta do Ponto Meu mudou")
    || error.startsWith("O Ponto Meu recusou o acesso");
}

export function buildPontoCard({ holdOpen, keyboard }: {
  holdOpen?(on: boolean): void;
  keyboard?(on: boolean): void;
} = {}): PontoCard {
  const clock = h("time", { class: "ponto-clock" });
  const date = h("span", { class: "ponto-date" });
  const avatar = h("span", { class: "ponto-avatar", "aria-hidden": "true" });
  const account = h("strong", { class: "ponto-account" });
  const identity = h("div", { class: "ponto-identity" }, avatar, account);
  const refresh = h("button", {
    type: "button", class: "ponto-quiet", title: "Atualizar situação", "aria-label": "Atualizar situação",
    onclick: () => void loadStatus(),
  }, svg(ICONS.refresh, 14, { stroke: 2 }));
  const header = h("header", { class: "ponto-heading" }, createServiceMochi("ponto", 18),
    h("strong", { text: "Ponto Meu" }));

  const punches = h("ul", { class: "ponto-punches", "aria-label": "Batidas de hoje" });
  const empty = h("p", { class: "ponto-empty", text: "Nenhuma batida registrada hoje" });
  const period = h("span", { class: "ponto-period" });
  const agenda = h("div", { class: "ponto-agenda" }, clock, date, period, punches, empty);

  const video = h("video", { class: "ponto-video", "aria-label": "Prévia da câmera" });
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  video.addEventListener("loadeddata", render);
  const photoStill = h("img", { class: "ponto-photo-still", alt: "Foto capturada para o registro" });
  const flash = h("span", { class: "ponto-camera-flash", "aria-hidden": "true" });
  const frame = h("div", { class: "ponto-camera-frame" }, video, photoStill, flash);
  flash.addEventListener("animationend", () => frame.classList.remove("is-flashing"));
  const confirm = h("button", { type: "button", class: "ponto-primary", text: "Confirmar Batida", onclick: capturePhoto });
  const switchCamera = h("button", { type: "button", class: "ponto-quiet", text: "Trocar câmera", onclick: nextCamera });
  const cancel = h("button", { type: "button", class: "ponto-quiet", text: "Cancelar", onclick: cancelRegistration });
  const preview = h("div", { class: "ponto-preview" }, frame,
    h("div", { class: "ponto-preview-actions" }, confirm, switchCamera, cancel));

  const register = h("button", { type: "button", class: "ponto-primary", text: "Registrar Ponto", onclick: () => void startCamera() });
  const settings = h("button", {
    type: "button", class: "ponto-primary", text: "Configurar Ponto Meu",
    onclick: () => void Bridge.openSettingsWindow("ponto"),
  });
  const actions = h("div", { class: "ponto-actions" }, register, settings, refresh);
  const overview = h("div", { class: "ponto-overview" }, identity, agenda, actions);
  const note = h("p", { class: "ponto-note", role: "status", "aria-live": "polite" });
  const el = h("section", { class: "int-card ponto-card", lang: "pt-BR", "aria-label": "Ponto Meu" },
    header, overview, preview, note);

  let selected = false;
  let visible = false;
  let session = 0;
  let clockTimer: number | null = null;
  let profile: PontoAccount | null = null;
  let status: PontoStatus | null = null;
  let statusRequest = 0;
  let statusLoading = false;
  let statusError = "";
  let disconnected = false;
  let feedback: Feedback | null = null;
  let cameraRequest: PendingRequest | null = null;
  let camera: MediaStream | null = null;
  let cameraIds: string[] = [];
  let activeCameraId: string | null = null;
  let photo: string | undefined;
  let location: LocationRequest | null = null;
  let submitting = false;
  let holding = false;
  let takingKeys = false;
  let accountListener: AbortController | null = null;

  function isVisible() {
    return visible && el.isConnected && !document.hidden;
  }

  function updateClock() {
    const now = new Date();
    clock.textContent = localTime.format(now);
    clock.dateTime = now.toISOString();
    date.textContent = localDate.format(now);
  }

  function stopClock() {
    if (clockTimer === null) return;
    window.clearTimeout(clockTimer);
    clockTimer = null;
  }

  function syncClock() {
    if (!isVisible() || overview.hidden) return stopClock();
    if (clockTimer !== null) return;
    updateClock();
    clockTimer = window.setTimeout(() => {
      clockTimer = null;
      syncClock();
    }, 1_000 - Date.now() % 1_000);
  }

  function renderStatus() {
    const holder = profile;
    identity.hidden = !holder;
    avatar.textContent = holder?.name.trim().split(/\s+/).slice(0, 2).map((part) => Array.from(part)[0]).join("").toLocaleUpperCase("pt-BR") ?? "";
    account.textContent = holder?.name ?? "";
    account.title = account.textContent;
    period.textContent = holder?.periodOfWork ?? "";
    period.title = period.textContent;
    period.hidden = !period.textContent;
    const marks = status?.punchDetails ?? status?.punches.map(time => ({ time, nsr: null })) ?? [];
    punches.replaceChildren(...marks.map(({ time, nsr }) => h("li", {
      text: time,
      title: nsr ? `NSR ${nsr}` : undefined,
      "data-nsr": nsr ?? undefined,
    })));
    punches.hidden = marks.length === 0;
    empty.hidden = !status || marks.length > 0;
  }

  function render() {
    const capturing = cameraRequest !== null || camera !== null;
    const locating = location !== null;
    const busy = capturing || locating || submitting;
    overview.hidden = capturing || locating;
    preview.hidden = !capturing && !locating;
    video.hidden = !capturing;
    photoStill.hidden = !locating || !photo;
    confirm.hidden = locating;
    confirm.disabled = camera === null || video.videoWidth === 0;
    switchCamera.hidden = !camera || cameraIds.length < 2;
    refresh.disabled = statusLoading || busy;
    register.hidden = !profile;
    register.disabled = busy || statusLoading;
    settings.hidden = !disconnected || statusLoading || busy;
    const pending = cameraRequest ? "Abrindo câmera…" : locating ? "Obtendo localização…" : submitting ? "Registrando ponto…" : "";
    const message = pending || feedback?.text || (statusLoading ? "Consultando marcações…" : statusError);
    if (note.textContent !== message) note.textContent = message;
    note.hidden = !message;
    note.dataset.kind = pending ? "" : feedback?.kind ?? (statusError && !statusLoading ? "error" : "");
    const nextHold = isVisible() && busy;
    if (nextHold !== holding) {
      holding = nextHold;
      holdOpen?.(nextHold);
    }
    const nextKeys = nextHold && (capturing || locating);
    if (nextKeys !== takingKeys) {
      takingKeys = nextKeys;
      keyboard?.(nextKeys);
    }
    syncClock();
  }

  async function loadStatus() {
    if (!isVisible() || statusLoading) return;
    const mine = ++statusRequest;
    statusLoading = true;
    statusError = "";
    render();
    try {
      const next = await Bridge.pontoGetStatus();
      if (mine !== statusRequest || !isVisible()) return;
      if (!next) throw new Error("unavailable");
      status = next;
      profile = next.account;
      disconnected = false;
      renderStatus();
    } catch (error) {
      if (mine !== statusRequest || !isVisible()) return;
      status = null;
      const reason = errorMessage(error);
      disconnected = requiresAccount(reason);
      const saved = disconnected ? null : await Bridge.pontoAccount().catch(() => null);
      if (mine !== statusRequest || !isVisible()) return;
      profile = saved;
      statusError = disconnected ? "Conecte sua conta do Ponto Meu nas configurações."
        : "Não foi possível consultar o ponto. Tente atualizar.";
      renderStatus();
    } finally {
      if (mine === statusRequest) {
        statusLoading = false;
        render();
      }
    }
  }

  function showError(text: string) {
    feedback = { kind: "error", text };
    render();
  }

  function stopCamera() {
    cameraRequest = null;
    const stream = camera;
    camera = null;
    stream?.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
  }

  async function startCamera(deviceId?: string) {
    if (!isVisible() || !profile || statusLoading || camera || cameraRequest || location || submitting) return;
    const devices = navigator.mediaDevices;
    if (!window.isSecureContext || !devices?.getUserMedia) {
      showError("A câmera não está disponível neste ambiente. Abra o Ponto Meu para registrar sua batida.");
      return;
    }
    const request = { session };
    cameraRequest = request;
    feedback = null;
    render();
    if (cameraRequest !== request || !isVisible()) return;
    cancel.focus({ preventScroll: true });
    let acquired: MediaStream | null = null;
    try {
      const stream = await devices.getUserMedia({
        audio: false, video: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: "user" } }),
          width: { ideal: 640 }, height: { ideal: 480 },
        },
      });
      acquired = stream;
      if (cameraRequest !== request || session !== request.session || !isVisible()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      cameraRequest = null;
      camera = stream;
      video.srcObject = stream;
      const tracks = stream.getVideoTracks();
      activeCameraId = tracks[0]?.getSettings().deviceId ?? deviceId ?? null;
      for (const track of tracks) {
        track.addEventListener("ended", () => {
          if (camera !== stream) return;
          stopCamera();
          showError("A câmera foi desconectada. Tente abrir a câmera novamente.");
        }, { once: true });
      }
      render();
      void devices.enumerateDevices().then((list) => {
        if (camera !== stream || !isVisible()) return;
        cameraIds = [...new Set(list.filter((device) => device.kind === "videoinput" && device.deviceId).map((device) => device.deviceId))];
        render();
      }, () => {});
      try {
        await video.play();
      } catch {
        if (camera !== stream) return;
        stopCamera();
        showError("Não foi possível mostrar a câmera. Tente abrir a câmera novamente.");
      }
    } catch (error) {
      if (cameraRequest !== request && (!acquired || camera !== acquired)) return;
      stopCamera();
      if (!isVisible()) return;
      const denied = error instanceof DOMException && error.name === "NotAllowedError";
      showError(denied ? "Permita o acesso à câmera para registrar o ponto." : "Não foi possível abrir a câmera. Confira se ela está disponível.");
    }
  }

  function nextCamera() {
    if (!isVisible() || !camera || cameraIds.length < 2) return;
    const current = activeCameraId ? cameraIds.indexOf(activeCameraId) : -1;
    const next = cameraIds[(current + 1) % cameraIds.length];
    stopCamera();
    void startCamera(next);
  }

  function capturePhoto() {
    if (!isVisible() || !camera || !video.videoWidth || !video.videoHeight) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("camera capture unavailable");
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      stopCamera();
      const prefix = "data:image/jpeg;base64,";
      const photoLimit = 1024 * 1024;
      let encoded = "";
      for (const quality of [0.82, 0.58, 0.35, 0.19]) {
        const candidate = canvas.toDataURL("image/jpeg", quality);
        const padding = candidate.endsWith("==") ? 2 : candidate.endsWith("=") ? 1 : 0;
        if (candidate.startsWith(prefix) && (candidate.length - prefix.length) * 3 / 4 - padding <= photoLimit) {
          encoded = candidate;
          break;
        }
      }
      if (!encoded) {
        showError("A foto excedeu o limite de 1 MB. Tente outra câmera.");
        register.focus({ preventScroll: true });
        return;
      }
      photo = encoded.slice(prefix.length);
      photoStill.src = encoded;
      frame.classList.add("is-flashing");
    } catch {
      stopCamera();
      clearPhoto();
      showError("Não foi possível capturar a foto. Tente novamente.");
      register.focus({ preventScroll: true });
      return;
    }
    requestLocation();
  }

  function clearPhoto() {
    photo = undefined;
    photoStill.removeAttribute("src");
    frame.classList.remove("is-flashing");
  }

  function cancelRegistration() {
    stopCamera();
    stopLocation();
    cameraIds = [];
    activeCameraId = null;
    clearPhoto();
    feedback = null;
    render();
    register.focus({ preventScroll: true });
  }

  function stopLocation() {
    const request = location;
    location = null;
    if (request?.watch != null) request.geo.clearWatch(request.watch);
  }

  function requestLocation() {
    if (!isVisible() || !profile || !photo || statusLoading || location || submitting) {
      clearPhoto();
      render();
      return;
    }
    const geo = navigator.geolocation;
    if (!window.isSecureContext || !geo) {
      clearPhoto();
      showError("A localização do dispositivo não está disponível neste ambiente. O ponto não foi registrado.");
      return;
    }
    const request: LocationRequest = { session, geo, watch: null };
    location = request;
    feedback = null;
    render();
    if (!isVisible() || location !== request) return;
    cancel.focus({ preventScroll: true });
    try {
      // Cancel on the first fix, on error, or when leaving the capture.
      request.watch = geo.watchPosition(({ coords: { latitude, longitude } }) => {
        if (!isVisible() || location !== request || session !== request.session) return;
        stopLocation();
        if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
          clearPhoto();
          showError("O dispositivo não informou uma localização válida. O ponto não foi registrado.");
          return;
        }
        void submit(latitude, longitude);
      }, (error) => {
        if (!isVisible() || location !== request || session !== request.session) return;
        stopLocation();
        clearPhoto();
        if (error.code === error.PERMISSION_DENIED) {
          showError("Permita o acesso à localização do dispositivo para registrar o ponto.");
        } else if (error.code === error.TIMEOUT) {
          showError("A localização demorou para responder. Tente registrar novamente.");
        } else {
          showError("Não foi possível obter a localização do dispositivo. O ponto não foi registrado.");
        }
      }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 });
    } catch {
      stopLocation();
      clearPhoto();
      showError("Não foi possível acessar a localização do dispositivo. O ponto não foi registrado.");
    }
  }

  async function submit(latitude: number, longitude: number) {
    if (!isVisible() || submitting || !photo) return;
    const mine = session;
    const photoBase64 = photo;
    clearPhoto();
    submitting = true;
    render();
    let receipt: PontoReceipt | null = null;
    try {
      if (mine !== session || !isVisible()) return;
      receipt = await Bridge.pontoRegister(latitude, longitude, photoBase64);
      if (!receipt) throw new Error("receipt unavailable");
      if (mine === session && isVisible()) {
        feedback = { kind: "success", text: `Ponto registrado · NSR ${receipt.nsr} · ${receipt.localDate}` };
      }
    } catch (error) {
      if (mine === session && isVisible()) {
        const reason = errorMessage(error);
        if (requiresAccount(reason)) {
          profile = null;
          status = null;
          disconnected = true;
          renderStatus();
        }
        const text = disconnected ? "Conecte sua conta do Ponto Meu nas configurações."
          : reason.startsWith("O Ponto Meu recusou o registro") ? "O Ponto Meu recusou o registro."
            : "Não foi possível confirmar o registro. Confira suas marcações antes de tentar novamente.";
        feedback = { kind: "error", text };
      }
    } finally {
      submitting = false;
      render();
      if (receipt && mine === session && isVisible()) void loadStatus();
    }
  }

  function clearSession() {
    stopLocation();
    stopCamera();
    cameraIds = [];
    activeCameraId = null;
    clearPhoto();
    statusRequest++;
    profile = null;
    status = null;
    statusLoading = false;
    statusError = "";
    disconnected = false;
    feedback = null;
    renderStatus();
  }

  function updateActivity() {
    const next = selected && !document.hidden;
    if (next === visible) return;
    visible = next;
    session++;
    if (visible) {
      render();
      const listener = new AbortController();
      accountListener = listener;
      void onEvent("ponto-account-changed", () => {
        session++;
        clearSession();
        statusError = "A conta mudou. Atualize o painel para consultar suas marcações.";
        render();
      }, listener.signal).catch(() => {}).finally(() => {
        if (!listener.signal.aborted && !statusError) void loadStatus();
      });
    } else {
      accountListener?.abort();
      accountListener = null;
      clearSession();
      render();
    }
  }

  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !takingKeys) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    cancelRegistration();
  }, true);
  document.addEventListener?.("visibilitychange", updateActivity);
  window.addEventListener?.("pagehide", () => sync(false));

  function sync(active: boolean) {
    selected = active;
    updateActivity();
  }

  renderStatus();
  render();
  return { el, sync };
}
