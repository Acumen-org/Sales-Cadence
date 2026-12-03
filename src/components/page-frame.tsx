'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { CadenceLoader, LogoThenShape, markAppUp } from './cadence-loader';

/**
 * Authenticated page data and permissions still resolve on the server. Mount the page body
 * after the shell hydrates: this Next/React combination can re-enter an already claimed host
 * element when a streamed child suspends during hydration. Normal client rendering handles
 * those streamed children correctly. Keep the frame mounted across filter/action updates.
 */
export function PageFrame({ children, className, placeholder }: { children: ReactNode; className?: string; /** The page's own skeleton, where it has one: the same picture its Suspense boundary shows, so nothing changes until the content does. */ placeholder?: ReactNode }) {
  const [ready, setReady] = useState(false);
  // The placeholder starts behind the logo on a full load only (`fullLoadOnly`): a page opened by a
  // click lands under the cover that click drew, already showing this shape, and starting again from
  // the logo would blink. The markup is the same either way; the stylesheet tells the two apart.
  useEffect(() => { markAppUp(); setReady(true); }, []);
  return <div className={className}>{ready ? children : placeholder ? <LogoThenShape fullLoadOnly>{placeholder}</LogoThenShape> : <CadenceLoader className="col-span-full" />}</div>;
}
