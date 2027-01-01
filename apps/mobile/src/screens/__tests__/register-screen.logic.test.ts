import { buildRegistrationRequest, registrationError, establishRegistrationSession } from '../register-screen.logic';
import { ApiClientError } from '@irexpro/api-client';

const valid = { email: ' ', phone: '', countryCode: 'GH', firstName: ' Ama ', lastName: '', password: 'Strong@123' };
test('email-only, phone-only and both are supported with no empty contact fields', () => {
  expect(buildRegistrationRequest({...valid,email:' AMA@example.com '})).toEqual({
    ok:true, body:{email:'ama@example.com',countryCode:'GH',firstName:'Ama',password:'Strong@123'},
  });
  expect(buildRegistrationRequest({...valid,phone:'024 123 4567'})).toEqual({
    ok:true, body:{phone:'+233241234567',countryCode:'GH',firstName:'Ama',password:'Strong@123'},
  });
  expect(buildRegistrationRequest({...valid,phone:'+233 24 123 4567',email:'ama@example.com'})).toEqual({
    ok:true, body:{email:'ama@example.com',phone:'+233241234567',countryCode:'GH',firstName:'Ama',password:'Strong@123'},
  });
});
test('preserves significant local zeros and never double-prepends a country prefix', () => {
  expect(buildRegistrationRequest({...valid,countryCode:'CI',phone:'07 01 02 03 04'})).toMatchObject({ok:true,body:{phone:'+2250701020304'}});
  expect(buildRegistrationRequest({...valid,phone:'00233 24 123 4567'})).toMatchObject({ok:true,body:{phone:'+233241234567'}});
  expect(buildRegistrationRequest({...valid,phone:'+233+233241234567'}).ok).toBe(false);
  expect(buildRegistrationRequest({...valid,phone:'233241234567'}).ok).toBe(false);
  expect(buildRegistrationRequest({...valid,phone:'+442012345678'}).ok).toBe(false);
});
test.each([
  valid,
  {...valid,email:'not-an-email'},
  {...valid,phone:'a1234567'},
  {...valid,phone:'0123'},
  {...valid,email:'a@example.com',countryCode:'XX'},
  {...valid,email:'a@example.com',password:'weak1234'},
  {...valid,email:'a@example.com',firstName:'x'.repeat(101)},
])('rejects malformed or incomplete registration', form => {
  expect(buildRegistrationRequest(form).ok).toBe(false);
});
test('native session is securely persisted and identity checked before exposing account', async () => {
  const calls:string[]=[];
  const session = {accessToken:'test-access',refreshToken:'test-refresh'};
  const deps = {
    saveTokens: jest.fn(async () => {calls.push('persist')}),
    setAccessToken: jest.fn((token:string|null) => {calls.push(token ? 'bearer' : 'clear')}),
    me: jest.fn(async () => {calls.push('identity');return {id:'test-id'};}),
    clearTokens: jest.fn(async () => {calls.push('delete')}),
  };
  await expect(establishRegistrationSession(session,deps)).resolves.toEqual({id:'test-id'});
  expect(calls).toEqual(['persist','bearer','identity']);
  deps.me.mockRejectedValueOnce(new Error('sensitive token or provider error'));
  await expect(establishRegistrationSession(session,deps)).rejects.toThrow('Account created');
  expect(calls.slice(-2)).toEqual(['clear','delete']);
  deps.me.mockResolvedValueOnce({id:''});
  await expect(establishRegistrationSession(session,deps)).rejects.toThrow('Account created');
});
test('sanitizes duplicate, throttling and network errors without leaking submitted details', () => {
  expect(registrationError(new ApiClientError(409, 'secret@example.com'))).toMatch(/sign in/i);
  expect(registrationError(new ApiClientError(429, 'sensitive'))).toMatch(/too many/i);
  expect(registrationError(new Error('private server payload'))).not.toContain('private');
});
