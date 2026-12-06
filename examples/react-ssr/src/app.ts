// The page both sides render: the server with the bootstrap values, the
// browser hydrating with the same values and then following live ones.
// Plain createElement, so Node runs this file as it is.
import { useFlag } from '@flagship/react';
import { createElement as h, useEffect, useRef } from 'react';

export interface AppProps {
  flag: string;
  user: string;
}

/** Reads the flag; re-renders only when its value changes. Counts its renders for the page's test. */
function Checkout({ flag }: { flag: string }) {
  const on = useFlag(flag, false);
  const renders = useRef(0);
  renders.current += 1;
  return h(
    'p',
    { id: 'checkout', 'data-renders': renders.current },
    on ? 'New checkout' : 'Classic checkout',
  );
}

/** Reads nothing from flagship, so a flag change never re-renders it. */
function Account({ user }: { user: string }) {
  const renders = useRef(0);
  renders.current += 1;
  return h('p', { id: 'account', 'data-renders': renders.current }, `Signed in as ${user}`);
}

export function App({ flag, user }: AppProps) {
  useEffect(() => {
    document.documentElement.dataset.hydrated = 'true';
  }, []);
  return h('main', null, h('h1', null, 'Your basket'), h(Account, { user }), h(Checkout, { flag }));
}
