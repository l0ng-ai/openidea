import { hasMachineRoute } from "./tauriCore";

/**
 * Whether this window runs in the phone app (`mobile/`): a phone build, or commands routed
 * to a paired desktop from the phone.
 */
export function isPhoneApp(): boolean {
  return Boolean(import.meta.env.VITE_OPENIDEA_PHONE) || hasMachineRoute();
}
