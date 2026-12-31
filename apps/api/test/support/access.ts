import { AuthService } from "../../src/auth/auth.service";
import { type TestApp } from "./test-app";

/** M81: the authenticator code used last is forgotten: the tests ask for codes more often than one changes. */
export function forgetCode(api: TestApp): void {
  const auth: unknown = api.app.get(AuthService);
  (auth as { lastAcceptedTotp: string | null }).lastAcceptedTotp = null;
}
