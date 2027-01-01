import { ApiClientError } from '@irexpro/api-client';
import type { AuthTokens, RegisterRequest } from '@irexpro/types';

// Same country/calling-code choices as web registration and server auth map.
export const REGISTRATION_COUNTRIES = [
  { code:'GH', name:'Ghana', callingCode:'+233', trunkZero:true },
  { code:'NG', name:'Nigeria', callingCode:'+234', trunkZero:true },
  { code:'GB', name:'United Kingdom', callingCode:'+44', trunkZero:true },
  { code:'US', name:'United States', callingCode:'+1', trunkZero:false },
  { code:'CA', name:'Canada', callingCode:'+1', trunkZero:false },
  { code:'ZA', name:'South Africa', callingCode:'+27', trunkZero:true },
  { code:'KE', name:'Kenya', callingCode:'+254', trunkZero:true },
  { code:'CI', name:"Côte d'Ivoire", callingCode:'+225', trunkZero:false },
  { code:'TG', name:'Togo', callingCode:'+228', trunkZero:false },
  { code:'BJ', name:'Benin', callingCode:'+229', trunkZero:false },
  { code:'BF', name:'Burkina Faso', callingCode:'+226', trunkZero:false },
  { code:'SL', name:'Sierra Leone', callingCode:'+232', trunkZero:true },
  { code:'LR', name:'Liberia', callingCode:'+231', trunkZero:true },
  { code:'AE', name:'United Arab Emirates', callingCode:'+971', trunkZero:true },
  { code:'IN', name:'India', callingCode:'+91', trunkZero:true },
  { code:'CN', name:'China', callingCode:'+86', trunkZero:true },
] as const;

export type RegistrationForm = {
  email: string; phone: string; password: string; countryCode: string; firstName: string; lastName: string;
};

type RegistrationResult = {ok: true; body: RegisterRequest} | {ok: false; message: string};
const invalid = (message: string): RegistrationResult => ({ok:false,message});

export function buildRegistrationRequest(form: RegistrationForm): RegistrationResult {
  const country = REGISTRATION_COUNTRIES.find(c => c.code === form.countryCode);
  const email = form.email.trim().toLowerCase();
  const firstName = form.firstName.trim();
  const lastName = form.lastName.trim();
  if (!country) return invalid('Choose your country.');
  if (!email && !form.phone.trim()) return invalid('Enter an email address, phone number, or both.');
  if (email && (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return invalid('Enter a valid email address.');
  }

  let phone: string | undefined;
  if (form.phone.trim()) {
    const cleaned = form.phone.replace(/[\s\-()]/g, '');
    if (/^\+[0-9]+$/.test(cleaned) || /^00[0-9]+$/.test(cleaned)) {
      phone = cleaned.startsWith('+') ? cleaned : '+' + cleaned.slice(2);
      if (!phone.startsWith(country.callingCode) || phone === country.callingCode) {
        return invalid('Use a phone number matching the selected country.');
      }
    } else if (/^[0-9]+$/.test(cleaned)) {
      if (cleaned.length > 10 && cleaned.startsWith(country.callingCode.slice(1))) {
        return invalid('Include + before the full country calling code, or enter the national number only.');
      }
      // National-number entry: remove one trunk zero only for countries with
      // that prefix. Do not discard leading zeroes from CI/BJ etc.
      const national = country.trunkZero ? cleaned.replace(/^0/, '') : cleaned;
      phone = country.callingCode + national;
    } else {
      return invalid('Enter a valid phone number without extra country prefixes.');
    }
    if (!/^\+[1-9][0-9]{6,14}$/.test(phone) || phone.length - country.callingCode.length < 6) {
      return invalid('Enter a valid phone number.');
    }
  }
  if (firstName.length > 100 || lastName.length > 100) return invalid('Names must be 100 characters or fewer.');
  const password = form.password;
  if (password.length < 8 || password.length > 128 || !/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])/.test(password)) {
    return invalid('Password must be 8–128 characters with uppercase, lowercase, a number and a special character (@$!%*?&).');
  }

  return {ok:true, body:{
    ...(email ? {email} : {}),
    ...(phone ? {phone} : {}),
    ...(firstName ? {firstName} : {}),
    ...(lastName ? {lastName} : {}),
    password,
    countryCode:country.code,
  }};
}

export function registrationError(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.statusCode === 409) return 'An account may already exist with these details. Sign in or reset your password.';
    if (error.statusCode === 429) return 'Too many attempts. Please try again later.';
    if (error.statusCode === 400 || error.statusCode === 422) return 'Check the information you entered and try again.';
  }
  return 'Registration could not be confirmed. Check your connection. If your account was created, sign in instead.';
}

type RegistrationSessionDependencies<T> = {
  saveTokens: (tokens:AuthTokens) => Promise<void>;
  setAccessToken: (token:string|null) => void;
  me: () => Promise<T>;
  clearTokens: () => Promise<void>;
};

/** Persist both native tokens, validate identity, only then hand over to AuthProvider. */
export async function establishRegistrationSession<T extends {id:string}>(tokens: AuthTokens, deps: RegistrationSessionDependencies<T>): Promise<T> {
  try {
    if (!tokens || typeof tokens.accessToken !== 'string' || !tokens.accessToken || typeof tokens.refreshToken !== 'string' || !tokens.refreshToken) {
      throw new Error('Invalid native token response');
    }
    await deps.saveTokens(tokens);
    deps.setAccessToken(tokens.accessToken);
    const user = await deps.me();
    if (!user || typeof user.id !== 'string' || !user.id) throw new Error('Invalid authenticated identity');
    return user;
  } catch {
    // Registration already returned success; do not repeat the register
    // mutation if secure storage or identity verification failed.
    deps.setAccessToken(null);
    await deps.clearTokens().catch(() => {});
    throw new Error('Account created, but sign-in could not be completed. Please sign in with your new account.');
  }
}
