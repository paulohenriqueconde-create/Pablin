import { buildTaigaPanel } from "../../views/taiga";
import type { HubContext } from "../shell";

export function taigaPage(page: HTMLElement, ctx: HubContext) {
  const panel = buildTaigaPanel();
  page.append(panel.el);
  ctx.onVisibilityChanged = () => panel.sync(ctx.visible);
  ctx.onLeave = () => panel.sync(false);
}
