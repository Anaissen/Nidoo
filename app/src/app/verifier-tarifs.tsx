import { useState } from 'react';
import { View } from 'react-native';

import { BackHeader, Screen } from '../components/Screen';
import { H, PrimaryButton, Txt } from '../components/ui';
import { fmt } from '../lib/format';
import { CarrierRow, checkPrices, compareCarriers, PriceRow } from '../lib/payments';
import { useStore } from '../store/useStore';
import { colors } from '../theme/tokens';

const GROUPS = [
  { id: 'relais', title: 'Point relais · Mondial Relay' },
  { id: 'domicile', title: 'À domicile · Colissimo' },
] as const;
const kg = (n: number) => `${String(n).replace('.', ',')} kg`;

/**
 * For Pimou's owner, not linked from the app: Boxtal's real price for each parcel bracket next to what Pimou
 * charges, to set the shipping prices. Works while Boxtal is in test mode (the test labels are free and cancelled).
 */
export default function CheckPrices() {
  const signedIn = useStore((s) => s.signedIn);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<PriceRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (busy) return;
    setBusy(true); setError(null); setRows(null);
    const r = await checkPrices();
    setBusy(false);
    if (r.error) setError(r.error);
    else setRows(r.rows ?? []);
  };
  const [comparing, setComparing] = useState(false);
  const [carriers, setCarriers] = useState<CarrierRow[] | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const compare = async () => {
    if (comparing) return;
    setComparing(true); setCompareError(null); setCarriers(null);
    const r = await compareCarriers();
    setComparing(false);
    if (r.error) setCompareError(r.error);
    else setCarriers(r.rows ?? []);
  };

  if (!signedIn) return <Screen><BackHeader title="Vérifier les prix" style={{ margin: 20 }} /><Txt style={{ padding: 20 }}>Connecte-toi d'abord.</Txt></Screen>;

  return (
    <Screen contentStyle={{ paddingHorizontal: 20 }}>
      <View style={{ gap: 16, paddingTop: 4, paddingBottom: 24 }}>
        <BackHeader title="Vérifier les prix" />
        <Txt color={colors.neutral800}>
          Pour chaque taille de colis, Pimou commande un bordereau de test chez Boxtal, relève son prix, puis l'annule. C'est gratuit tant que Boxtal est en mode test. Compte environ 30 secondes.
        </Txt>
        <PrimaryButton label={busy ? 'Vérification en cours…' : 'Lancer la vérification'} height={56} onPress={() => void run()} disabledLook={busy} />
        {error && <Txt color={colors.accent700}>{error}</Txt>}
        {rows && GROUPS.map((g) => (
          <View key={g.id} style={{ padding: 16, borderRadius: 24, backgroundColor: colors.neutral100, gap: 12 }}>
            <H size={18}>{g.title}</H>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Txt size={12} weight="semi" color={colors.neutral700} style={{ flex: 1.3 }}>Colis</Txt>
              <Txt size={12} weight="semi" color={colors.neutral700} style={{ flex: 1, textAlign: 'right' }}>Boxtal TTC</Txt>
              <Txt size={12} weight="semi" color={colors.neutral700} style={{ flex: 1, textAlign: 'right' }}>Prix Pimou</Txt>
              <Txt size={12} weight="semi" color={colors.neutral700} style={{ flex: 1, textAlign: 'right' }}>Marge</Txt>
            </View>
            {rows.filter((r) => r.delivery === g.id).map((r) => (
              <View key={r.kg} accessibilityLabel={`${g.id} ${r.parcel}`} style={{ gap: 2 }}>
                <View style={{ flexDirection: 'row', gap: 8, alignItems: 'baseline' }}>
                  <Txt size={14} weight="semi" style={{ flex: 1.3 }}>{/kg$/.test(r.parcel) ? r.parcel : `${r.parcel} (${kg(r.kg)})`}</Txt>
                  <Txt size={14} style={{ flex: 1, textAlign: 'right' }}>{r.boxtalTtc == null ? '–' : fmt(r.boxtalTtc)}</Txt>
                  <Txt size={14} style={{ flex: 1, textAlign: 'right' }}>{fmt(r.price)}</Txt>
                  <Txt size={14} weight="semi" color={r.margin == null ? colors.neutral700 : r.margin < 0 ? colors.accent700 : colors.accent2_700} style={{ flex: 1, textAlign: 'right' }}>
                    {r.margin == null ? '–' : `${r.margin > 0 ? '+' : ''}${fmt(r.margin)}`}
                  </Txt>
                </View>
                {r.boxtalHt != null && <Txt size={11} color={colors.neutral600}>Boxtal : {fmt(r.boxtalHt)} HT</Txt>}
                {r.error && <Txt size={11} color={colors.accent700}>{r.error}</Txt>}
              </View>
            ))}
          </View>
        ))}
        {rows && (
          <Txt size={12} color={colors.neutral600}>
            Boxtal TTC : le prix Boxtal avec 20 % de TVA, ce que Pimou paie vraiment puisqu'il ne facture pas la TVA. Marge en rouge : ce colis coûte plus qu'il ne rapporte.
          </Txt>
        )}

        <H size={22} style={{ marginTop: 12 }}>Comparer les transporteurs</H>
        <Txt color={colors.neutral800}>
          Le prix des autres transporteurs proposés par Boxtal pour un petit (0,5 kg), un moyen (1 kg) et un grand colis (2 kg), et ce que l'acheteur paierait avec chacun. Même principe : des bordereaux de test, annulés aussitôt. Compte environ une minute.
        </Txt>
        <PrimaryButton label={comparing ? 'Comparaison en cours…' : 'Comparer les transporteurs'} height={56} onPress={() => void compare()} disabledLook={comparing} />
        {compareError && <Txt color={colors.accent700}>{compareError}</Txt>}
        {carriers && <Carriers rows={carriers} />}
      </View>
    </Screen>
  );
}

const SIZES = [0.5, 1, 2];

/** One table per kind of delivery: a line per carrier, what the buyer would pay for each size; the cheapest in green. */
function Carriers({ rows }: { rows: CarrierRow[] }) {
  const priced = rows.filter((r) => r.price != null);
  const failed = rows.filter((r) => r.error);
  return (
    <>
      {(['relais', 'domicile'] as const).map((kind) => {
        const mine = priced.filter((r) => r.kind === kind);
        if (!mine.length) return null;
        const names = [...new Set(mine.map((r) => `${r.carrier}|${r.code}`))];
        const best = Object.fromEntries(SIZES.map((s) => [s, Math.min(...mine.filter((r) => r.kg === s).map((r) => r.price!))]));
        return (
          <View key={kind} style={{ padding: 16, borderRadius: 24, backgroundColor: colors.neutral100, gap: 12 }}>
            <H size={18}>{kind === 'relais' ? 'En point relais' : 'À domicile'}</H>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <Txt size={12} weight="semi" color={colors.neutral700} style={{ flex: 1.6 }}>Transporteur</Txt>
              {SIZES.map((s) => <Txt key={s} size={12} weight="semi" color={colors.neutral700} style={{ flex: 1, textAlign: 'right' }}>{kg(s)}</Txt>)}
            </View>
            {names.map((n) => {
              const [carrier, code] = n.split('|');
              return (
                <View key={n} accessibilityLabel={`${kind} ${code}`} style={{ flexDirection: 'row', gap: 6, alignItems: 'baseline' }}>
                  <View style={{ flex: 1.6 }}>
                    <Txt size={14} weight="semi">{carrier}</Txt>
                    <Txt size={10} color={colors.neutral600}>{code}</Txt>
                  </View>
                  {SIZES.map((s) => {
                    const r = mine.find((x) => x.carrier === carrier && x.code === code && x.kg === s);
                    const cheapest = r?.price != null && r.price === best[s];
                    return (
                      <Txt key={s} size={14} weight={cheapest ? 'bold' : 'regular'} color={cheapest ? colors.accent2_700 : colors.text} style={{ flex: 1, textAlign: 'right' }}>
                        {r?.price != null ? fmt(r.price) : '–'}
                      </Txt>
                    );
                  })}
                </View>
              );
            })}
          </View>
        );
      })}
      {!!failed.length && (
        <View style={{ gap: 4 }}>
          <Txt size={12} weight="semi" color={colors.neutral700}>Pas disponibles chez Boxtal (ou pas pour ce colis) :</Txt>
          {failed.map((r) => <Txt key={`${r.code}-${r.kg}`} size={11} color={colors.neutral600}>{r.carrier} ({r.code}) : {r.error}</Txt>)}
        </View>
      )}
      <Txt size={12} color={colors.neutral600}>
        Prix pour l'acheteur : le prix Boxtal avec 20 % de TVA, plus la part de Stripe, arrondi à x,x9, comme aujourd'hui. En vert : le moins cher pour chaque taille.
      </Txt>
    </>
  );
}
