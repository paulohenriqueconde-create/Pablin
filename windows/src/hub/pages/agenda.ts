import { buildAgenda } from "../../views/agenda";
import type { HubContext } from "../shell";

export function agendaPage(page: HTMLElement, ctx: HubContext) {
  const agenda = buildAgenda();
  page.append(agenda.el);
  ctx.onLeave = () => agenda.sync(false);
  ctx.onVisibilityChanged = () => agenda.sync(ctx.visible);
}
