import { useApolloClient } from '@apollo/client/react';
import { useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '../theme/ThemeContext';
import { formatCurrency } from '../utils/formatters';
import { hasGraphQLErrorCode } from '../services/graphqlErrors';
import {
  BANK_NOTIFICATION_ACCOUNTS, BANK_NOTIFICATION_SUGGESTIONS, CONFIRM_BANK_NOTIFICATION,
  IGNORE_BANK_NOTIFICATION, PREPARE_BANK_NOTIFICATION, bankNotificationInput, nativeBankNotifications,
  readBankNotificationSnapshot, type BankNotificationAccount, type BankNotificationSuggestion
} from '../services/bankNotifications';
import { Button } from './ui';
import { ThemedModal } from './ui/ThemedModal';

const descriptions = {
  INCOME: 'entrada',
  EXPENSE: 'saída',
  CARD_PURCHASE: 'compra no cartão',
  TRANSFER_IN: 'transferência entre suas contas',
  TRANSFER_OUT: 'transferência entre suas contas',
  CARD_PAYMENT: 'pagamento de fatura'
};

export function BankNotificationReview({ owner, request }: { owner: string | undefined; request: number }) {
  return nativeBankNotifications && owner ? <AndroidBankNotificationReview key={owner} owner={owner} request={request} /> : null;
}

function AndroidBankNotificationReview({ owner, request }: { owner: string; request: number }) {
  const { theme } = useTheme();
  const client = useApolloClient();
  const { bankNotification } = useLocalSearchParams<{ bankNotification?: string }>();
  const [scope, setScope] = useState<string>();
  const [suggestions, setSuggestions] = useState<BankNotificationSuggestion[]>([]);
  const [deferred, setDeferred] = useState<string[]>([]);
  const [explicitReview, setExplicitReview] = useState(false);
  const [scanning, setScanning] = useState(true);
  const [syncError, setSyncError] = useState(false);
  const [decisionError, setDecisionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const decisionInFlight = useRef(false);
  const decidedIds = useRef(new Set<string>());
  const syncNow = useRef<() => void>(() => undefined);
  const lastRequest = useRef(request);

  useEffect(() => {
    if (lastRequest.current === request && !bankNotification) return;
    lastRequest.current = request;
    setExplicitReview(true);
    setDeferred([]);
    syncNow.current();
  }, [request, bankNotification]);

  useEffect(() => {
    let mounted = true;
    let running = false;
    let pending = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let loadedScope: string | undefined;

    async function sync() {
      if (!mounted || (AppState.currentState && AppState.currentState !== 'active')) return;
      if (running) { pending = true; return; }
      running = true;
      clearTimeout(retry);
      setScanning(true);
      let failed = false;
      try {
        const snapshot = await readBankNotificationSnapshot(owner);
        if (!mounted) return;
        const config = snapshot.accessGranted ? snapshot.config : undefined;
        if (loadedScope !== config?.scopeId) {
          loadedScope = config?.scopeId;
          setScope(loadedScope);
          setSuggestions([]);
          setDeferred([]);
          decidedIds.current.clear();
        }
        if (!config) return;
        const { data } = await client.query<{ myBankNotificationSuggestions: BankNotificationSuggestion[] }>({
          query: BANK_NOTIFICATION_SUGGESTIONS, variables: { scopeId: config.scopeId }, fetchPolicy: 'no-cache'
        });
        if (!mounted) return;
        if (!decisionInFlight.current && data) {
          setSuggestions(data.myBankNotificationSuggestions.filter(item => !decidedIds.current.has(item.id)));
        }
        const events = snapshot.events ?? [];
        if (!events.length) return;
        let accounts: BankNotificationAccount[] = [];
        if (events.some(event => event.otherAccountDigits)) {
          const result = await client.query<{ myFinancialAccounts: BankNotificationAccount[] }>({
            query: BANK_NOTIFICATION_ACCOUNTS, fetchPolicy: 'no-cache'
          });
          accounts = result.data?.myFinancialAccounts ?? [];
        }
        // The delivery may be interrupted by logout, permission revocation, or a change to the source list.
        const ordered = [...events].sort((a, b) => Number(b.eventId === bankNotification) - Number(a.eventId === bankNotification));
        for (const event of ordered) {
          if (!mounted || (AppState.currentState && AppState.currentState !== 'active')) break;
          const current = await readBankNotificationSnapshot(owner);
          if (!mounted || !current.accessGranted || current.config?.scopeId !== config.scopeId) break;
          try {
            const input = bankNotificationInput(config, event, accounts);
            if (input) {
              const result = await client.mutate<{ prepareBankNotification: BankNotificationSuggestion | null }>({
                mutation: PREPARE_BANK_NOTIFICATION, variables: { input }, fetchPolicy: 'no-cache'
              });
              const item = result.data?.prepareBankNotification;
              if (!mounted) break;
              if ((item?.status === 'PENDING' || item?.status === 'BLOCKED') && !decidedIds.current.has(item.id)) {
                setSuggestions(previous => previous.some(suggestion => suggestion.id === item.id) ? previous : [...previous, item]);
              }
            }
          } catch (error) {
            if (!hasGraphQLErrorCode(error, 'BAD_USER_INPUT')) {
              failed = true;
              continue;
            }
          }
          await nativeBankNotifications!.acknowledge(owner, config.scopeId, event.eventId);
        }
      } catch {
        failed = true;
      } finally {
        running = false;
        if (mounted) {
          setSyncError(failed);
          setScanning(false);
          if (pending) { pending = false; void sync(); }
          else if (failed) retry = setTimeout(() => void sync(), 30_000);
        }
      }
    }

    syncNow.current = () => void sync();
    const subscription = nativeBankNotifications!.addListener('onBankNotificationChange', syncNow.current);
    const appState = AppState.addEventListener('change', state => { if (state === 'active') void sync(); });
    void sync();
    return () => { mounted = false; clearTimeout(retry); subscription.remove(); appState.remove(); };
  }, [client, owner, bankNotification]);

  const remaining = suggestions.filter(item => !deferred.includes(item.id));
  const requested = explicitReview ? remaining.find(item => item.eventId === bankNotification) : undefined;
  const selected = requested ?? remaining.find(item => item.status === 'PENDING')
    ?? (explicitReview ? remaining[0] : undefined);

  function close() {
    if (selected) setDeferred(previous => [...previous, selected.id]);
    setExplicitReview(false);
    setDecisionError('');
    setNotice('');
  }

  async function decide(confirm: boolean) {
    if (!scope || !selected || decisionInFlight.current) return;
    decisionInFlight.current = true;
    setBusy(true);
    setDecisionError('');
    try {
      const snapshot = await readBankNotificationSnapshot(owner);
      if (!snapshot.accessGranted || snapshot.config?.scopeId !== scope) {
        setDecisionError('A configuração de captura mudou.');
        syncNow.current();
        return;
      }
      const variables = { id: selected.id, scopeId: scope, ...(confirm ? { revision: selected.revision } : {}) };
      const response = await client.mutate<{ confirmBankNotification?: BankNotificationSuggestion; ignoreBankNotification?: BankNotificationSuggestion }>({
        mutation: confirm ? CONFIRM_BANK_NOTIFICATION : IGNORE_BANK_NOTIFICATION, variables, fetchPolicy: 'no-cache'
      });
      const result = response.data?.confirmBankNotification ?? response.data?.ignoreBankNotification;
      if (!result) throw new Error('Missing decision result.');
      if (result.status === 'PENDING' || result.status === 'BLOCKED') {
        setSuggestions(items => items.map(item => item.id === result.id ? result : item));
        setDecisionError('A sugestão mudou. Revise os dados para decidir.');
        setExplicitReview(true);
        return;
      }
      decidedIds.current.add(result.id);
      setSuggestions(items => items.filter(item => item.id !== result.id));
      if (result.status === 'CONFIRMED') {
        setNotice(result.action === 'EXISTING' ? 'Movimentação vinculada ao lançamento existente.' : 'Movimentação lançada.');
        void client.refetchQueries({ include: 'active' }).catch(() => undefined);
      } else setExplicitReview(false);
    } catch {
      setDecisionError('Não foi possível concluir. Tente novamente.');
    } finally {
      decisionInFlight.current = false;
      setBusy(false);
    }
  }

  if (!selected && !explicitReview && !notice) return null;
  const amount = selected ? formatCurrency(selected.amount, 'BRL') : '';
  const title = selected?.status === 'PENDING'
    ? selected.action === 'EXISTING' ? 'Quer vincular ao lançamento existente?'
      : selected.action === 'SETTLE_ACCOUNT' ? 'Quer dar baixa na conta?' : 'Quer lançar esta movimentação?'
    : 'Notificações bancárias';
  return <ThemedModal visible title={title} onClose={close} dismissDisabled={busy}>
    {selected ? <>
      {!!notice && <Text accessibilityLiveRegion="polite" style={{ color: theme.income }}>{notice}</Text>}
      <Text style={[styles.amount, { color: theme.textPrimary }]}>
        {selected.description} · {amount}
      </Text>
      <Text style={{ color: theme.textSecondary }}>
        {descriptions[selected.kind]} · {selected.date.split('-').reverse().join('/')}
      </Text>
      {selected.destination && <Text style={{ color: theme.textPrimary }}>{selected.destination}</Text>}
      {selected.category && <Text style={{ color: theme.textSecondary }}>{selected.category}</Text>}
      {selected.installments && selected.installments > 1
        ? <Text style={{ color: theme.textSecondary }}>{selected.installments} parcelas</Text> : null}
      {selected.reason && <Text style={{ color: theme.textSecondary }}>{selected.reason}</Text>}
      {decisionError && <Text accessibilityRole="alert" style={{ color: theme.expense }}>{decisionError}</Text>}
      <View style={styles.actions}>
        {selected.status === 'PENDING' && <Button title={selected.action === 'EXISTING' ? 'Vincular' : selected.action === 'SETTLE_ACCOUNT' ? 'Dar baixa' : 'Lançar'}
          onPress={() => void decide(true)} loading={busy} disabled={busy} />}
        <Button title="Ignorar" variant="secondary" onPress={() => void decide(false)} disabled={busy} />
      </View>
    </> : <>
      <Text accessibilityLiveRegion="polite" style={{ color: theme.textPrimary }}>
        {notice || (scanning ? 'Analisando notificações…'
          : syncError ? 'Não foi possível atualizar as sugestões.' : 'Nenhuma sugestão de lançamento por enquanto.')}
      </Text>
      {syncError && !notice && <Button title="Tentar novamente" onPress={() => syncNow.current()} disabled={scanning} />}
      {notice && <Button title="Fechar" onPress={close} />}
    </>}
  </ThemedModal>;
}

const styles = StyleSheet.create({
  amount: { fontSize: 18, fontWeight: '700' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 }
});
