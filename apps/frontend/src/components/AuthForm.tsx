import { validEmail } from '../utils/validation';
import { useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native';
import { authErrorMessage } from '../services/authErrorMessage';

type AuthFormProps = Readonly<{
  mode: 'login' | 'register';
  onSubmit(email: string, password: string): Promise<void>;
}>;

export function AuthForm({ mode, onSubmit }: AuthFormProps) {
  const registering = mode === 'register';
  const passwordInput = useRef<TextInput>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const formValid = validEmail(email) && !!password && (!registering || password === confirmation);
  const submit = async () => {
    if (!formValid || submitting) return;
    setError(null);
    setSuccess(null);
    if (registering && password !== confirmation) {
      setError('As senhas nao coincidem.');
      return;
    }

    setSubmitting(true);
    try {
      await onSubmit(email.trim(), password);
      setSuccess(
        registering
          ? 'Conta criada com sucesso!'
          : 'Login realizado com sucesso!'
      );
    } catch (submitError) {
      setError(authErrorMessage(submitError));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <View style={styles.form}>
      <View style={styles.field}>
        <Text style={styles.label}>Email</Text>
        <TextInput
          accessibilityLabel="Email"
          autoCapitalize="none"
          autoComplete="email"
          keyboardType="email-address"
          maxLength={320} onChangeText={setEmail}
          onSubmitEditing={registering ? undefined : () => passwordInput.current?.focus()}
          returnKeyType={registering ? undefined : 'next'}
          style={styles.input}
          submitBehavior={registering ? undefined : 'submit'}
          value={email}
        />
      </View>
      <View style={styles.field}>
        <Text style={styles.label}>Senha</Text>
        <TextInput
          accessibilityLabel="Senha"
          autoComplete={registering ? 'new-password' : 'current-password'}
          onChangeText={setPassword}
          onSubmitEditing={registering ? undefined : submit}
          ref={passwordInput}
          returnKeyType={registering ? undefined : 'go'}
          secureTextEntry
          style={styles.input}
          value={password}
        />
      </View>
      {registering ? (
        <View style={styles.field}>
          <Text style={styles.label}>Confirmar senha</Text>
          <TextInput
            accessibilityLabel="Confirmar senha"
            autoComplete="new-password"
            onChangeText={setConfirmation}
            secureTextEntry
            style={styles.input}
            value={confirmation}
          />
        </View>
      ) : null}
      {registering && confirmation && password !== confirmation ? <Text accessibilityRole="alert" style={styles.error}>As senhas nao coincidem.</Text> : null}
      {email && !validEmail(email) ? <Text accessibilityRole="alert" style={styles.error}>Informe um e-mail válido.</Text> : null}
      {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
      {success ? <Text accessibilityRole="alert" style={styles.success}>{success}</Text> : null}
      <Pressable
        accessibilityRole="button"
        disabled={submitting || !formValid}
        onPress={submit}
        style={({ pressed }) => [
          styles.submit,
          pressed && styles.submitPressed,
          (submitting || !formValid) && styles.submitDisabled
        ]}
      >
        {submitting ? <ActivityIndicator color="#ffffff" /> : null}
        <Text style={styles.submitText}>
          {registering ? 'Criar conta' : 'Entrar'}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  form: { gap: 16 },
  field: { gap: 6 },
  label: { color: '#334155', fontSize: 14, fontWeight: '600' },
  input: {
    backgroundColor: '#ffffff',
    borderColor: '#cbd5e1',
    borderRadius: 6,
    borderWidth: 1,
    color: '#0f172a',
    fontSize: 16,
    minHeight: 48,
    paddingHorizontal: 12
  },
  error: { color: '#b91c1c', fontSize: 14 },
  success: { color: '#15803d', fontSize: 14, fontWeight: '600' },
  submit: {
    alignItems: 'center',
    backgroundColor: '#0f766e',
    borderRadius: 6,
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'center',
    minHeight: 48,
    paddingHorizontal: 16
  },
  submitPressed: { backgroundColor: '#115e59' },
  submitDisabled: { opacity: 0.7 },
  submitText: { color: '#ffffff', fontSize: 16, fontWeight: '700' }
});

