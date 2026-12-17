export interface TaigaAccount {
  id: number;
  name: string;
}

export interface TaigaCard {
  kind: "userstories" | "tasks" | "issues";
  id: number;
  ref: number;
  title: string;
  status: "analysis" | "treatment";
  assignee: TaigaAccount | null;
  version: number;
}

export interface TaigaList {
  account: TaigaAccount;
  cards: TaigaCard[];
}

export interface TaigaDetail {
  card: TaigaCard;
  description: string;
  comments: { author: string; text: string; createdAt: string }[];
  attachments: { name: string; url: string }[];
  url: string;
}

export type TaigaFilter = "queue" | "mine" | "all";

export function taigaCardKey(card: Pick<TaigaCard, "kind" | "id">): string {
  return `${card.kind}:${card.id}`;
}

export function canClaimTaiga(card: TaigaCard, account: TaigaAccount): boolean {
  return card.status === "analysis" && (!card.assignee || card.assignee.id === account.id);
}

export function filterTaigaCards(cards: TaigaCard[], filter: TaigaFilter, account: TaigaAccount): TaigaCard[] {
  if (filter === "queue") return cards.filter((card) => card.status === "analysis");
  if (filter === "mine") return cards.filter((card) => card.assignee?.id === account.id);
  return cards;
}
