/**
 * Entry point of the Jira issue panel (manifest resource `issue-context`).
 * UI Kit apps render through ForgeReconciler; only components exported by
 * @forge/react may be used in the tree.
 */

import React from 'react';
import ForgeReconciler from '@forge/react';
import { App } from './App.jsx';

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
