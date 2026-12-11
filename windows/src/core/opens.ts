import { t } from "../i18n/i18n";

export type OpensCredentialKind = "login" | "jwt";
export type OpensCallAction = "answer" | "decline" | "hangup" | "survey";

export interface OpensCall {
  id: string;
  phase: "ringing" | "dialing" | "active";
  label: string;
  callbackExtension?: string;
  answerRequested?: boolean;
  autoAnswerFailed?: boolean;
  autoAnswerError?: "callControl" | "openPhone" | "callInputBlocked" | "callInputUnconfirmed";
}

export interface OpensState {
  extension: string | null;
  paused: boolean;
  onCall: boolean;
  pauseName: string | null;
  pauseStartedAt?: number | null;
  timeToday: number | null;
  limit: number | null;
  pauses: { id: string; name: string }[];
}

export function opensPauseElapsed(startedAt: number, now = Date.now()): string {
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
  const hours = Math.floor(elapsed / 3600);
  const minutes = Math.floor(elapsed / 60) % 60;
  const seconds = elapsed % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  const clock = `${pad(minutes)}:${pad(seconds)}`;
  return hours > 0 ? `${pad(hours)}:${clock}` : clock;
}

export function opensError(error: unknown): string {
  if (error && typeof error === "object" && "dialHttp" in error) {
    const reply = error.dialHttp;
    if (reply && typeof reply === "object" && "status" in reply && typeof reply.status === "number") {
      const message = "unconfirmed" in reply && reply.unconfirmed
        ? t("Opens did not confirm the call. Check your extension before dialing again.")
        : t("Opens rejected the request. Check your account permissions.");
      return `${message} (HTTP ${reply.status})`;
    }
  }
  switch (error) {
    case "missingCredential": return t("Add an Opens credential in Settings.");
    case "invalidCredential": return t("Enter valid Opens credentials.");
    case "credentialStore": return t("Windows could not access the Opens credential.");
    case "loginRejected": return t("Opens rejected the email or password.");
    case "tokenRequired": return t("Finish signing in on Opens and use JWT Token mode.");
    case "sessionExpired": return t("The Opens session is expired or access was denied. Check the saved credential.");
    case "invalidResponse": return t("Opens returned an unexpected response.");
    case "rateLimited": return t("Opens is receiving too many requests. Try again in a moment.");
    case "requestRejected": return t("Opens rejected the request. Check your account permissions.");
    case "invalidPause": return t("Select an Opens pause reason.");
    case "missingExtension": return t("Set an Opens extension in Settings.");
    case "invalidNumber": return t("Enter a phone number with 3 to 20 digits.");
    case "dialUnconfirmed": return t("Opens did not confirm the call. Check your extension before dialing again.");
    case "callChanged": return t("This Opens call is no longer available.");
    case "openPhone": return t("Open the Opens webphone and try again.");
    case "callControl": return t("The Opens call control was not found. Use the webphone.");
    case "callInputUnconfirmed": return t("Check the Opens webphone before trying this action again.");
    case "callInputBlocked": return t("Windows could not activate the Opens call control. Keep the webphone visible.");
    case "surveyUnavailable": return t("The Opens webphone does not offer a survey for this call.");
    default: return t("Could not connect to Opens. Try again.");
  }
}
