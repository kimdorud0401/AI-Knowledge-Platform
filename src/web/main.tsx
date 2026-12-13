import React from 'react';
import { createRoot } from 'react-dom/client';
import { Portal } from './Portal';
import './styles.css';
import './workspace-tools.css';
import './workspace.css';

const rootElement = document.getElementById('root');
if (rootElement) createRoot(rootElement).render(<React.StrictMode><Portal /></React.StrictMode>);
