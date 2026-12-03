'use client';

import { useActionState } from 'react';
import { createPortal } from 'react-dom';
import { adminLoginAction, loginAction, type LoginState } from '@/lib/actions/auth';
import { CadenceLoader } from './cadence-loader';

export function LoginForm({ next, admin = false }: { next?: string; admin?: boolean }) {
  const [state, action, pending] = useActionState<LoginState, FormData>(admin ? adminLoginAction : loginAction, undefined);
  return (
    <form action={action} className="space-y-4">
      {/* Signing in: the logo over the whole page until Cadence opens, or the form comes back with what was wrong. */}
      {pending ? createPortal(<div className="cadence-cover fixed inset-0 z-50 grid place-items-center bg-canvas"><CadenceLoader label="Signing in" /></div>, document.body) : null}
      {next ? <input type="hidden" name="next" value={next} /> : null}
      <div className="space-y-1">
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" autoComplete="email" required className="w-full" placeholder="you@company.com" />
      </div>
      <div className="space-y-1">
        <label htmlFor="password">Password</label>
        <input id="password" name="password" type="password" autoComplete="current-password" required className="w-full" />
      </div>
      <label className="flex cursor-pointer items-center gap-2 text-[13px] text-ink-700">
        <input type="checkbox" name="remember" />
        Keep me signed in on this computer
      </label>
      {state?.error ? <p role="alert" className="rounded-md bg-white px-3 py-2 text-sm text-red-700">{state.error}</p> : null}
      <button type="submit" disabled={pending} className="btn-primary w-full">
        {pending ? 'Signing in...' : 'Sign in'}
      </button>
    </form>
  );
}
