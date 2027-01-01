import { useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { AuthUser } from '@irexpro/types';
import { api, setAccessToken } from '@/lib/api';
import { clearTokens, saveTokens } from '@/lib/secure-storage';
import { useThemedStyles } from '@/lib/use-native-theme';
import { ActionButton, Banner, Card, LabeledInput, SectionHeader, palette } from '@/components/ui';
import {
  buildRegistrationRequest,
  establishRegistrationSession,
  registrationError,
  REGISTRATION_COUNTRIES,
} from './register-screen.logic';

export default function RegisterScreen({
  onBack,
  onRegistered,
}: {
  onBack: () => void;
  onRegistered: (user: AuthUser, accessToken: string) => void;
}) {
  const styles = useThemedStyles(baseStyles);
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [countryCode, setCountryCode] = useState<string>('GH');
  const [countryOpen, setCountryOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string|null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(false);
  const inFlight = useRef(false);
  const registrationCompleted = useRef(false);

  const country = REGISTRATION_COUNTRIES.find(c => c.code === countryCode)!;
  const query = search.trim().toLowerCase();
  const filtered = REGISTRATION_COUNTRIES.filter(c =>
    c.name.toLowerCase().includes(query) || c.code.toLowerCase().includes(query) || c.callingCode.includes(query));

  async function submit() {
    if (inFlight.current || registrationCompleted.current) return;
    const result = buildRegistrationRequest({email,phone,password,firstName,lastName,countryCode});
    if (!result.ok) {
      setError(result.message);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setCountryOpen(false);
    setError(null);
    try {
      const tokens = await api.register(result.body);
      registrationCompleted.current = true;
      setCreated(true);
      setPassword('');
      try {
        const user = await establishRegistrationSession(tokens, {saveTokens,setAccessToken,me: () => api.me(),clearTokens});
        onRegistered(user, tokens.accessToken);
      } catch {
        setError('Account created, but sign-in could not be completed. Please sign in with your new account.');
      }
    } catch (requestError) {
      setError(registrationError(requestError));
      setPassword('');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={styles.container} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.brand}>IREXPRO · CREATE ACCOUNT</Text>
        <Text accessibilityRole="header" style={styles.title}>Create your account</Text>
        <Text style={styles.subtitle}>Register with email, phone or both. Creating an account does not start trading.</Text>
        {error ? <Banner variant="error">{error}</Banner> : null}
        <Card>
          <SectionHeader title="Personal details" description="Provide your name if you wish, and choose your country." />
          <LabeledInput label="First name (optional)" value={firstName} onChangeText={setFirstName} autoCapitalize="words" autoComplete="given-name" maxLength={100} editable={!busy && !created} />
          <LabeledInput label="Last name (optional)" value={lastName} onChangeText={setLastName} autoCapitalize="words" autoComplete="family-name" maxLength={100} editable={!busy && !created} />
          <Text style={styles.label}>Country</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={`Country: ${country.name}, ${country.callingCode}`} accessibilityState={{expanded:countryOpen,disabled:busy||created}} disabled={busy||created}
            style={styles.countryButton} onPress={() => {setCountryOpen(v => !v);setSearch('');}}>
            <Text style={styles.countryText}>{country.name} ({country.callingCode})</Text>
            <Text style={styles.countryHint}>{countryOpen ? 'Hide ▲' : 'Choose ▼'}</Text>
          </Pressable>
          {countryOpen ? (
            <View style={styles.countryList}>
              <LabeledInput label="Search country or code" value={search} onChangeText={setSearch} autoCapitalize="none" />
              {filtered.map(option => (
                <Pressable key={option.code} accessibilityRole="radio" accessibilityState={{checked:option.code === countryCode}}
                  accessibilityLabel={`${option.name} ${option.callingCode}`} style={styles.countryRow}
                  onPress={() => {setCountryCode(option.code);setCountryOpen(false);setSearch('');}}>
                  <Text style={styles.countryText}>{option.name}</Text>
                  <Text style={styles.countryHint}>{option.callingCode}{option.code === countryCode ? ' ✓' : ''}</Text>
                </Pressable>
              ))}
              {!filtered.length && <Text style={styles.helper}>No matching countries.</Text>}
            </View>
          ) : null}
        </Card>
        <Card>
          <SectionHeader title="Contact details" description="At least one contact is required. Verify it after registration." />
          <LabeledInput label="Email (optional if phone provided)" value={email} onChangeText={setEmail} placeholder="you@example.com" keyboardType="email-address" autoCapitalize="none" autoCorrect={false} autoComplete="email" maxLength={255} editable={!busy&&!created} />
          <LabeledInput label="Phone (optional if email provided)" value={phone} onChangeText={setPhone} placeholder="24 123 4567" keyboardType="phone-pad" autoComplete="tel" maxLength={30} editable={!busy&&!created} />
          <Text style={styles.helper}>Enter your national number without {country.callingCode}, or include the full international prefix.</Text>
        </Card>
        <Card>
          <SectionHeader title="Secure your account" description="8–128 characters with uppercase, lowercase, a number and a special character (@$!%*?&)." />
          <LabeledInput label="Password" value={password} onChangeText={setPassword} placeholder="Create a password" secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete="new-password" textContentType="newPassword" maxLength={128} editable={!busy&&!created} />
        </Card>
        <ActionButton label="Create account" busyLabel="Creating account…" busy={busy} disabled={created} onPress={() => void submit()} />
        <ActionButton label="Already have an account? Log in" secondary disabled={busy} onPress={onBack} />
        <Text style={styles.helper}>After registration, verify your contact, complete your trader profile and disclosures, then connect a broker. Trading remains subject to server checks.</Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const baseStyles = StyleSheet.create({
  container: {flex:1, backgroundColor:palette.bg},
  content: {padding:20, paddingBottom:40, width:'100%', maxWidth:650, alignSelf:'center'},
  brand:{color:palette.accent,fontSize:11,fontWeight:'800',letterSpacing:1.2,marginBottom:8},
  title:{color:palette.text,fontSize:27,fontWeight:'800'},
  subtitle:{color:palette.muted,fontSize:14,lineHeight:21,marginTop:7,marginBottom:18},
  label:{color:palette.body,fontWeight:'600',fontSize:13,marginBottom:6},
  countryButton:{flexDirection:'row',alignItems:'center',justifyContent:'space-between',padding:14,minHeight:48,borderWidth:1,borderColor:palette.inputBorder,borderRadius:10,backgroundColor:palette.input,gap:10},
  countryText:{color:palette.text,fontSize:14,flexShrink:1},
  countryHint:{color:palette.muted,fontSize:12},
  countryList:{paddingTop:12},
  countryRow:{minHeight:44,flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:10,borderBottomWidth:1,borderColor:palette.cardBorder,paddingVertical:9},
  helper:{color:palette.muted,fontSize:12,lineHeight:18,marginTop:5,marginBottom:8},
});
