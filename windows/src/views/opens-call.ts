import { t, tl } from "../i18n/i18n";
import { actOnOpensCall, OpensCalls } from "../island/opens";
import { h } from "./dom";

export function buildOpensIncomingCall(compact: boolean) {
  const caller = h("span", { class: "opens-caller" });
  const answer = h("button", { type: "button", class: "opens-pickup" }, tl("Answer call"));
  const decline = h("button", { type: "button", class: "opens-decline" }, tl("Decline call"));
  const detail = h("div", { class: "opens-call-label" },
    compact ? null : h("b", {}, tl("Incoming call")), caller);
  const el = h("div", { class: compact ? "opens-incoming opens-incoming-compact" : "opens-incoming", hidden: true },
    detail, answer, decline);
  const actions = [[answer, "answer"], [decline, "decline"]] as const;
  for (const [button, action] of actions) {
    button.addEventListener("pointerdown", (event) => event.stopPropagation());
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      void actOnOpensCall(action === "decline" && OpensCalls.call?.callbackExtension ? "hangup" : action);
    });
  }

  return {
    el,
    sync(visible: boolean) {
      el.hidden = !visible;
      if (!visible) return;
      const who = OpensCalls.call?.label || (compact ? t("Incoming call") : "");
      const text = compact && OpensCalls.error ? OpensCalls.error : who;
      if (caller.textContent !== text) caller.textContent = text;
      caller.title = text;
      decline.textContent = OpensCalls.call?.callbackExtension ? t("Hang up") : t("Decline call");
      answer.disabled = OpensCalls.pending || !!OpensCalls.call?.answerRequested;
      decline.disabled = OpensCalls.pending;
    },
  };
}
