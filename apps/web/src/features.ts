// What this Square offers, from GET /api/v1/session once signed in. N2: Google may be switched off
// (TS_GOOGLE), and then no screen offers, sets up or mentions Gmail, Drive, Calendar or their collection. TensorHall (H0):
// on only where the operator allows it (TS_HALL) and the owner hasn't turned it off; off, nothing names it.

let google = false;
let hall = false;
let hallAllowed = false;

export function setFeatures(f: { google?: boolean; hall?: boolean; hall_allowed?: boolean } | null | undefined): void {
  google = f?.google === true;
  hall = f?.hall === true;
  hallAllowed = f?.hall_allowed === true;
}

/** Whether the Google connection (Gmail, Drive, Calendar for TensorBank) is offered on this Square. */
export const googleOn = (): boolean => google;

/** Whether TensorHall is on for this Square: its tab, screens and places. */
export const hallOn = (): boolean => hall;

/** Whether the owner may turn TensorHall on or off here (the operator allows it): its switch in Settings. */
export const hallAllowedHere = (): boolean => hallAllowed;

/** Asks the app to read the session again (its features changed: the Hall switched on or off). */
export const SESSION_EVENT = 'ts:session';
export function refreshSession(): void {
  window.dispatchEvent(new Event(SESSION_EVENT));
}
