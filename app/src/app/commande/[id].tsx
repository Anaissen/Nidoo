import { router, useLocalSearchParams } from 'expo-router';
import { Check, MessageCircle, Printer, Star } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { Image, Linking, Pressable, TextInput, View } from 'react-native';

import { LegalText } from '../../components/LegalText';
import { Reclamation } from '../../components/Reclamation';
import { BackHeader, Screen } from '../../components/Screen';
import { ellipsis, H, LinkButton, OutlineButton, PrimaryButton, Txt } from '../../components/ui';
import { DELIVERY } from '../../data/catalog';
import { TAX_REPORT } from '../../data/legal';
import { currentUser } from '../../lib/backend';
import { fmt, fmtInt, plural } from '../../lib/format';
import { chatForOrder } from '../../lib/messaging';
import { cancelLate, cancelSale, confirmReception, LATE_DAYS, markShipped, openLabel, refreshTracking, retryLabel, salesThisYear, TRACKING_LABEL } from '../../lib/payments';
import { stars, submitReview } from '../../lib/reviews';
import { RealOrder, useStore } from '../../store/useStore';
import { colors, fonts, ICON_STROKE } from '../../theme/tokens';

const STEP: Record<RealOrder['status'], number> = { pending: -1, paid: 0, shipped: 1, received: 2, cancelled: -1 };
const DATE = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long' });

function steps(o: RealOrder, isSale: boolean) {
  if (o.delivery === 'main') return [
    ['Commande payée', 'Paiement protégé par Pimou'],
    ['Rendez-vous', 'Fixez le lieu et l\'heure dans la messagerie'],
    ['Remis en main propre', isSale ? 'Ton argent est débloqué dans ton porte-monnaie' : 'Le vendeur reçoit son paiement'],
  ];
  return [
    ['Commande payée', 'Paiement protégé par Pimou'],
    ['Colis expédié', isSale ? 'Tu as déposé le colis' : 'Le vendeur a déposé le colis'],
    ['Reçu', isSale ? 'Ton argent est débloqué dans ton porte-monnaie' : 'Le vendeur reçoit son paiement'],
  ];
}

/** A real order (paid through Stripe), for the buyer or the seller. */
export default function RealOrderScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const o = useStore((s) => s.realOrders.find((x) => x.id === id));
  const people = useStore((s) => s.marketSellers);
  const showToast = useStore((s) => s.showToast);
  const [busy, setBusy] = useState(false);
  // "Annuler" asks once more before refunding.
  const [confirming, setConfirming] = useState(false);
  const review = useStore((s) => (id ? s.orderReviews[id] : undefined));
  const realOrders = useStore((s) => s.realOrders);
  // Where is the parcel? (Once dropped off, the order moves to "expédiée" by itself.)
  const tracked = !!o?.shippingOrderId && (o.status === 'paid' || o.status === 'shipped');
  useEffect(() => { if (tracked && id) void refreshTracking(id); }, [tracked, id]);

  if (!o) return <Screen><BackHeader title="Commande" style={{ margin: 20 }} /><Txt style={{ padding: 20 }}>Commande introuvable.</Txt></Screen>;
  const isSale = o.sellerId === currentUser()?.id;
  const year = salesThisYear(realOrders, currentUser()?.id);
  const reported = year.count >= TAX_REPORT.sales || year.total >= TAX_REPORT.amount;
  const other = people[isSale ? o.buyerId : o.sellerId];
  const step = o.delivery === 'main' && o.status === 'shipped' ? 1 : STEP[o.status];
  const del = DELIVERY.find((d) => d.id === o.delivery)!;
  // What a réclamation e-mail starts with, so Pimou knows which order it is about.
  const claim = { subject: `Réclamation · ${o.title}`, details: [`Article : ${o.title}`, `Commande n° ${o.id}`, `${isSale ? 'Acheteur' : 'Vendeur'} : ${other?.name ?? 'un parent'}`] };

  const run = async (fn: () => Promise<string | null>, ok: string) => {
    setBusy(true);
    const err = await fn();
    setBusy(false);
    showToast(err ?? ok);
  };
  const talk = async () => {
    const cid = await chatForOrder(o);
    if (cid) router.push(`/chat/${cid}`);
  };

  const canShip = isSale && o.status === 'paid' && o.delivery !== 'main';
  const canConfirm = !isSale && (o.status === 'shipped' || (o.status === 'paid' && o.delivery === 'main'));
  // Calling off goes for the whole parcel (one label, one shipping fee).
  const parcel = realOrders.filter((x) => x.groupId === o.groupId && x.sellerId === o.sellerId && (x.status === 'paid' || x.status === 'shipped'));
  const open = o.status === 'paid' || o.status === 'shipped';
  const canCancelSale = isSale && open;
  // The buyer, once the parcel is 7 days late (never hand to hand: only the seller calls that off).
  const lateAt = !isSale && o.status === 'paid' && o.delivery !== 'main' && o.paidAt ? new Date(new Date(o.paidAt).getTime() + LATE_DAYS * 86_400_000) : null;
  const late = !!lateAt && Date.now() >= lateAt.getTime();
  const backTotal = parcel.reduce((n, x) => n + x.price + x.shipping, 0);

  return (
    <Screen contentStyle={{ paddingHorizontal: 20 }}>
      <View style={{ gap: 18, paddingTop: 4 }}>
        <BackHeader title={isSale ? 'Ma vente' : 'Mon achat'} />

        <View style={{ flexDirection: 'row', gap: 12, alignItems: 'center', padding: 12, borderRadius: 26, backgroundColor: colors.neutral100 }}>
          <View style={{ width: 64, height: 64, borderRadius: 20, overflow: 'hidden', backgroundColor: colors.neutral200 }}>
            {o.photo && <Image source={{ uri: o.photo }} style={{ width: 64, height: 64 }} />}
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Txt size={14} weight="semi" {...ellipsis}>{o.title}</Txt>
            <Txt size={13} color={colors.neutral700}>{isSale ? 'Acheteur' : 'Vendeur'} : {other?.name ?? 'un parent'} · {del.name}</Txt>
            <Txt weight="bold">{isSale ? `Tu reçois ${fmt(o.price - o.commission)}` : fmt(o.price + o.shipping)}</Txt>
          </View>
        </View>
        {other && (
          <LinkButton
            label={isSale ? `Voir le profil de ${other.name} →` : `Voir le profil et les avis de ${other.name} →`}
            size={14} style={{ alignSelf: 'flex-start', marginTop: -6 }}
            onPress={() => router.push(isSale ? `/seller/${o.buyerId}` : `/seller/${o.sellerId}?tab=avis`)}
          />
        )}

        {o.status === 'cancelled' ? (
          <View style={{ padding: 16, borderRadius: 24, backgroundColor: colors.accent100 }}>
            <Txt color={colors.accent800}>
              {isSale ? "Vente annulée : l'acheteur a été remboursé." : 'Commande annulée : tu as été remboursé·e en totalité, sur ta carte (sous quelques jours) et dans ton porte-monnaie pour ce que tu avais payé avec.'}
            </Txt>
          </View>
        ) : (
          <View style={{ paddingTop: 4, paddingHorizontal: 4 }}>
            {steps(o, isSale).map(([label, sub], i, all) => {
              const done = i <= step;
              return (
                <View key={label} style={{ flexDirection: 'row', gap: 14 }}>
                  <View style={{ alignItems: 'center' }}>
                    <View style={{ width: 26, height: 26, borderRadius: 13, backgroundColor: done ? colors.accent2_600 : colors.bg, borderWidth: 3, borderColor: done ? colors.accent2_600 : colors.neutral400, alignItems: 'center', justifyContent: 'center' }}>
                      <Check size={12} strokeWidth={4} color={colors.bg} />
                    </View>
                    {i < all.length - 1 && <View style={{ flex: 1, width: 3, minHeight: 30, borderRadius: 2, backgroundColor: i < step ? colors.accent2_600 : colors.neutral300 }} />}
                  </View>
                  <View style={{ paddingTop: 2, paddingBottom: 18, flex: 1 }}>
                    <Txt weight="bold" color={done ? colors.text : colors.neutral600}>{label}</Txt>
                    <Txt size={13} color={colors.neutral700}>{sub}</Txt>
                  </View>
                </View>
              );
            })}
          </View>
        )}

        {canShip && (
          <View style={{ padding: 16, borderRadius: 24, backgroundColor: colors.surface, gap: 10 }}>
            <H size={18}>À expédier</H>
            {o.shippingOrderId ? (
              <>
                <Txt size={14}>
                  Ton bordereau prépayé est prêt. Imprime-le, colle-le sur le colis et dépose-le sous 3 jours {o.delivery === 'relais' ? 'dans n\'importe quel point Mondial Relay' : 'dans un bureau de poste'}.
                </Txt>
                <PrimaryButton label={busy ? '…' : 'Télécharger mon bordereau'} height={50} size={16} onPress={async () => { setBusy(true); const err = await openLabel(o.id); setBusy(false); if (err) showToast(err); }} disabledLook={busy} />
                <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                  <Printer size={14} strokeWidth={ICON_STROKE} color={colors.neutral700} />
                  <Txt size={12} color={colors.neutral700} style={{ flex: 1 }}>Pas d'imprimante ? Envoie le PDF à une proche, ou fais-le imprimer dans une papeterie. Le suivi se met à jour tout seul une fois le colis déposé.</Txt>
                </View>
              </>
            ) : o.labelError ? (
              <>
                <Txt size={14} color={colors.accent800}>{o.labelError}</Txt>
                <PrimaryButton label={busy ? '…' : 'Créer mon bordereau'} height={50} size={16} onPress={() => run(() => retryLabel(o.id), 'Ton bordereau est prêt ✓')} disabledLook={busy} />
                <LinkButton label="Mes informations →" size={13} onPress={() => router.push('/account')} />
              </>
            ) : o.delivery === 'domicile' ? (
              <Txt size={14}>Envoie le colis à : <Txt weight="semi">{other?.name ?? "l'acheteur"}, {o.address}</Txt></Txt>
            ) : (
              <Txt size={14}>Dépose le colis dans un point relais. Destinataire : <Txt weight="semi">{other?.name ?? "l'acheteur"}</Txt></Txt>
            )}
          </View>
        )}
        {o.relay && o.status !== 'cancelled' && (
          <Txt size={13} color={colors.neutral800}>
            Point relais : <Txt size={13} weight="semi">{o.relay.name}</Txt>, {o.relay.street}, {o.relay.zip} {o.relay.city}
          </Txt>
        )}
        {(o.trackingStatus || o.trackingUrl) && o.status !== 'received' && o.status !== 'cancelled' && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
            {o.trackingStatus && <Txt size={13} weight="semi" color={colors.accent2_700}>📦 {TRACKING_LABEL[o.trackingStatus] ?? o.trackingStatus}</Txt>}
            {o.trackingUrl && <LinkButton label="Suivre le colis →" size={13} onPress={() => Linking.openURL(o.trackingUrl!)} />}
          </View>
        )}
        {isSale && o.status === 'paid' && o.delivery === 'main' && (
          <Txt size={14} color={colors.neutral800}>Fixe le rendez-vous avec {other?.name ?? "l'acheteur"} dans la messagerie. Il ou elle confirmera la remise dans l'appli, et ton argent sera débloqué.</Txt>
        )}
        {isSale && open && (
          <Txt size={13} color={colors.neutral800}>🔒 Tes {fmt(o.price - o.commission)} sont déjà dans ton porte-monnaie, bloqués jusqu'à ce que l'acheteur confirme la réception.</Txt>
        )}

        {canShip && (o.shippingOrderId
          ? <OutlineButton label="J'ai déposé le colis" height={46} size={15} onPress={() => run(() => markShipped(o.id), "C'est noté, l'acheteur est prévenu")} />
          : <PrimaryButton label={busy ? '…' : "J'ai expédié le colis"} onPress={() => run(() => markShipped(o.id), "C'est noté, l'acheteur est prévenu")} disabledLook={busy} />)}
        {canConfirm && (
          <PrimaryButton
            label={busy ? '…' : o.delivery === 'main' ? "J'ai bien reçu l'article" : "J'ai bien reçu le colis"}
            onPress={() => run(() => confirmReception(o.id), 'Merci ! Le vendeur reçoit son paiement.')}
            disabledLook={busy}
          />
        )}
        {canConfirm && <Txt size={12} color={colors.neutral700}>Confirme seulement quand tu as l'article entre les mains : c'est ce qui débloque le paiement du vendeur.</Txt>}
        {lateAt && !late && (
          <Txt size={12} color={colors.neutral700}>Le vendeur a jusqu'au {DATE.format(lateAt)} pour déposer le colis. Passé ce délai, tu pourras annuler ta commande et être remboursé·e.</Txt>
        )}
        {(canCancelSale || late) && (confirming ? (
          <View style={{ padding: 16, borderRadius: 24, backgroundColor: colors.accent100, gap: 10 }}>
            <Txt weight="semi" color={colors.accent800}>{isSale ? 'Annuler cette vente ?' : 'Annuler ta commande ?'}</Txt>
            <Txt size={14} color={colors.accent800}>
              {isSale
                ? `${other?.name ?? "L'acheteur"} sera remboursé·e tout de suite de ${fmt(backTotal)}${parcel.length > 1 ? `, pour les ${parcel.length} articles de ce colis` : ''}. ${o.status === 'shipped' ? 'Le colis est déjà parti : le remboursement se fait quand même.' : "L'article sera de nouveau en vente."}`
                : `Tu seras remboursé·e tout de suite de ${fmt(backTotal)}${parcel.length > 1 ? `, pour les ${parcel.length} articles de ce colis` : ''} : sur ta carte (sous quelques jours), et dans ton porte-monnaie pour ce que tu avais payé avec.`}
            </Txt>
            <PrimaryButton
              label={busy ? '…' : isSale ? 'Oui, annuler et rembourser' : 'Oui, annuler et être remboursé·e'} height={48} size={15} disabledLook={busy}
              onPress={() => { setConfirming(false); void run(() => (isSale ? cancelSale(o.id) : cancelLate(o.id)), isSale ? "Vente annulée : l'acheteur est remboursé." : 'Commande annulée : tu es remboursé·e.'); }}
            />
            <OutlineButton label={isSale ? 'Non, garder la vente' : 'Non, attendre encore'} height={44} size={14} onPress={() => setConfirming(false)} />
          </View>
        ) : late ? (
          <View style={{ padding: 16, borderRadius: 24, backgroundColor: colors.accent100, gap: 10 }}>
            <Txt size={14} color={colors.accent800}>Le colis n'a pas été déposé dans les 7 jours qui ont suivi ton paiement. Tu peux annuler ta commande : tu seras remboursé·e tout de suite, en totalité.</Txt>
            <OutlineButton label="Annuler et être remboursé·e" height={46} size={15} onPress={() => setConfirming(true)} />
          </View>
        ) : (
          <LinkButton label="Annuler la vente" size={14} color={colors.neutral700} onPress={() => setConfirming(true)} style={{ alignSelf: 'center' }} />
        ))}
        {canConfirm && (
          <View style={{ padding: 14, borderRadius: 20, backgroundColor: colors.accent100 }}>
            <Reclamation size={13} color={colors.accent800} {...claim} before="Un problème (colis abîmé, article différent de l'annonce, rien reçu) ? Ne confirme pas la réception et écris à " after=" avec des photos : on s'en occupe." />
          </View>
        )}
        {o.status === 'received' && (
          <View style={{ padding: 16, borderRadius: 24, backgroundColor: colors.accent2_100 }}>
            <Txt color={colors.accent2_800}>{isSale ? `Bravo pour ta vente ! Tes ${fmt(o.price - o.commission)} sont débloqués dans ton porte-monnaie : retire-les vers ton compte bancaire ou garde-les pour tes achats.` : 'Commande terminée. Merci d\'avoir donné une seconde vie à ce vêtement 🌱'}</Txt>
          </View>
        )}
        {o.status === 'received' && !isSale && <ReviewBox order={o} sellerName={other?.name ?? 'le vendeur'} />}
        {o.status === 'received' && isSale && review && (
          <View style={{ padding: 16, borderRadius: 24, backgroundColor: colors.neutral100, gap: 4 }}>
            <Txt size={13} weight="semi">Avis de {other?.name ?? "l'acheteur"}</Txt>
            <Txt size={18} color={colors.accent}>{stars(review.rating)}</Txt>
            {!!review.comment && <Txt size={14} color={colors.neutral800}>« {review.comment} »</Txt>}
            {review.washedOk && <Txt size={12} color={colors.accent2_700}>✓ Lavé et plié confirmé</Txt>}
            <Reclamation {...claim} subject={`Avis à vérifier · ${o.title}`} before="Un avis injuste ou insultant ? Écris à " />
          </View>
        )}

        <OutlineButton label={`Écrire à ${other?.name ?? (isSale ? "l'acheteur" : 'au vendeur')}`} height={48} size={15} onPress={talk} />
        <View style={{ alignSelf: 'center', flexDirection: 'row', gap: 6, alignItems: 'center' }}>
          <MessageCircle size={14} strokeWidth={ICON_STROKE} color={colors.neutral600} />
          <Reclamation {...claim} color={colors.neutral600} before="Un problème avec la commande ? Écris à " />
        </View>
        {isSale && o.status !== 'cancelled' && reported && (
          // Once the seller reaches the yearly tax report (the CGU explain it to everyone).
          <View style={{ padding: 14, borderRadius: 20, backgroundColor: colors.neutral100 }}>
            <LegalText size={12} color={colors.neutral700} text={`Impôts : cette année, tu as fait ${plural(year.count, 'vente')} pour ${fmt(year.total)}. À partir de ${TAX_REPORT.sales} ventes ou ${fmtInt(TAX_REPORT.amount)} € par an, Pimou doit transmettre le montant de tes ventes aux impôts ; tu en recevras une copie avant le 31 janvier. Vendre tes propres affaires d'occasion reste en principe non imposable, mais acheter pour revendre peut être une activité à déclarer. En savoir plus : impots.gouv.fr et urssaf.fr.`} />
          </View>
        )}
      </View>
    </Screen>
  );
}

/** The buyer rates the seller once the article is received (and can change their mind later). */
function ReviewBox({ order, sellerName }: { order: RealOrder; sellerName: string }) {
  const existing = useStore((s) => s.orderReviews[order.id]);
  const showToast = useStore((s) => s.showToast);
  const [editing, setEditing] = useState(!existing);
  const [rating, setRating] = useState(existing?.rating ?? 0);
  const [comment, setComment] = useState(existing?.comment ?? '');
  const [washed, setWashed] = useState<boolean | null>(existing?.washedOk ?? null);
  const [busy, setBusy] = useState(false);

  if (existing && !editing) {
    return (
      <View style={{ padding: 16, borderRadius: 24, backgroundColor: colors.neutral100, gap: 4 }}>
        <Txt size={13} weight="semi">Ton avis sur {sellerName}</Txt>
        <Txt size={18} color={colors.accent}>{stars(existing.rating)}</Txt>
        {!!existing.comment && <Txt size={14} color={colors.neutral800}>« {existing.comment} »</Txt>}
        <Pressable onPress={() => setEditing(true)} style={{ alignSelf: 'flex-start', paddingTop: 4 }}>
          <Txt size={13} weight="semi" color={colors.accent700}>Modifier</Txt>
        </Pressable>
      </View>
    );
  }

  const send = async () => {
    if (!rating) { showToast('Choisis une note de 1 à 5 étoiles'); return; }
    setBusy(true);
    const err = await submitReview(order, rating, comment, washed);
    setBusy(false);
    if (err) { showToast(err); return; }
    showToast('Merci pour ton avis !');
    setEditing(false);
  };

  return (
    <View style={{ padding: 18, borderRadius: 28, backgroundColor: colors.surface, gap: 12 }}>
      <H size={18}>Note {sellerName}</H>
      <View style={{ flexDirection: 'row', gap: 6 }}>
        {[1, 2, 3, 4, 5].map((n) => (
          <Pressable key={n} hitSlop={4} onPress={() => setRating(n)} accessibilityLabel={`${n} étoile${n > 1 ? 's' : ''}`} style={{ padding: 2 }}>
            <Star size={34} strokeWidth={2.25} color={colors.accent} fill={n <= rating ? colors.accent : 'none'} />
          </Pressable>
        ))}
      </View>
      <TextInput
        value={comment} onChangeText={(t) => setComment(t.slice(0, 500))} multiline
        placeholder="Un petit mot pour les autres parents (facultatif)" placeholderTextColor={colors.neutral600}
        style={{ minHeight: 80, borderRadius: 20, borderWidth: 1, borderColor: colors.divider, backgroundColor: colors.neutral100, padding: 14, fontFamily: fonts.body, fontSize: 15, color: colors.text, textAlignVertical: 'top', outlineWidth: 0 }}
      />
      <Txt size={14} weight="semi">Le vêtement était-il lavé et bien plié ?</Txt>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        {([[true, 'Oui 👍'], [false, 'Pas vraiment']] as const).map(([v, l]) => (
          <Pressable key={l} onPress={() => setWashed(washed === v ? null : v)} style={{ flex: 1, height: 44, borderRadius: 999, alignItems: 'center', justifyContent: 'center', backgroundColor: washed === v ? colors.text : colors.neutral100, borderWidth: 1, borderColor: colors.divider }}>
            <Txt weight="semi" color={washed === v ? colors.bg : colors.text}>{l}</Txt>
          </Pressable>
        ))}
      </View>
      <PrimaryButton label={busy ? 'Envoi…' : 'Publier mon avis'} height={48} size={16} onPress={send} disabledLook={busy || !rating} />
    </View>
  );
}
