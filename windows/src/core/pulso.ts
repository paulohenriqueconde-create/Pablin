import { t } from "../i18n/i18n";

export const PULSO_ORIGIN = "https://infraservices-pulse.webrota.com.br";
export type PulsoCredentialKind = "login" | "bearer" | "cookie";

export interface PulsoDevice {
  id: number;
  plate: string | null;
  serial: string | null;
  imei: string | null;
  model: string | null;
  status: string | null;
  statusLabel: string | null;
}

export interface PulsoDetail {
  device: PulsoDevice;
  lastSeen: string | null;
  last: {
    latitude: number | null;
    longitude: number | null;
    ignition: number | null;
    dateTime: string | null;
    receivedAt: string | null;
  } | null;
}

export function pulsoError(error: unknown): string {
  switch (error) {
    case "missingCredential": return t("Add a Pulso credential in Settings.");
    case "sessionExpired": return t("The Pulso session expired or access was denied. Update the credential in Settings.");
    case "invalidCredential": return t("Enter a valid token or session cookie.");
    case "invalidLogin": return t("Enter a valid Pulso username or email and password.");
    case "loginRejected": return t("Pulso rejected the login. Check your username and password.");
    case "credentialStore": return t("Windows could not access the Pulso credential.");
    case "invalidQuery": return t("Enter 2 to 80 characters to search Pulso.");
    case "noDevice": return t("Pulso could not find this tracker.");
    case "rateLimited": return t("Pulso is receiving too many requests. Try again in a moment.");
    case "invalidResponse": return t("Pulso returned an unexpected response.");
    default: return t("Could not connect to Pulso. Try again.");
  }
}
