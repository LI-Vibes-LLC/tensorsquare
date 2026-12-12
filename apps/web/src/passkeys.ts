import {
  browserSupportsWebAuthn,
  browserSupportsWebAuthnAutofill,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { api, ApiError } from './api';

// Passkeys in the browser (N1; server: apps/square-server/src/auth/passkeys.ts). The server hands out each ceremony's
// options and checks the answer; this asks the browser for the passkey in between.

export interface PasskeyView {
  id: string;
  name: string;
  rp_id: string;
  created_at: string;
  last_used_at: string | null;
  synced: boolean;
}

/**
 * Whether this page can use passkeys at all: the browser supports them and the page's address can have a passkey
 * domain (an IP address can't; plain http only on localhost).
 */
export function passkeysPossibleHere(): boolean {
  const { hostname: h, protocol } = window.location;
  if (!browserSupportsWebAuthn()) return false;
  if (h.startsWith('[') || h.includes(':') || /^[0-9.]+$/.test(h)) return false;
  return protocol === 'https:' || h === 'localhost';
}

export const autofillAvailable = (): Promise<boolean> => (passkeysPossibleHere() ? browserSupportsWebAuthnAutofill() : Promise.resolve(false));

/** The browser gave up or the person cancelled: nothing to report. */
export function cancelled(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name;
  return name === 'NotAllowedError' || name === 'AbortError';
}

/** A failure in words the owner can act on. */
export function passkeyError(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (cancelled(e)) return 'The passkey request was cancelled or ran out of time.';
  if ((e as { name?: string } | null)?.name === 'InvalidStateError') return 'This device already has a passkey for this Square at this address.';
  return 'The passkey didn’t work on this device. Try again, or use your password and code.';
}

/**
 * Signs in with a passkey; `autofill`: offered among the browser's saved sign-ins instead of a dialog. `stillWanted`,
 * asked just before the browser is, can withdraw an attempt overtaken meanwhile (QC2-2): starting a ceremony cancels any
 * other, so a late autofill must not cancel the owner's own dialog.
 */
export async function signInWithPasskey(autofill = false, stillWanted: () => boolean = () => true): Promise<{ csrf: string; used_recovery_code: boolean }> {
  const { options } = await api.post<{ options: PublicKeyCredentialRequestOptionsJSON }>('/passkeys/sign-in/options');
  if (!stillWanted()) throw Object.assign(new Error('Withdrawn.'), { name: 'AbortError' });
  const response = await startAuthentication({ optionsJSON: options, useBrowserAutofill: autofill });
  return api.post('/passkeys/sign-in', { response });
}

/** Proves who is signed in with a passkey tap (before adding another passkey). */
export async function confirmWithPasskey(): Promise<void> {
  const { options } = await api.post<{ options: PublicKeyCredentialRequestOptionsJSON }>('/passkeys/confirm/options');
  const response = await startAuthentication({ optionsJSON: options });
  await api.post('/passkeys/confirm', { response });
}

/** Adds a passkey for this address. The session must have proved who it is recently (CONFIRM_REQUIRED otherwise). */
export async function addPasskey(name: string): Promise<PasskeyView> {
  const { options } = await api.post<{ options: PublicKeyCredentialCreationOptionsJSON }>('/passkeys/register/options');
  const response = await startRegistration({ optionsJSON: options });
  return (await api.post<{ passkey: PasskeyView }>('/passkeys/register', { response, name })).passkey;
}

/** A default name for a new passkey: the kind of device it is being made on. */
export function deviceName(): string {
  const ua = navigator.userAgent;
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'This device';
  return `${device}, ${window.location.hostname}`;
}
