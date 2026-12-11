import { type Card, formatBRL, installmentAmounts, type Invoice, matchesMoneySearch, type Purchase } from '../../domain';
import { AppError } from '../errors';
import type { CreatePurchaseInput } from '../models';
import type { PurchaseRepository } from '../repositories';
import { anticipatableInstallments, anticipationSummary, anticipationTargetRef } from './anticipation';
import { purchaseLink } from './labels';
import { notify } from './notify';
import { insertPurchase, updatePurchaseRecord } from './purchase-core';
import { addChange, type MonthChange, myInstallmentParts, runScenario, simulationResult } from './simulation';
import type { Store } from './store';
import { canEditPurchase, hasHolderPower, purchaseDetails, purchaseListItem, purchaseShares } from './views';

function normalize(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

export function createPurchaseRepository(store: Store): PurchaseRepository {
  const requireEditable = (purchaseId: string) => {
    const purchase = store.require('purchases', purchaseId, 'Compra') as Purchase;
    if (!canEditPurchase(store, purchase)) {
      throw new AppError('invoice_locked', 'Esta compra está numa fatura fechada. Só a titular ou um moderador pode alterar.');
    }
    return purchase;
  };

  return {
    create: (input) =>
      store.run(
        () => {
          store.requireMembership(input.familyId);
          const purchase = insertPurchase(store, input, store.currentUserId());
          for (const share of purchaseShares(store, purchase.id)) {
            notify(store, {
              familyId: purchase.familyId,
              memberIds: [share.member.id],
              type: 'purchase_added',
              title: 'Nova compra para você',
              body:
                purchase.installmentCount > 1
                  ? `${purchase.merchant}: ${purchase.installmentCount}x. Sua parte: ${purchase.installmentCount}x de ${formatBRL(Math.floor(share.amountCents / purchase.installmentCount))} (total ${formatBRL(share.amountCents)}).`
                  : `${purchase.merchant}: ${formatBRL(purchase.totalCents)}. Sua parte: ${formatBRL(share.amountCents)}.`,
              link: purchaseLink(purchase.id),
            });
          }
          return purchaseDetails(store, purchase);
        },
        { write: true },
      ),

    update: (purchaseId, changes) =>
      store.run(
        () => {
          const purchase = requireEditable(purchaseId);
          const next: CreatePurchaseInput = {
            familyId: purchase.familyId,
            cardId: purchase.cardId,
            installmentCount: purchase.installmentCount,
            merchant: changes.merchant ?? purchase.merchant,
            statementName: changes.statementName ?? purchase.statementName,
            totalCents: changes.totalCents ?? purchase.totalCents,
            date: changes.date ?? purchase.date,
            categoryId: changes.categoryId ?? purchase.categoryId,
            buyerMemberId: changes.buyerMemberId ?? purchase.buyerMemberId,
            note: changes.note ?? purchase.note,
            shares:
              changes.shares ?? purchaseShares(store, purchase.id).map((s) => ({ memberId: s.member.id, amountCents: s.amountCents })),
          };
          return purchaseDetails(store, updatePurchaseRecord(store, purchase, next, store.currentUserId()));
        },
        { write: true },
      ),

    cancel: (purchaseId) =>
      store.run(
        () => {
          const purchase = requireEditable(purchaseId);
          // Rule 14: soft delete, the purchase stays in history.
          purchase.status = 'cancelled';
          purchase.updatedAt = new Date().toISOString();
          store.audit({
            familyId: purchase.familyId,
            entity: 'purchase',
            entityId: purchase.id,
            action: 'cancelled',
            summary: `Compra cancelada: ${purchase.merchant}`,
            changes: [],
          });
        },
        { write: true },
      ),

    anticipate: (purchaseId, count) =>
      store.run(
        () => {
          const purchase = store.require('purchases', purchaseId, 'Compra') as Purchase;
          if (purchase.status !== 'active') throw new AppError('validation', 'Esta compra foi cancelada.');
          const card = store.require('cards', purchase.cardId, 'Cartão') as Card;
          const me = store.requireMembership(purchase.familyId);
          if (!canEditPurchase(store, purchase) && !hasHolderPower(card, me)) {
            throw new AppError('forbidden', 'Só quem pode editar a compra ou a titular do cartão pode antecipar parcelas.');
          }
          const targetRef = anticipationTargetRef(store, card);
          const candidates = anticipatableInstallments(store, purchase, targetRef);
          if (candidates.length === 0) throw new AppError('validation', 'Não há parcelas futuras para antecipar.');
          if (!Number.isInteger(count) || count < 1 || count > candidates.length) {
            throw new AppError('validation', `Escolha de 1 a ${candidates.length} parcelas.`);
          }
          const target = store.getOrCreateInvoice(card, targetRef);
          const moved = candidates.slice(0, count);
          const movedCents = moved.reduce((sum, installment) => sum + installment.amountCents, 0);
          for (const installment of moved) installment.invoiceId = target.id;
          purchase.updatedAt = new Date().toISOString();
          const paidOff = count === candidates.length;
          store.audit({
            familyId: purchase.familyId,
            entity: 'purchase',
            entityId: purchase.id,
            action: 'updated',
            summary: `${anticipationSummary(count, target)} (${formatBRL(movedCents)})${paidOff ? ', compra quitada' : ''}`,
            changes: [],
          });
          notify(store, {
            familyId: purchase.familyId,
            memberIds: purchaseShares(store, purchase.id).map((share) => share.member.id),
            type: 'purchase_added',
            title: paidOff ? 'Compra quitada antecipadamente' : 'Parcelas antecipadas',
            body: `${purchase.merchant}: ${anticipationSummary(count, target)}.`,
            link: purchaseLink(purchase.id),
          });
          return purchaseDetails(store, purchase);
        },
        { write: true },
      ),

    simulateScenario: (input) => store.run(() => runScenario(store, input)),

    simulateAnticipation: (purchaseId, count) =>
      store.run(() => {
        const purchase = store.require('purchases', purchaseId, 'Compra') as Purchase;
        if (purchase.status !== 'active') throw new AppError('validation', 'Esta compra foi cancelada.');
        const me = store.requireMembership(purchase.familyId);
        const card = store.require('cards', purchase.cardId, 'Cartão') as Card;
        const targetRef = anticipationTargetRef(store, card);
        const candidates = anticipatableInstallments(store, purchase, targetRef);
        if (candidates.length === 0) throw new AppError('validation', 'Não há parcelas futuras para antecipar.');
        if (!Number.isInteger(count) || count < 1 || count > candidates.length) {
          throw new AppError('validation', `Escolha de 1 a ${candidates.length} parcelas.`);
        }
        const all = store.db.installments.filter((i) => i.purchaseId === purchase.id).sort((a, b) => a.number - b.number);
        const shares = purchaseShares(store, purchase.id).map((share) => ({ memberId: share.member.id, amountCents: share.amountCents }));
        const mine = myInstallmentParts(
          all.map((i) => i.amountCents),
          shares,
          me.id,
        );
        const changes = new Map<string, MonthChange>();
        let myMoved = 0;
        for (const installment of candidates.slice(0, count)) {
          const invoice = store.require('invoices', installment.invoiceId, 'Fatura') as Invoice;
          const myPart = mine[installment.number - 1];
          addChange(changes, invoice.ref, -installment.amountCents, -myPart);
          addChange(changes, targetRef, installment.amountCents, myPart);
          myMoved += myPart;
        }
        return simulationResult(store, card, me, changes, myMoved);
      }),

    get: (purchaseId) => store.run(() => purchaseDetails(store, store.require('purchases', purchaseId, 'Compra') as Purchase)),

    search: (familyId, filters) =>
      store.run(() => {
        store.requireMembership(familyId);
        const term = filters.search ? normalize(filters.search.trim()) : '';
        return store.db.purchases
          .filter((p) => p.familyId === familyId && p.status === 'active')
          .filter((p) => !filters.cardId || p.cardId === filters.cardId)
          .filter((p) => !filters.categoryId || p.categoryId === filters.categoryId)
          .filter((p) => !filters.buyerMemberId || p.buyerMemberId === filters.buyerMemberId)
          .filter((p) => !filters.onlyInstallments || p.installmentCount > 1)
          .filter((p) => !filters.from || p.date >= filters.from)
          .filter((p) => !filters.to || p.date <= filters.to)
          .filter(
            (p) =>
              !filters.memberId ||
              p.buyerMemberId === filters.memberId ||
              store.db.shares.some((s) => s.purchaseId === p.id && s.memberId === filters.memberId),
          )
          .filter(
            (p) =>
              !term ||
              normalize(`${p.merchant} ${p.statementName ?? ''} ${p.note ?? ''}`).includes(term) ||
              // Search by value: total, an installment, or someone's share.
              matchesMoneySearch(filters.search ?? '', [
                p.totalCents,
                ...installmentAmounts(p.totalCents, p.installmentCount),
                ...store.db.shares.filter((s) => s.purchaseId === p.id).map((s) => s.amountCents),
              ]),
          )
          .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt))
          .map((p) => purchaseListItem(store, p));
      }),
  };
}
