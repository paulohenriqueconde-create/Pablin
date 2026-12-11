export const PONTO_PILL_ID = "panel_ponto";

export interface PontoAccount {
  name: string;
  company: string | null;
  shift: string | null;
  periodOfWork: string | null;
  journeyRule: string | null;
  needPicture: boolean | null;
  needLocation: boolean | null;
}

export interface PontoStatus {
  account: PontoAccount;
  punches: string[];
  punchDetails?: PontoPunch[];
  worked: string | null;
  balance: string | null;
  shift: string | null;
}

export interface PontoPunch {
  time: string;
  nsr: string | null;
}

export interface PontoReceipt {
  nsr: string;
  localDate: string;
}
