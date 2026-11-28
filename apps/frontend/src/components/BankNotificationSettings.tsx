import { useQuery } from '@apollo/client/react';
import { useEffect, useState } from 'react';
import { AppState, StyleSheet, Text, TextInput, View } from 'react-native';
import { useAuth } from '../providers/AuthProvider';
import { useTheme } from '../theme/ThemeContext';
import {
  BANK_NOTIFICATION_CONTEXT, nativeBankNotifications, readBankNotificationSnapshot,
  type BankNotificationContext, type BankNotificationSettings as Settings,
  type BankNotificationSnapshot, type InstalledApp
} from '../services/bankNotifications';
import { Button, Select, ToggleButton } from './ui';

const emptySettings: Settings = { sources: {}, incomeCategoryId: '', expenseCategoryId: '', allowAnalysis: false };

export function BankNotificationSettings({ onReview }: { onReview?: (() => void) | undefined }) {
  const { user } = useAuth();
  return nativeBankNotifications && user?.emailVerified
    ? <AndroidBankNotificationSettings key={user.uid} owner={user.uid} onReview={onReview} /> : null;
}

function AndroidBankNotificationSettings({ owner, onReview }: { owner: string; onReview: (() => void) | undefined }) {
  const { theme } = useTheme();
  const { data, loading, error: contextError } = useQuery<BankNotificationContext>(BANK_NOTIFICATION_CONTEXT);
  const [state, setState] = useState<BankNotificationSnapshot>();
  const [settings, setSettings] = useState(emptySettings);
  const [installed, setInstalled] = useState<InstalledApp[]>([]);
  const [selectedApp, setSelectedApp] = useState('');
  const [selectedCard, setSelectedCard] = useState('');
  const [cardDigits, setCardDigits] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let mounted = true;
    const showError = () => { if (mounted) setError('Não foi possível carregar as configurações do Android.'); };
    void readBankNotificationSnapshot(owner).then(snapshot => {
      if (!mounted) return;
      setState(snapshot);
      if (snapshot.config) {
        const { sources, allowAnalysis, incomeCategoryId, expenseCategoryId } = snapshot.config;
        setSettings({ sources, allowAnalysis, incomeCategoryId, expenseCategoryId });
        setSelectedApp(Object.keys(sources)[0] ?? '');
      }
    }).catch(showError);
    void nativeBankNotifications!.listApps().then(json => {
      if (mounted) setInstalled(JSON.parse(json) as InstalledApp[]);
    }).catch(showError);
    const subscription = AppState.addEventListener('change', status => {
      if (status === 'active') void readBankNotificationSnapshot(owner).then(snapshot => {
        if (mounted) setState(snapshot);
      }).catch(showError);
    });
    return () => { mounted = false; subscription.remove(); };
  }, [owner]);

  const accounts = data?.myFinancialAccounts.filter(account => !account.archived) ?? [];
  const source = settings.sources[selectedApp];
  const cards = data?.myCreditCards.filter(card => !card.archived && card.financialAccountId === source?.accountId) ?? [];
  const categories = (type: string) => data?.myCategories.filter(item => item.type === type || item.type === 'BOTH')
    .map(item => ({ value: item.id, label: item.name })) ?? [];
  const configured = Object.entries(settings.sources);
  const appName = (key: string) => installed.find(item => item.packageName === key)?.name ?? key;
  const isBrl = data?.myProfile.preferredCurrency === 'BRL';
  const canSave = isBrl && !busy && !loading && !contextError && configured.length > 0
    && categories('INCOME').some(item => item.value === settings.incomeCategoryId)
    && categories('EXPENSE').some(item => item.value === settings.expenseCategoryId)
    && configured.every(([, item]) => accounts.some(account => account.id === item.accountId));

  function setSource(accountId: string) {
    setSettings(previous => ({
      ...previous,
      sources: { ...previous.sources, [selectedApp]: { accountId, cards: accountId === source?.accountId ? source.cards : {} } }
    }));
    setSelectedCard('');
    setCardDigits('');
  }

  function addCard() {
    if (!source || !selectedCard || cardDigits.length !== 4) return;
    const linkedCards = Object.fromEntries(Object.entries(source.cards).filter(([, id]) => id !== selectedCard));
    setSettings(previous => ({
      ...previous,
      sources: { ...previous.sources, [selectedApp]: { ...source, cards: { ...linkedCards, [cardDigits]: selectedCard } } }
    }));
    setSelectedCard('');
    setCardDigits('');
  }

  function removeSource() {
    setSettings(previous => {
      const sources = { ...previous.sources };
      delete sources[selectedApp];
      return { ...previous, sources };
    });
    setSelectedApp('');
  }

  function removeCard(digits: string) {
    if (!source) return;
    const linkedCards = { ...source.cards };
    delete linkedCards[digits];
    setSettings(previous => ({
      ...previous, sources: { ...previous.sources, [selectedApp]: { ...source, cards: linkedCards } }
    }));
  }

  async function save(enable: boolean) {
    setBusy(true);
    setError('');
    try {
      await nativeBankNotifications!.saveSettings(owner, enable ? JSON.stringify(settings) : null);
      setState(await readBankNotificationSnapshot(owner));
    } catch {
      setError('Não foi possível salvar a configuração.');
    } finally {
      setBusy(false);
    }
  }

  return <View style={[styles.card, { backgroundColor: theme.bgSurface, borderColor: theme.border }]}>
    <Text accessibilityRole="header" style={[styles.heading, { color: theme.textPrimary }]}>Notificações bancárias</Text>
    <Text style={{ color: theme.textSecondary }}>
      O MoneyHub analisa as novas notificações dos apps escolhidos, inclusive em segundo plano. Você confirma cada lançamento.
    </Text>
    <Text accessibilityLiveRegion="polite" style={{ color: theme.textSecondary }}>
      {state?.config && state.accessGranted ? 'Captura ativa' : state?.config ? 'Acesso às notificações pendente' : 'Captura desativada'}
    </Text>
    {data && !isBrl && <Text style={{ color: theme.textSecondary }}>Disponível para perfis em BRL.</Text>}
    {configured.length > 0 && <Text style={{ color: theme.textSecondary }}>Apps selecionados: {configured.map(([key]) => appName(key)).join(', ')}</Text>}
    <Select label="App bancário" value={selectedApp} onChange={value => {
      setSelectedApp(value); setSelectedCard(''); setCardDigits('');
    }} options={installed.map(app => ({ value: app.packageName, label: app.name }))} disabled={busy} />
    {!!selectedApp && <>
      <Select label="Conta vinculada" value={source?.accountId ?? ''} onChange={setSource}
        options={accounts.map(account => ({ value: account.id, label: account.name }))} disabled={busy} />
      {source && cards.length > 0 && <>
        <Select label="Cartão de crédito" value={selectedCard} onChange={setSelectedCard}
          options={cards.map(card => ({ value: card.id, label: card.name }))} disabled={busy} />
        <Text style={{ color: theme.textSecondary }}>Final do cartão</Text>
        <TextInput accessibilityLabel="Final do cartão" keyboardType="number-pad" maxLength={4} value={cardDigits}
          onChangeText={value => setCardDigits(value.replace(/\D/g, ''))} editable={!busy}
          style={[styles.input, { color: theme.textPrimary, borderColor: theme.border }]} />
        <Button title="Vincular cartão" variant="secondary" onPress={addCard} disabled={busy || !selectedCard || cardDigits.length !== 4} />
        {Object.entries(source.cards).map(([digits, id]) => <View key={digits} style={styles.cardRow}>
          <Text style={{ color: theme.textSecondary }}>{cards.find(item => item.id === id)?.name ?? 'Cartão indisponível'} · final {digits}</Text>
          <Button title={`Desvincular cartão final ${digits}`} variant="secondary" disabled={busy} onPress={() => removeCard(digits)} />
        </View>)}
      </>}
      {source && <Button title="Remover app da seleção" variant="secondary" onPress={removeSource} disabled={busy} />}
    </>}
    <Select label="Categoria padrão de entradas" value={settings.incomeCategoryId}
      onChange={incomeCategoryId => setSettings(previous => ({ ...previous, incomeCategoryId }))} options={categories('INCOME')} disabled={busy} />
    <Select label="Categoria padrão de saídas" value={settings.expenseCategoryId}
      onChange={expenseCategoryId => setSettings(previous => ({ ...previous, expenseCategoryId }))} options={categories('EXPENSE')} disabled={busy} />
    <ToggleButton label="Permitir análise pela IA quando necessário" value={settings.allowAnalysis}
      onChange={allowAnalysis => setSettings(previous => ({ ...previous, allowAnalysis }))} disabled={busy} />
    <Text style={{ color: theme.textSecondary }}>Se você autorizar, o trecho necessário será enviado à IA integrada, com identificadores ocultados.</Text>
    {state?.config && <Text style={{ color: theme.textSecondary }}>Salvar uma nova configuração substitui a fila de sugestões deste aparelho.</Text>}
    <Button title={state?.config ? 'Salvar configuração de captura' : 'Ativar captura'} onPress={() => void save(true)} disabled={!canSave} loading={busy} />
    {state?.config && <>
      <Button title={state.accessGranted ? 'Gerenciar acesso no Android' : 'Conceder acesso no Android'}
        variant="secondary" onPress={() => nativeBankNotifications!.openNotificationAccess()} disabled={busy} />
      {!state.alertsEnabled && <Button title="Ativar avisos no Android" variant="secondary" disabled={busy}
        onPress={() => nativeBankNotifications!.requestAlerts()} />}
      {onReview && state.accessGranted && <Button title="Ver sugestões de lançamento" variant="secondary" onPress={onReview} />}
      <Button title="Desativar captura" variant="secondary" onPress={() => void save(false)} disabled={busy} />
    </>}
    {!!(error || contextError) && <Text accessibilityRole="alert" style={{ color: theme.expense }}>
      {error || 'Não foi possível carregar suas contas, cartões e categorias.'}
    </Text>}
  </View>;
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 16, padding: 16, gap: 12 },
  cardRow: { gap: 4, alignItems: 'flex-start' },
  heading: { fontSize: 18, fontWeight: '700' },
  input: { borderWidth: 1, borderRadius: 8, minHeight: 44, paddingHorizontal: 12 }
});
