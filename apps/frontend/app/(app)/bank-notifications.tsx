import { Redirect, useLocalSearchParams } from 'expo-router';

export default function BankNotificationLink() {
  const { event } = useLocalSearchParams<{ event?: string }>();
  const bankNotification = typeof event === 'string' && /^[a-f0-9-]{36}$/i.test(event) ? event : undefined;
  return <Redirect href={{ pathname: '/(app)', params: bankNotification ? { bankNotification } : {} }} />;
}
