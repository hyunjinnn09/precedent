/**
 * Entry point of the Decision Ledger page (manifest resource `ledger`).
 * UI Kit apps render through ForgeReconciler; only components exported by
 * @forge/react may be used in the tree.
 */

import React from 'react';
import ForgeReconciler from '@forge/react';
import { LedgerApp } from './LedgerApp.jsx';

ForgeReconciler.render(
  <React.StrictMode>
    <LedgerApp />
  </React.StrictMode>,
);
