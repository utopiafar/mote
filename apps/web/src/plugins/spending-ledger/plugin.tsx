import React from 'react';
import { moteText } from '@mote/shared/i18n';
import {
  SPENDING_LEDGER_PAGE_ID,
  SPENDING_LEDGER_PLUGIN_ID,
  SPENDING_LEDGER_ROUTE,
} from '@mote/shared/spending-ledger';
import type { PageEntry, PageProps } from '../../features/types';
import type { BuiltinWebPlugin } from '../types';

const loadSpendingLedger = () =>
  Promise.all([import('./SpendingLedgerPage'), import('./spending-ledger.css')])
    .then(([module]) => ({ default: module.SpendingLedgerPage }));
const SpendingLedgerPage = React.lazy(loadSpendingLedger);

const pages: PageEntry[] = [
  {
    id: SPENDING_LEDGER_PAGE_ID,
    route: SPENDING_LEDGER_ROUTE,
    label: moteText('消费账本'),
    navLabel: moteText('账本'),
    icon: 'receipt',
    standalone: true,
    featureId: SPENDING_LEDGER_PLUGIN_ID,
    requires: ['http:GET:/api/plugins/spending-ledger/summary'],
    preload: () => { void loadSpendingLedger().catch(() => undefined); },
    render: ({ api, onOpen }: PageProps) => <SpendingLedgerPage api={api} onOpen={onOpen} />,
  },
];

export const spendingLedger: BuiltinWebPlugin = {
  id: SPENDING_LEDGER_PLUGIN_ID,
  pages,
};
